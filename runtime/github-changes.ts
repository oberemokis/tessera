import { randomBytes } from "node:crypto";
import type { ReadableStream } from "node:stream/web";
import { isDeepStrictEqual } from "node:util";
import { Effect, Schema as S } from "effect";
import type { RepositoryInstance } from "../core/repository.ts";
import { jsonDigest } from "../digest.ts";
import { Revision } from "../evaluation/change-gate.ts";
import {
  orUnknown,
  type ChangedFile,
  type ChangeReader,
  type ChangeState,
  type CheckPart,
  type Citation,
  type Comment,
  type CommitStatus,
  type Conclusion,
  type Job,
  type Page,
  type Progress,
  type Review,
  type RunAttempt,
  type RunPart,
  type SiblingChange,
  type ThreadPart,
  type ThreadPosition,
  type WorkflowBlob,
} from "./change-inspection.ts";
import { citedDigest } from "./cited-digest.ts";
import { excerptOf, type ExcerptLimits } from "./log-excerpt.ts";
import {
  HostId,
  repositoryFailure,
  type ReadRefusal,
  type RepositoryQuery,
  type VerifiedRead,
} from "./repository-host.ts";
import type { Written } from "./text-limits.ts";

/** Supply text containing at least one character other than whitespace. */
const text = S.String.check(S.isPattern(/\S/u));

/** Supply a whole number that is not negative. */
const count = S.Int.check(S.isGreaterThanOrEqualTo(0));

/** Supply a line number or an attempt, which both start at one. */
const position = S.Int.check(S.isGreaterThan(0));

/** Accept a time since the Unix epoch. Any other text becomes NaN, which fails the comparison. */
function isRecordableTime(value: string) {
  return Date.parse(value) >= 0;
}

/** Supply a time as GitHub writes it. */
const HostTime = S.String.check(S.makeFilter(isRecordableTime));

/** Receive an object of which only the identifier is used. */
const Identified = S.Struct({
  /** Receive the identifier, which survives a rename. */
  id: HostId,
});

/** Decode the repository behind a path. */
const decodeRepository = S.decodeUnknownEffect(Identified);

/** Receive an account that wrote something. */
const User = S.Struct({
  /** Receive the identifier, which survives a renamed login. */
  id: HostId,

  /** Receive the present login. */
  login: S.String,
});

/** Receive a commit of which only the name is used. */
const NamedCommit = S.Struct({
  /** Receive the complete commit identifier. */
  sha: Revision,
});

/** Decode the state of a pull request. */
const decodePull = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the time at which the pull request was opened. */
    created_at: HostTime,

    /** Receive the time of the last change of the pull request or its discussion. */
    updated_at: HostTime,

    /** Receive the prepared merge, or null while GitHub has none. */
    merge_commit_sha: S.NullOr(Revision),

    /** Receive the number of changed files. */
    changed_files: count,

    /** Receive the side with the proposed commits. */
    head: S.Struct({
      /** Receive the newest commit of the pull request. */
      sha: Revision,

      /** Receive the source repository. GitHub reports null for a deleted fork, which is refused. */
      repo: Identified,

      /** Receive the owner and the branch, by which GitHub searches the pull requests. */
      label: S.optionalKey(S.NullOr(text)),

      /** Receive the name of the source branch. */
      ref: S.optionalKey(S.NullOr(text)),
    }),

    /** Receive the side that would accept the commits. */
    base: S.Struct({
      /** Receive the name of the target branch. The branch itself supplies its newest commit. */
      ref: text,

      /** Receive the target repository, which another one can replace behind the same path. */
      repo: Identified,

      /**
       * Receive the target commit that GitHub compares the files with. It can be older than the
       * newest commit of the branch.
       */
      sha: Revision,
    }),
  }),
);

/** Decode a branch with its newest commit. */
const decodeBranch = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the newest commit. */
    commit: NamedCommit,
  }),
);

/** Receive the parents of a commit. */
const ParentedCommit = S.Struct({
  /** List the parents in the order of the commit. */
  parents: S.Array(NamedCommit),
});

/** Decode a commit with its parents. */
const decodeCommit = S.decodeUnknownEffect(ParentedCommit);

/** Decode a comparison without its commits and files. */
const decodeComparison = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the common ancestor of both sides. */
    merge_base_commit: NamedCommit,
  }),
);

/** Receive one changed file. */
const FileEntry = S.Struct({
  /** Receive the path after the change. */
  filename: text,

  /** Receive the path before a rename or a copy. */
  previous_filename: S.optionalKey(text),

  /** Receive what happened to the file. */
  status: S.String,

  /** Receive the identifier of the content, which lets the digest notice an equal line count. */
  sha: S.NullOr(S.String),

  /** Receive the number of added lines. */
  additions: count,

  /** Receive the number of removed lines. */
  deletions: count,
});

/** Decode one page of changed files. */
const decodeFiles = S.decodeUnknownEffect(S.Array(FileEntry));

/** Receive one review. */
const ReviewEntry = S.Struct({
  /** Receive the identifier of the review. */
  id: HostId,

  /** Receive the reviewer, or null for a deleted account. */
  user: S.NullOr(User),

  /** Receive the decision. An unknown one refuses the page, because no record can hold it. */
  state: S.Literals([
    /** The reviewer accepted the commit. */
    "APPROVED",
    /** The reviewer asked for changes. */
    "CHANGES_REQUESTED",
    /** The reviewer decided nothing. */
    "COMMENTED",
    /** Someone withdrew the decision. */
    "DISMISSED",
    /** The review is not submitted. */
    "PENDING",
  ]),

  /** Receive the text, which can be empty. */
  body: S.String,

  /** Receive the reviewed commit, or null when it no longer exists. */
  commit_id: S.NullOr(Revision),

  /** Receive the time of submission. A pending review has none. */
  submitted_at: S.optionalKey(S.NullOr(HostTime)),
});

/** Decode one page of reviews. */
const decodeReviews = S.decodeUnknownEffect(S.Array(ReviewEntry));

/** Receive one comment of the general conversation. */
const CommentEntry = S.Struct({
  /** Receive the identifier of the comment. */
  id: HostId,

  /** Receive the author, or null for a deleted account. */
  user: S.NullOr(User),

  /** Receive the text. */
  body: S.String,

  /** Receive the time of creation. */
  created_at: HostTime,

  /** Receive the time of the last edit. */
  updated_at: HostTime,
});

/** Decode one page of the general conversation. */
const decodeComments = S.decodeUnknownEffect(S.Array(CommentEntry));

/** Receive one comment on the changed files. */
const ThreadEntry = S.Struct({
  /** Receive the fields that every comment has. */
  ...CommentEntry.fields,

  /** Receive the first comment of the discussion. Only a reply names it. */
  in_reply_to_id: S.optionalKey(S.NullOr(HostId)),

  /** Receive the path of the discussed file. */
  path: text,

  /** Receive `file` for a comment on the whole file. */
  subject_type: S.optionalKey(S.String),

  /** Receive the line in the present diff, or null when the diff no longer contains it. */
  line: S.optionalKey(S.NullOr(position)),

  /** Receive the line at the start of the discussion. */
  original_line: S.optionalKey(S.NullOr(position)),

  /** Receive the commit that the comment is shown for now. */
  commit_id: S.NullOr(Revision),

  /** Receive the commit at the start of the discussion. */
  original_commit_id: S.NullOr(Revision),
});

/** Decode one page of comments on the changed files. */
const decodeThreadComments = S.decodeUnknownEffect(S.Array(ThreadEntry));

/** Receive the app that reported a check. */
const CheckApp = S.Struct({
  /** Receive the identifier, which is unique only within the installation. */
  id: HostId,

  /** Receive the short name of the app. */
  slug: S.optionalKey(S.String),
});

/** Receive one check run. */
const CheckEntry = S.Struct({
  /** Receive the identifier, which is also that of the job for GitHub Actions. */
  id: HostId,

  /** Receive the name of the check. */
  name: text,

  /** Receive the commit of the check. */
  head_sha: Revision,

  /** Receive the progress in GitHub's spelling. */
  status: S.String,

  /** Receive the conclusion in GitHub's spelling, or null before the end. */
  conclusion: S.NullOr(S.String),

  /** Receive the time of the start. */
  started_at: S.optionalKey(S.NullOr(HostTime)),

  /** Receive the app that reported the check. */
  app: S.NullOr(CheckApp),

  /** Receive the suite, which a workflow run shares with its check runs. */
  check_suite: S.optionalKey(S.NullOr(Identified)),
});

/** Decode one page of check runs. */
const decodeChecks = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the number of check runs on all pages. */
    total_count: count,

    /** List the check runs of this page. */
    check_runs: S.Array(CheckEntry),
  }),
);

/** Receive the account that created a status. */
const StatusCreator = S.Struct({
  ...Identified.fields,

  /** Receive the present login if GitHub names one. */
  login: S.optionalKey(S.String),
});

/** Receive one commit status. */
const StatusEntry = S.Struct({
  /** Receive the identifier of the status. */
  id: HostId,

  /** Receive the context, which names the status. */
  context: text,

  /** Receive the state. An unknown one refuses the page, because no record can hold it. */
  state: S.Literals([
    /** The work succeeded. */
    "success",
    /** The work failed. */
    "failure",
    /** The work could not be judged because of a fault. */
    "error",
    /** The work has not ended. */
    "pending",
  ]),

  /** Receive the account that created the status, or null for a deleted account. */
  creator: S.NullOr(StatusCreator),

  /** Receive the time of creation. */
  created_at: HostTime,
});

/** Name the account with which the workflows of every repository write statuses. */
const actionsLogin = "github-actions[bot]";

/** Mark a status whose creator several producers share. Another login proves nothing. */
function creatorMark({ creator }: typeof StatusEntry.Type): Pick<CommitStatus, "sharedCreator"> {
  return creator?.login === actionsLogin
    ? {
        sharedCreator: true,
      }
    : {};
}

/** Select what the digest of a status covers. A renamed account leaves the status as it is. */
function citedStatus({ creator, ...entry }: typeof StatusEntry.Type) {
  return {
    ...entry,
    creator: creator && {
      id: creator.id,
    },
  };
}

/** Decode one page of statuses. */
const decodeStatuses = S.decodeUnknownEffect(S.Array(StatusEntry));

/** Receive the newest attempt of one workflow run. */
const RunEntry = S.Struct({
  /** Receive the identifier, which all attempts share. */
  id: HostId,

  /** Receive the path of the workflow file. */
  path: text,

  /** Receive the event that started the run. */
  event: text,

  /** Receive the commit that GitHub lists the run under. */
  head_sha: Revision,

  /** Receive the number of the newest attempt. */
  run_attempt: position,

  /** Receive the progress in GitHub's spelling. */
  status: S.NullOr(S.String),

  /** Receive the conclusion in GitHub's spelling, or null before the end. */
  conclusion: S.NullOr(S.String),

  /** Receive the suite that contains the check runs of every attempt. */
  check_suite_id: S.optionalKey(HostId),

  /** Receive the time at which GitHub created the run. A later attempt keeps it. */
  created_at: S.optionalKey(S.NullOr(HostTime)),

  /** Receive the branch that the run was started for. */
  head_branch: S.optionalKey(S.NullOr(text)),

  /** Receive the repository that holds this branch. */
  head_repository: S.optionalKey(S.NullOr(Identified)),
});

/** Decode one page of workflow runs. */
const decodeRuns = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the number of runs on all pages. */
    total_count: count,

    /** List the runs of this page. */
    workflow_runs: S.Array(RunEntry),
  }),
);

/** Receive one job of one attempt. */
const JobEntry = S.Struct({
  /** Receive the identifier, which is also that of the check run. */
  id: HostId,

  /** Receive the identifier of the workflow run. */
  run_id: HostId,

  /** Receive the attempt of the job. */
  run_attempt: position,

  /** Receive the commit that GitHub lists the job under. */
  head_sha: Revision,

  /** Receive the name of the job. */
  name: text,

  /** Receive the progress in GitHub's spelling. */
  status: S.String,

  /** Receive the conclusion in GitHub's spelling, or null before the end. */
  conclusion: S.NullOr(S.String),
});

/** Decode one page of jobs. */
const decodeJobs = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the number of jobs on all pages. */
    total_count: count,

    /** List the jobs of this page. */
    jobs: S.Array(JobEntry),
  }),
);

/** Receive one entry of a directory. */
const DirectoryEntry = S.Struct({
  /** Receive the kind of the entry, such as `file` or `dir`. */
  type: S.String,

  /** Receive the path from the root of the repository. */
  path: text,

  /** Receive the identifier of the content. */
  sha: Revision,
});

/** Name the number of entries at which GitHub cuts a directory off without a notice. */
const directoryLimit = 1000;

/** Accept only a directory that GitHub cannot have cut off. */
function isWholeDirectory(entries: readonly (typeof DirectoryEntry.Type)[]) {
  return entries.length < directoryLimit;
}

/** Decode a directory. A longer one is refused, because a missing file would look absent. */
const decodeDirectory = S.decodeUnknownEffect(
  S.Array(DirectoryEntry).check(S.makeFilter(isWholeDirectory)),
);

/** Receive one event of a pull request. */
const EventEntry = S.Struct({
  /** Receive the kind of the event. */
  event: S.String,

  /** Receive the time of the event. */
  created_at: HostTime,
});

/** Decode one page of events. */
const decodeEvents = S.decodeUnknownEffect(S.Array(EventEntry));

/** Receive one pull request of a source branch. */
const SiblingEntry = S.Struct({
  /** Receive the number of the pull request. */
  number: position,

  /** Receive the side with the proposed commits. */
  head: NamedCommit,

  /** Receive the time at which it was closed or merged, or null while it is open. */
  closed_at: S.NullOr(HostTime),
});

/** Decode one page of pull requests. */
const decodeSiblings = S.decodeUnknownEffect(S.Array(SiblingEntry));

/** Receive a value that GitHub can leave out. */
type Reported<T> =
  /** GitHub reports the value. */
  | T
  /** GitHub reports that there is none. */
  | null
  /** GitHub omits the field. */
  | undefined;

/** Name the installation and the repository that all items of an inspection come from. */
type Origin = {
  /** Name the installation. */
  readonly instance: string;

  /** Identify the verified target repository. */
  readonly repositoryId: string;
};

/** Take the origin from the identities that the host has just verified. */
function originOf({ binding }: VerifiedRead): Origin {
  return {
    instance: binding.binding.adapter,
    repositoryId: binding.repositoryId,
  };
}

/** Supply what a citation says about one item. */
type CitedEntry = {
  /** Name the type of the item. */
  readonly kind: Citation["kind"];

  /** Supply the identifier of the item. */
  readonly id: string;

  /** Supply the commit that the item concerns, or null when GitHub names none. */
  readonly revision: Citation["revision"];

  /** Supply the decoded fields, whose digest shows a later edit. */
  readonly entry: unknown;
};

/** Point to one item. Only decoded fields enter the digest, so an unused field changes nothing. */
function cite(origin: Origin, { kind, id, revision, entry }: CitedEntry): Citation {
  return {
    ...origin,
    kind,
    id,
    revision,
    digest: jsonDigest(entry),
  };
}

/** Supply what a citation says about one item with a text that someone wrote. */
type CitedText = CitedEntry & {
  /** Supply the decoded fields, including the original text. */
  readonly entry: Written;
};

/** Point to one item with a text. The key enters the digest only if the text hides a credential. */
function citeText(origin: Origin, cited: CitedText, key: Uint8Array): Citation {
  return {
    ...cite(origin, cited),
    digest: citedDigest(cited.entry, cited.entry.body, key),
  };
}

/** Translate an optional time to milliseconds since the Unix epoch. */
function timeOf(value: Reported<string>) {
  return value ? Date.parse(value) : null;
}

/** Translate an optional reference to its identifier. */
function idOf(reference: Reported<typeof Identified.Type>) {
  return reference ? String(reference.id) : null;
}

/** Translate an account. A deleted one becomes null. */
function accountOf(user: Reported<typeof User.Type>): Review["author"] {
  if (!user) {
    return null;
  }

  return {
    id: String(user.id),
    name: user.login,
  };
}

/** Translate what happened to a file. Anything else is `other`. */
const fileChanges = new Map<string, ChangedFile["change"]>([
  ["added", "added"],
  ["modified", "modified"],
  ["removed", "removed"],
  ["renamed", "renamed"],
  ["copied", "copied"],
]);

/** Translate one changed file. Its path is its identifier, and the list names no commit. */
function toFile(origin: Origin, entry: typeof FileEntry.Type): ChangedFile {
  const { filename, previous_filename: previousPath = null, status, additions, deletions } = entry;

  return {
    citation: cite(origin, {
      kind: "file",
      id: filename,
      revision: null,
      entry,
    }),
    path: filename,
    previousPath,
    change: fileChanges.get(status) ?? "other",
    additions,
    deletions,
  };
}

/** Translate the decision of a review. */
const decisions: Readonly<Record<(typeof ReviewEntry.Type)["state"], Review["decision"]>> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changesRequested",
  COMMENTED: "commented",
  DISMISSED: "dismissed",
  PENDING: "pending",
};

/** Translate one review. The citation names the reviewed commit. */
function toReview(
  origin: Origin,
  entry: typeof ReviewEntry.Type,
  key: Uint8Array,
): Omit<Review, "stale"> {
  const cited: CitedText = {
    kind: "review",
    id: String(entry.id),
    revision: entry.commit_id,
    entry,
  };

  return {
    citation: citeText(origin, cited, key),
    author: accountOf(entry.user),
    decision: decisions[entry.state],
    submittedAt: timeOf(entry.submitted_at),
    body: entry.body,
  };
}

/** Translate the author, the times and the text that both kinds of comments share. */
function contentOf({
  user,
  body,
  created_at: createdAt,
  updated_at: updatedAt,
}: typeof CommentEntry.Type) {
  return {
    author: accountOf(user),
    createdAt: Date.parse(createdAt),
    updatedAt: Date.parse(updatedAt),
    body,
  };
}

/** Translate one comment of the general conversation, which concerns no commit. */
function toComment(origin: Origin, entry: typeof CommentEntry.Type, key: Uint8Array): Comment {
  const cited: CitedText = {
    kind: "comment",
    id: String(entry.id),
    revision: null,
    entry,
  };

  return {
    citation: citeText(origin, cited, key),
    ...contentOf(entry),
  };
}

/** Read the present and the original line. A comment on the whole file has neither. */
function linesOf({
  subject_type: subject,
  line = null,
  original_line: originalLine = null,
}: typeof ThreadEntry.Type) {
  if (subject === "file") {
    return {
      line: null,
      originalLine: null,
    };
  }

  return {
    line,
    originalLine,
  };
}

/** Translate the discussed place. It is outdated once only the original line is left. */
function positionOf(entry: typeof ThreadEntry.Type): ThreadPosition {
  const { line, originalLine } = linesOf(entry);

  return {
    path: entry.path,
    line,
    originalLine,
    originalRevision: entry.original_commit_id,
    outdated: line === null && originalLine !== null,
  };
}

/** Translate one comment on the changed files together with its place in a discussion. */
function toThreadPart(origin: Origin, entry: typeof ThreadEntry.Type, key: Uint8Array): ThreadPart {
  const { in_reply_to_id: replyTo } = entry;

  const cited: CitedText = {
    kind: "threadComment",
    id: String(entry.id),
    revision: entry.commit_id,
    entry,
  };

  return {
    citation: citeText(origin, cited, key),
    ...contentOf(entry),
    position: positionOf(entry),
    replyTo: replyTo ? String(replyTo) : null,
  };
}

/** Translate the progress. Every other state of GitHub waits for something, so it is `queued`. */
const progresses = new Map<Reported<string>, Progress>([
  ["in_progress", "running"],
  ["completed", "completed"],
]);

/** Translate the conclusions that the record distinguishes. Any other one is `other`. */
const conclusions = new Map<string, Conclusion>([
  ["success", "success"],
  ["failure", "failure"],
  ["neutral", "neutral"],
  ["cancelled", "cancelled"],
  ["skipped", "skipped"],
  ["timed_out", "timedOut"],
  ["action_required", "actionRequired"],
]);

/** Translate a conclusion, which is null before the work ended. */
function conclusionOf(reported: Reported<string>) {
  return reported ? (conclusions.get(reported) ?? "other") : null;
}

/** Receive the state that checks, runs and jobs report alike. */
type WorkEntry = {
  /** Receive the progress in GitHub's spelling. */
  readonly status: Reported<string>;

  /** Receive the conclusion in GitHub's spelling. */
  readonly conclusion: Reported<string>;
};

/** Translate the progress and the conclusion together. */
function outcomeOf({ status, conclusion }: WorkEntry) {
  return {
    status: progresses.get(status) ?? "queued",
    conclusion: conclusionOf(conclusion),
  };
}

/**
 * Name the app that reports checks for its workflow runs. Its identifier differs on GitHub
 * Enterprise Server, but its short name does not.
 */
const workflowApp = "github-actions";

/** Translate one check run together with the suite that leads to its workflow run. */
function toCheck(origin: Origin, entry: typeof CheckEntry.Type): CheckPart {
  return {
    citation: cite(origin, {
      kind: "check",
      id: String(entry.id),
      revision: entry.head_sha,
      entry,
    }),
    appId: idOf(entry.app),
    name: entry.name,
    sha: entry.head_sha,
    ...outcomeOf(entry),
    startedAt: timeOf(entry.started_at),
    expectsRun: entry.app?.slug === workflowApp,
    suiteId: idOf(entry.check_suite),
  };
}

/** List the events whose runs test the commit that GitHub lists them under. */
const directEvents = new Set(["push", "merge_group", "workflow_dispatch", "schedule"]);

/** Receive what GitHub reports about the origin of a run. */
type RunSource = {
  /** Receive the time at which GitHub created the run. */
  readonly created: Reported<string>;

  /** Receive the branch that the run was started for. */
  readonly branch: Reported<string>;

  /** Receive the repository that holds this branch. */
  readonly repository: Reported<typeof Identified.Type>;
};

/** Translate where a run comes from. A field that GitHub leaves out or empty stays absent. */
function sourceOf({
  created,
  branch,
  repository,
}: RunSource): Pick<RunPart, "createdAt" | "headBranch" | "headRepositoryId"> {
  return {
    ...(created
      ? {
          createdAt: Date.parse(created),
        }
      : {}),
    ...(branch
      ? {
          headBranch: branch,
        }
      : {}),
    ...(repository
      ? {
          headRepositoryId: String(repository.id),
        }
      : {}),
  };
}

/**
 * Translate the newest attempt of one workflow run together with its suite. The citation leaves the
 * origin of the run out, so that its digest stays comparable with that of an earlier record.
 */
function toRun(origin: Origin, entry: typeof RunEntry.Type): RunPart {
  const { created_at: created, head_branch: branch, head_repository: repository, ...cited } = entry;

  const { check_suite_id: suite } = cited;

  return {
    citation: cite(origin, {
      kind: "run",
      id: String(cited.id),
      revision: cited.head_sha,
      entry: cited,
    }),
    workflowPath: cited.path,
    event: cited.event,
    sha: cited.head_sha,
    attempt: cited.run_attempt,
    ...outcomeOf(cited),
    suiteId: suite ? String(suite) : null,
    testsListedCommit: directEvents.has(cited.event),
    ...sourceOf({
      created,
      branch,
      repository,
    }),
  };
}

/** Detect an entry with a content of its own. A subdirectory runs no workflow. */
function isFile({ type }: typeof DirectoryEntry.Type) {
  return type === "file";
}

/** Translate one file of the directory of the workflow files. */
function toWorkflowBlob({ path, sha }: typeof DirectoryEntry.Type): WorkflowBlob {
  return {
    path,
    blob: sha,
  };
}

/** List the events after which a pull request has another target branch. */
const retargetEvents = new Set(["base_ref_changed", "automatic_base_change_succeeded"]);

/** Detect an event that replaced the target branch. A push to the same branch is none. */
function isRetarget({ event }: typeof EventEntry.Type) {
  return retargetEvents.has(event);
}

/** Read the time of an event in milliseconds since the Unix epoch. */
function eventTimeOf({ created_at: createdAt }: typeof EventEntry.Type) {
  return Date.parse(createdAt);
}

/** Translate one pull request of a source branch. */
function toSibling({ number, head, closed_at: closedAt }: typeof SiblingEntry.Type): SiblingChange {
  return {
    number,
    head: head.sha,
    closedAt: timeOf(closedAt),
  };
}

/** Translate one job without its log. */
function toJob(origin: Origin, entry: typeof JobEntry.Type): Job {
  return {
    citation: cite(origin, {
      kind: "job",
      id: String(entry.id),
      revision: entry.head_sha,
      entry,
    }),
    runId: String(entry.run_id),
    attempt: entry.run_attempt,
    name: entry.name,
    sha: entry.head_sha,
    ...outcomeOf(entry),
  };
}

/** Ask for one resource below the repository. */
type Question<A> = {
  /** List the path segments below the repository. */
  readonly segments: readonly string[];

  /** Optionally supply the query. */
  readonly query?: RepositoryQuery;

  /** Decode the used fields of the body. The error can quote the body and is never passed on. */
  readonly decode: (body: unknown) => Effect.Effect<A, unknown>;
};

/** Receive one decoded answer. */
type HostAnswer<A> = {
  /** Receive the used fields of the body. */
  readonly content: A;

  /** State whether GitHub announces a further page. */
  readonly more: boolean;
};

/** Read one resource below the repository and keep only its used fields. */
type ReadAnswer = <A>(
  source: VerifiedRead,
  question: Question<A>,
) => Effect.Effect<HostAnswer<A>, ReadRefusal>;

/** Look for the next page in a `Link` header. Its address is ignored, as it can lead elsewhere. */
function announcesNext(
  link:
    /** GitHub announces related pages. */
    | string
    /** The list has a single page. */
    | null,
) {
  return /;\s*rel="next"/u.test(link ?? "");
}

/** Ask for this many entries on each page, which is the most that GitHub permits. */
const pageSize = 100;

/** Name the last file that GitHub lists for a pull request. It omits any further one silently. */
const fileLimit = 3000;

/** Ask for one page of the largest size that GitHub permits. */
function pageQuery(page: number): RepositoryQuery {
  return {
    per_page: String(pageSize),
    page: String(page),
  };
}

/** Detect a page that ends at or behind the last file that GitHub lists. */
function reachesFileLimit(page: number, entryCount: number) {
  const lastFile = (page - 1) * pageSize + entryCount;

  return lastFile >= fileLimit;
}

/** Receive one page before its entries are translated. */
type HostPage<A> = {
  /** List the decoded entries. */
  readonly entries: readonly A[];

  /** State whether GitHub announces a further page, or the list ends at a limit of GitHub. */
  readonly more: boolean;

  /** Receive the count of the whole list, or null when the list reports none. */
  readonly total: Page<A>["total"];
};

/** Translate every entry of a page with the origin of the inspection. */
function translatePage<A, T>(
  source: VerifiedRead,
  { entries, more, total }: HostPage<A>,
  translate: (origin: Origin, entry: A) => T,
): Page<T> {
  const origin = originOf(source);

  /** Translate one entry. */
  function translated(entry: A) {
    return translate(origin, entry);
  }

  return {
    items: entries.map(translated),
    more,
    total,
  };
}

/** Select the name of a commit. */
function shaOf({ sha }: typeof NamedCommit.Type) {
  return sha;
}

/** Accept only a merge of exactly these commits in this order. */
function hasParents({ parents }: typeof ParentedCommit.Type, expected: readonly string[]) {
  return isDeepStrictEqual(parents.map(shaOf), expected);
}

/** Read the repository of the target and the commits that a pull request consists of. */
function candidateReads(read: ReadAnswer) {
  /** Read the identifier of the repository that the path of the target leads to now. */
  const repository = Effect.fn(function* (source: VerifiedRead) {
    const { content } = yield* read(source, {
      segments: [],
      decode: decodeRepository,
    });

    return String(content.id);
  });

  /** Name the prepared merge, or null if there is none, it is another one or it is unreadable. */
  const preparedMerge = Effect.fn(function* (
    source: VerifiedRead,
    sha: Reported<string>,
    parents: readonly string[],
  ) {
    if (!sha) {
      return null;
    }

    const answer = yield* orUnknown(
      read(source, {
        segments: ["git", "commits", sha],
        decode: decodeCommit,
      }),
    );

    if (answer === null) {
      return null;
    }

    return hasParents(answer.content, parents) ? sha : null;
  });

  /** Read a pull request, the tip of its target branch and the parents of its prepared merge. */
  const change = Effect.fn(function* (source: VerifiedRead, number: number) {
    const { content: pull } = yield* read(source, {
      segments: ["pulls", String(number)],
      decode: decodePull,
    });

    // The pull request can keep naming an earlier commit of its target, so ask the branch.
    const { content: branch } = yield* read(source, {
      segments: ["branches", pull.base.ref],
      decode: decodeBranch,
    });

    const head = pull.head.sha;

    const targetTip = branch.commit.sha;

    const mergeSha = yield* preparedMerge(source, pull.merge_commit_sha, [targetTip, head]);

    const state: ChangeState = {
      targetRepositoryId: String(pull.base.repo.id),
      sourceRepositoryId: String(pull.head.repo.id),
      head,
      targetBranch: pull.base.ref,
      targetTip,
      mergeSha,
      listedTarget: pull.base.sha,
      changedFiles: pull.changed_files,
      updatedAt: Date.parse(pull.updated_at),
      openedAt: Date.parse(pull.created_at),
      sourceLabel: pull.head.label ?? null,
      sourceBranch: pull.head.ref ?? null,
    };

    return state;
  });

  /** Read the common ancestor of the head and the target commit that the pull request names. */
  const comparisonBase = Effect.fn(function* (
    source: VerifiedRead,
    listedTarget: string,
    head: string,
  ) {
    const { content } = yield* read(source, {
      segments: ["compare", `${listedTarget}...${head}`],

      // Only the first page contains the files, which would make the answer large.
      query: {
        per_page: "1",
        page: "2",
      },
      decode: decodeComparison,
    });

    return content.merge_base_commit.sha;
  });

  return {
    repository,
    change,
    comparisonBase,
  };
}

/**
 * Read the files and the discussions of a pull request. None of these lists reports a count. The
 * key enters the digest of every text that hides a credential.
 */
function discussionReads(read: ReadAnswer, digestKey: Uint8Array) {
  /** Translate one review with the key of this reader. */
  function translateReview(origin: Origin, entry: typeof ReviewEntry.Type) {
    return toReview(origin, entry, digestKey);
  }

  /** Translate one comment on the changed files with the key of this reader. */
  function translateThreadPart(origin: Origin, entry: typeof ThreadEntry.Type) {
    return toThreadPart(origin, entry, digestKey);
  }

  /** Translate one comment of the general conversation with the key of this reader. */
  function translateComment(origin: Origin, entry: typeof CommentEntry.Type) {
    return toComment(origin, entry, digestKey);
  }

  /** Read one page of changed files. A list that reaches the limit of GitHub can lack files. */
  const files = Effect.fn(function* (source: VerifiedRead, number: number, page: number) {
    const { content: entries, more } = yield* read(source, {
      segments: ["pulls", String(number), "files"],
      query: pageQuery(page),
      decode: decodeFiles,
    });

    return translatePage(
      source,
      {
        entries,
        more: more || reachesFileLimit(page, entries.length),
        total: null,
      },
      toFile,
    );
  });

  /** Read one page of reviews. */
  const reviews = Effect.fn(function* (source: VerifiedRead, number: number, page: number) {
    const { content: entries, more } = yield* read(source, {
      segments: ["pulls", String(number), "reviews"],
      query: pageQuery(page),
      decode: decodeReviews,
    });

    return translatePage(
      source,
      {
        entries,
        more,
        total: null,
      },
      translateReview,
    );
  });

  /** Read one page of comments on the changed files. */
  const threadParts = Effect.fn(function* (source: VerifiedRead, number: number, page: number) {
    const { content: entries, more } = yield* read(source, {
      segments: ["pulls", String(number), "comments"],
      query: pageQuery(page),
      decode: decodeThreadComments,
    });

    return translatePage(
      source,
      {
        entries,
        more,
        total: null,
      },
      translateThreadPart,
    );
  });

  /** Read one page of the general conversation, which GitHub keeps with the issue. */
  const comments = Effect.fn(function* (source: VerifiedRead, number: number, page: number) {
    const { content: entries, more } = yield* read(source, {
      segments: ["issues", String(number), "comments"],
      query: pageQuery(page),
      decode: decodeComments,
    });

    return translatePage(
      source,
      {
        entries,
        more,
        total: null,
      },
      translateComment,
    );
  });

  return {
    files,
    reviews,
    threadParts,
    comments,
  };
}

/** Read the check runs, statuses, workflow runs and jobs of a commit. */
function workReads(read: ReadAnswer) {
  /** Read one page of check runs. */
  const checks = Effect.fn(function* (source: VerifiedRead, sha: string, page: number) {
    const { content, more } = yield* read(source, {
      segments: ["commits", sha, "check-runs"],
      query: {
        ...pageQuery(page),

        // GitHub hides the check runs of replaced attempts by default.
        filter: "all",
      },
      decode: decodeChecks,
    });

    return translatePage(
      source,
      {
        entries: content.check_runs,
        more,
        total: content.total_count,
      },
      toCheck,
    );
  });

  /** Read one page of statuses, which report no count. */
  const statuses = Effect.fn(function* (source: VerifiedRead, sha: string, page: number) {
    const { content: entries, more } = yield* read(source, {
      segments: ["commits", sha, "statuses"],
      query: pageQuery(page),
      decode: decodeStatuses,
    });

    /** Translate one status and add its commit, which the entry does not name. */
    function toStatus(origin: Origin, entry: typeof StatusEntry.Type): CommitStatus {
      return {
        citation: cite(origin, {
          kind: "status",
          id: String(entry.id),
          revision: sha,
          entry: citedStatus(entry),
        }),
        context: entry.context,
        creatorId: idOf(entry.creator),
        sha,
        state: entry.state,
        createdAt: Date.parse(entry.created_at),
        ...creatorMark(entry),
      };
    }

    return translatePage(
      source,
      {
        entries,
        more,
        total: null,
      },
      toStatus,
    );
  });

  /** Read one page of workflow runs. */
  const runs = Effect.fn(function* (source: VerifiedRead, sha: string, page: number) {
    const { content, more } = yield* read(source, {
      segments: ["actions", "runs"],
      query: {
        ...pageQuery(page),
        head_sha: sha,
      },
      decode: decodeRuns,
    });

    return translatePage(
      source,
      {
        entries: content.workflow_runs,
        more,
        total: content.total_count,
      },
      toRun,
    );
  });

  /** Read one page of the jobs of one attempt. */
  const jobs = Effect.fn(function* (
    source: VerifiedRead,
    { runId, attempt }: RunAttempt,
    page: number,
  ) {
    const { content, more } = yield* read(source, {
      segments: ["actions", "runs", runId, "attempts", String(attempt), "jobs"],
      query: pageQuery(page),
      decode: decodeJobs,
    });

    return translatePage(
      source,
      {
        entries: content.jobs,
        more,
        total: content.total_count,
      },
      toJob,
    );
  });

  return {
    checks,
    statuses,
    runs,
    jobs,
  };
}

/** Read what ties a workflow run to a pull request and to the target of the pull request. */
function originReads(read: ReadAnswer) {
  /** Read the files directly in the directory of the workflow files, all with one request. */
  const workflowFiles = Effect.fn(function* (source: VerifiedRead, commit: string) {
    const { content: entries } = yield* read(source, {
      segments: ["contents", ".github", "workflows"],
      query: {
        ref: commit,
      },
      decode: decodeDirectory,
    });

    return entries.filter(isFile).map(toWorkflowBlob);
  });

  /** Read one page of events and keep the times at which the target branch was replaced. */
  const retargets = Effect.fn(function* (source: VerifiedRead, number: number, page: number) {
    const { content: entries, more } = yield* read(source, {
      segments: ["issues", String(number), "events"],
      query: pageQuery(page),
      decode: decodeEvents,
    });

    const times: Page<number> = {
      items: entries.filter(isRetarget).map(eventTimeOf),
      more,
      total: null,
    };

    return times;
  });

  /** Read one page of the open and closed pull requests of a source branch. */
  const sameSource = Effect.fn(function* (source: VerifiedRead, label: string, page: number) {
    const { content: entries, more } = yield* read(source, {
      segments: ["pulls"],
      query: {
        ...pageQuery(page),
        head: label,

        // GitHub lists only the open pull requests by default.
        state: "all",
      },
      decode: decodeSiblings,
    });

    const siblings: Page<SiblingChange> = {
      items: entries.map(toSibling),
      more,
      total: null,
    };

    return siblings;
  });

  return {
    workflowFiles,
    retargets,
    sameSource,
  };
}

/** Limit one log to 200 lines and 16 KiB, taken from its first 10 MiB. */
const excerptLimits: ExcerptLimits = {
  marker: "##[error]",
  scanBytes: 10 * 1024 * 1024,
  lines: 200,
  bytes: 16 * 1024,
};

/** Keep the relevant part of a log while its stream is open. */
function readExcerpt(stream: ReadableStream<Uint8Array>) {
  return excerptOf(stream, excerptLimits);
}

/** Read the log of one job. GitHub serves it through a redirect to its storage. */
function readJobLog({ api, path }: VerifiedRead, jobId: string) {
  return api.download(["repos", ...path, "actions", "jobs", jobId, "logs"], readExcerpt);
}

/** Size the key of a reader in bytes, as large as the digest that it protects. */
const digestKeyBytes = 32;

/** Configure what a reader of pull requests does not take from GitHub. */
export type GithubChangesOptions = {
  /**
   * Optionally supply the secret key for the digest of every text that hides a credential. Digests
   * of such a text are comparable only under the same key. Without it each reader has a random one.
   */
  readonly digestKey?: Uint8Array;
};

/**
 * Read pull requests and their checks from GitHub or GitHub Enterprise Server. It reads the
 * identity of the repository, the pull request with its files, reviews and comments, the comparison
 * with the target branch, and the check runs, statuses, workflow runs, jobs and workflow files of a
 * commit. It also reads the times at which the target branch was replaced and the other pull
 * requests of the source branch. Of a job log it returns only a redacted excerpt. An answer that is
 * missing or has another form fails with a typed refusal, which the inspection records as missing
 * evidence. It never sends a request that changes something.
 * @param instance Installation that a failure names.
 * @param options Key for the digests of texts that hide a credential.
 * @returns The translation of GitHub for an inspection.
 */
export function githubChanges(
  instance: RepositoryInstance,
  { digestKey = randomBytes(digestKeyBytes) }: GithubChangesOptions = {},
): ChangeReader {
  /** Drop the decoding error, which can quote the body. */
  function invalidReport() {
    return repositoryFailure(instance, "InvalidReport");
  }

  /** Read one resource below the repository. A failure of the API stays unchanged. */
  function read<A>(
    source: VerifiedRead,
    { segments, query, decode }: Question<A>,
  ): Effect.Effect<HostAnswer<A>, ReadRefusal> {
    return Effect.gen(
      /** Decode the body and look for a further page. */
      function* readAnswer() {
        const { body, header } = yield* source.api.get(
          ["repos", ...source.path, ...segments],
          query,
        );

        const content = yield* decode(body).pipe(Effect.mapError(invalidReport));

        return {
          content,
          more: announcesNext(header("link")),
        };
      },
    );
  }

  return {
    provider: "github",
    logHosts: [".blob.core.windows.net"],
    ...candidateReads(read),
    ...discussionReads(read, digestKey),
    ...workReads(read),
    ...originReads(read),
    excerpt: readJobLog,
  };
}
