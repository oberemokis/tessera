import type { ReadableStream } from "node:stream/web";
import { isDeepStrictEqual } from "node:util";
import { Effect, Schema as S } from "effect";
import type { RepositoryInstance } from "../core/repository.ts";
import { jsonDigest } from "../digest.ts";
import { Revision } from "../evaluation/change-gate.ts";
import type {
  ChangedFile,
  Citation,
  Conclusion,
  Page,
  Pipeline,
  PipelineLink,
} from "./change-inspection.ts";
import { projectSegments } from "./gitlab-address.ts";
import { excerptOf, type ExcerptLimits } from "./log-excerpt.ts";
import type {
  ChangeVersion,
  FileCount,
  JobAddress,
  ListedChange,
  ListedJob,
  ListedPipeline,
  ListedTrigger,
  PipelineReader,
} from "./pipeline-collection.ts";
import {
  HostId,
  repositoryFailure,
  type ReadRefusal,
  type RepositoryQuery,
  type RepositoryReply,
  type VerifiedRead,
} from "./repository-host.ts";

/** Supply text containing at least one character other than whitespace. */
const text = S.String.check(S.isPattern(/\S/u));

/** Receive a merge request. */
const ChangeEntry = S.Struct({
  /** Receive the number within the target project. */
  iid: HostId,

  /** Receive the project of the proposed commits. */
  source_project_id: HostId,

  /** Receive the project that would accept them. */
  target_project_id: HostId,

  /** Receive the newest commit. */
  sha: Revision,

  /** Receive the name of the target branch. */
  target_branch: text,

  /** Receive the number of changed files as text. GitLab adds it after the creation. */
  changes_count: S.optionalKey(S.NullOr(S.String)),

  /** Receive the compared commits, or null until GitLab has prepared the comparison. */
  diff_refs: S.NullOr(
    S.Struct({
      /**
       * Receive the common ancestor of the target branch and the newest commit, or null when GitLab
       * knows none.
       */
      base_sha: S.NullOr(Revision),
    }),
  ),
});

/** Decode a merge request. */
const decodeChange = S.decodeUnknownEffect(ChangeEntry);

/** Receive one version of a merge request. */
const VersionEntry = S.Struct({
  /** Receive the identifier, which every push replaces. */
  id: HostId,

  /** Receive the newest commit of the version. */
  head_commit_sha: Revision,

  /** Receive the number of changed files as text. */
  real_size: S.optionalKey(S.NullOr(S.String)),
});

/** Decode the newest version. A merge request without any version has nothing to compare. */
const decodeVersions = S.decodeUnknownEffect(S.NonEmptyArray(VersionEntry));

/** Decode a branch. */
const decodeBranch = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the newest commit of the branch. */
    commit: S.Struct({
      /** Receive the name of the commit. */
      id: Revision,
    }),
  }),
);

/** Receive one changed file. */
const FileEntry = S.Struct({
  /** Receive the path before the change. */
  old_path: text,

  /** Receive the path after the change. */
  new_path: text,

  /** Receive whether the file is new. */
  new_file: S.Boolean,

  /** Receive whether the file was renamed. */
  renamed_file: S.Boolean,

  /** Receive whether the file was deleted. */
  deleted_file: S.Boolean,

  /** Receive whether GitLab left out the changed lines to keep the answer small. */
  collapsed: S.Boolean,

  /** Receive whether the changed lines are too large to be sent. */
  too_large: S.Boolean,

  /** Receive the changed lines in unified form, without a file header. */
  diff: S.String,
});

/** Decode one page of changed files. */
const decodeFiles = S.decodeUnknownEffect(S.Array(FileEntry));

/** List every state of a pipeline or a job. Another one makes the whole answer invalid. */
const HostState = S.Literals([
  /** The work was created and waits for an earlier stage. */
  "created",
  /** The work waits for a resource that other work holds. */
  "waiting_for_resource",
  /** The work waits for an answer of an external system. */
  "waiting_for_callback",
  /** The work is prepared. */
  "preparing",
  /** The work waits for a runner. */
  "pending",
  /** The work starts at a later time. */
  "scheduled",
  /** The work has started. */
  "running",
  /** The work is stopped and still cleans up. */
  "canceling",
  /** The work succeeded. */
  "success",
  /** The work failed. */
  "failed",
  /** Someone or something stopped the work. */
  "canceled",
  /** The work did not run. */
  "skipped",
  /** The work waits for a person. */
  "manual",
]);

/** Describe the fields that identify a pipeline, wherever GitLab mentions one. */
const pipelineIdentity = {
  /** Receive the identifier, which rises with every new pipeline of the installation. */
  id: HostId,

  /** Receive the project that runs the pipeline. */
  project_id: HostId,

  /** Receive the commit that the pipeline runs for. */
  sha: Revision,
};

/** Receive the identity of a pipeline that another item names. */
const IdentityEntry = S.Struct(pipelineIdentity);

/** Receive one pipeline. */
const PipelineEntry = S.Struct({
  ...pipelineIdentity,

  /** Receive the branch, the tag or the other reference that the pipeline ran for. */
  ref: text,

  /** Receive the state. */
  status: HostState,

  /** Receive what started the pipeline. */
  source: text,

  /** Receive the address of the pipeline's page. */
  web_url: S.optionalKey(S.NullOr(S.String)),
});

/** Decode one pipeline. */
const decodePipeline = S.decodeUnknownEffect(PipelineEntry);

/** Decode one page of pipelines. */
const decodePipelines = S.decodeUnknownEffect(S.Array(PipelineEntry));

/** Describe the fields that an ordinary job shares with a trigger job. */
const jobFields = {
  /** Receive the identifier, which every attempt replaces with a higher one. */
  id: HostId,

  /** Receive the name, which every attempt keeps. */
  name: text,

  /** Receive the name of the stage. */
  stage: text,

  /** Receive the state. */
  status: HostState,

  /** Receive whether the pipeline can pass without the job. */
  allow_failure: S.Boolean,

  /** Receive the reason of a failure. GitLab leaves it out for any other job. */
  failure_reason: S.optionalKey(S.NullOr(text)),

  /** Receive the pipeline that holds the job. */
  pipeline: IdentityEntry,

  /** Receive the address of the job's page. */
  web_url: S.optionalKey(S.NullOr(S.String)),
};

/** Receive one job. */
const JobEntry = S.Struct(jobFields);

/** Decode one page of jobs. */
const decodeJobs = S.decodeUnknownEffect(S.Array(JobEntry));

/** Receive one job that starts another pipeline. */
const TriggerEntry = S.Struct({
  ...jobFields,

  /** Receive the started pipeline, or null when none was started. */
  downstream_pipeline: S.NullOr(IdentityEntry),
});

/** Decode one page of trigger jobs. */
const decodeTriggers = S.decodeUnknownEffect(S.Array(TriggerEntry));

/** Receive a value that GitLab can leave out. */
type Reported<T> =
  /** GitLab reports the value. */
  | T
  /** GitLab reports that there is none. */
  | null
  /** GitLab omits the field. */
  | undefined;

/** Name the project that a citation points to. */
type CitedProject = {
  /** Supply the installation. */
  readonly instance: RepositoryInstance;

  /** Identify the project. */
  readonly projectId: string;
};

/** Supply what a citation says about one item. */
type CitedEntry = {
  /** Name the type of the item. */
  readonly kind: Citation["kind"];

  /** Supply the identifier of the item. */
  readonly id: string;

  /** Supply the commit of the pipeline, or null for a file. */
  readonly revision: Citation["revision"];

  /** Supply the used fields, whose digest shows a later edit. */
  readonly entry: unknown;
};

/** Point to one item. Only used fields enter the digest, so an unused field changes nothing. */
function cite(
  { instance, projectId }: CitedProject,
  { kind, id, revision, entry }: CitedEntry,
): Citation {
  return {
    instance: instance.id,
    repositoryId: projectId,
    kind,
    id,
    revision,
    digest: jsonDigest(entry),
  };
}

/**
 * Detect a page of the installation. The slash ends the web origin. Without it the comparison would
 * also accept another port, a user before another host, and a host whose name only begins alike.
 */
function isOwnPage({ href }: URL, { webOrigin }: RepositoryInstance) {
  return href.startsWith(`${webOrigin}/`);
}

/** Receive the link of an item, or no field without a usable address. */
type ItemLink = Pick<ListedPipeline, "link">;

/** Leave the link of an item out. */
function withoutLink(): ItemLink {
  return {};
}

/** Link an item to its page by the resolved address, so that the text shows where it leads. */
function linkTo({ href }: URL): ItemLink {
  return {
    link: href,
  };
}

/**
 * Keep the address of a page only if it belongs to the installation and names no user. A malformed
 * address is left out like a foreign one, because a link proves nothing.
 * @param project Project of the item, whose installation must hold the page.
 * @param reported Address in the answer of GitLab.
 * @returns The resolved address as the link, or no field without a usable address.
 */
function linkFrom({ instance }: CitedProject, reported: Reported<string>): ItemLink {
  const address = reported ?? "";

  if (!URL.canParse(address)) {
    return withoutLink();
  }

  const page = new URL(address);

  return isOwnPage(page, instance) ? linkTo(page) : withoutLink();
}

/**
 * Read a count that GitLab sends as text.
 * @param reported Text in the answer of GitLab, which can be absent.
 * @returns The count, or null for anything except a decimal number.
 */
function decimalCount(reported: Reported<string>) {
  const digits = reported ?? "";

  return /^[0-9]+$/u.test(digits) ? Number(digits) : null;
}

/**
 * Translate a count of files. GitLab puts a plus sign behind the count of a list that it cut.
 * @param reported Count in the answer of GitLab, which can be absent.
 * @returns The count, `cut` for a cut list, or null without a usable count.
 */
function fileCountOf(reported: Reported<string>): FileCount {
  const isCut = reported?.endsWith("+") ?? false;

  return isCut ? "cut" : decimalCount(reported);
}

/** Translate a merge request. */
function toChange(entry: typeof ChangeEntry.Type): ListedChange {
  return {
    number: entry.iid,
    targetRepositoryId: String(entry.target_project_id),
    sourceRepositoryId: String(entry.source_project_id),
    head: entry.sha,
    targetBranch: entry.target_branch,
    comparisonBase: entry.diff_refs?.base_sha ?? null,
    changedFiles: fileCountOf(entry.changes_count),
  };
}

/** Translate a version of a merge request. */
function toVersion(entry: typeof VersionEntry.Type): ChangeVersion {
  return {
    id: String(entry.id),
    head: entry.head_commit_sha,
    changedFiles: fileCountOf(entry.real_size),
  };
}

/** List the lines with a sign. The diff has no file header, so `+++` is an added `++`. */
function linesWithSign(diff: string, sign: string) {
  /** Detect a line with the sign. */
  function hasSign(line: string) {
    return line.startsWith(sign);
  }

  return diff.split("\n").filter(hasSign);
}

/**
 * Count the lines with a sign.
 * @param diff Changed lines in unified form, without a file header.
 * @param sign Sign at the start of a counted line, such as `+`.
 * @returns The number of lines that start with the sign.
 */
function countLines(diff: string, sign: string) {
  const lines = linesWithSign(diff, sign);

  return lines.length;
}

/** Receive the counts of the changed lines, or no field for a withheld diff. */
type LineCounts = Pick<ChangedFile, "additions" | "deletions">;

/** Leave the counts of a withheld diff out, because unknown lines differ from zero lines. */
function withoutCounts(): LineCounts {
  return {};
}

/** Count the added and the removed lines of a diff. */
function countChanges(diff: string): LineCounts {
  return {
    additions: countLines(diff, "+"),
    deletions: countLines(diff, "-"),
  };
}

/** Count the changed lines unless GitLab withheld the diff. */
function lineCountsOf({
  collapsed,
  too_large: isTooLarge,
  diff,
}: typeof FileEntry.Type): LineCounts {
  const isWithheld = collapsed || isTooLarge;

  return isWithheld ? withoutCounts() : countChanges(diff);
}

/** Name what happened to a file. */
function fileChangeOf({
  new_file: isNew,
  deleted_file: isDeleted,
  renamed_file: isRenamed,
}: typeof FileEntry.Type): ChangedFile["change"] {
  if (isNew) {
    return "added";
  }

  if (isDeleted) {
    return "removed";
  }

  return isRenamed ? "renamed" : "modified";
}

/**
 * Translate one changed file. Its path is its identifier, and the list names no commit. The digest
 * leaves the changed lines out, because they can contain a credential.
 */
function toFile(project: CitedProject, entry: typeof FileEntry.Type): ChangedFile {
  const { old_path: oldPath, new_path: path } = entry;

  const change = fileChangeOf(entry);

  const content = {
    path,
    previousPath: change === "renamed" ? oldPath : null,
    change,
    ...lineCountsOf(entry),
  };

  return {
    citation: cite(project, {
      kind: "file",
      id: path,
      revision: null,
      entry: content,
    }),
    ...content,
  };
}

/** Receive the progress and the conclusion of a pipeline or a job. */
type Outcome = Pick<Pipeline, "status" | "conclusion">;

/** Describe work that waits for its start. */
const queued: Outcome = {
  status: "queued",
  conclusion: null,
};

/** Describe work that has started and not ended. */
const running: Outcome = {
  status: "running",
  conclusion: null,
};

/** Describe work that ended. */
function completed(conclusion: Conclusion): Outcome {
  return {
    status: "completed",
    conclusion,
  };
}

/** Translate every state. */
const outcomes: Readonly<Record<typeof HostState.Type, Outcome>> = {
  created: queued,
  waiting_for_resource: queued,
  waiting_for_callback: queued,
  preparing: queued,
  pending: queued,
  scheduled: queued,
  running,
  canceling: running,
  success: completed("success"),
  failed: completed("failure"),
  canceled: completed("cancelled"),
  skipped: completed("skipped"),

  // This work counts as completed, because GitLab does not go on by itself.
  manual: completed("actionRequired"),
};

/** List the reasons of a failure that mean that the time ran out. */
const timeoutReasons = new Set<Reported<string>>([
  "job_execution_timeout",
  "stuck_or_timeout_failure",
]);

/** Translate the state of a job together with the reason of its failure. */
function jobOutcomeOf({ status, failure_reason: failureReason }: typeof JobEntry.Type): Outcome {
  const hasTimedOut = status === "failed" && timeoutReasons.has(failureReason);

  return hasTimedOut ? completed("timedOut") : outcomes[status];
}

/** List the sources of a pipeline that a trigger job of another pipeline started. */
const downstreamSources = new Set(["parent_pipeline", "pipeline"]);

/** Match the reference of a merge request and find what the pipeline tested. */
const changeReference = /^refs\/merge-requests\/[0-9]+\/(head|merge|train)$/u;

/** Translate the end of such a reference. */
const changeKinds = new Map<Reported<string>, Pipeline["kind"]>([
  ["head", "mergeRequest"],
  ["merge", "mergedResult"],
  ["train", "mergeTrain"],
]);

/** Name what a pipeline tested. A child keeps the reference of its parent, so its source decides. */
function pipelineKindOf({ source, ref }: typeof PipelineEntry.Type): Pipeline["kind"] {
  if (downstreamSources.has(source)) {
    return "downstream";
  }

  const changeKind = changeKinds.get(changeReference.exec(ref)?.[1]);

  if (changeKind) {
    return changeKind;
  }

  return source === "push" ? "branch" : "other";
}

/** Translate one pipeline without its jobs. */
function toPipeline(project: CitedProject, entry: typeof PipelineEntry.Type): ListedPipeline {
  const { id, project_id: projectId, sha, ref, source, status, web_url: address } = entry;

  // The list of a merge request also names pipelines of other projects, and each project keeps its
  // own ones.
  const producer: CitedProject = {
    ...project,
    projectId: String(projectId),
  };

  return {
    citation: cite(producer, {
      kind: "pipeline",
      id: String(id),
      revision: sha,
      entry,
    }),
    projectId: producer.projectId,
    sha,
    ref,
    source,
    kind: pipelineKindOf(entry),
    ...outcomes[status],
    ...linkFrom(producer, address),
  };
}

/** Translate the identity of a pipeline to its address. */
function toPipelineLink({
  id,
  project_id: projectId,
  sha,
}: typeof IdentityEntry.Type): PipelineLink {
  return {
    projectId: String(projectId),
    pipelineId: String(id),
    sha,
  };
}

/** Receive the reason of a failure, or no field for a job without one. */
type FailureReason = Pick<ListedJob, "failureReason">;

/** Leave the reason of a failure out. */
function withoutReason(): FailureReason {
  return {};
}

/** Name the reason of a failure. */
function failedFor(failureReason: string): FailureReason {
  return {
    failureReason,
  };
}

/** Translate the fields that an ordinary job shares with a trigger job. */
function describeJob(
  project: CitedProject,
  kind: Citation["kind"],
  entry: typeof JobEntry.Type,
): ListedJob {
  const {
    id,
    name,
    stage,
    allow_failure: allowFailure,
    failure_reason: failureReason,
    pipeline,
    web_url: address,
  } = entry;

  return {
    citation: cite(project, {
      kind,
      id: String(id),
      revision: pipeline.sha,
      entry,
    }),
    name,
    stage,
    ...jobOutcomeOf(entry),
    allowFailure,
    ...(failureReason ? failedFor(failureReason) : withoutReason()),
    ...linkFrom(project, address),
  };
}

/** Translate one job without its log. */
function toJob(project: CitedProject, entry: typeof JobEntry.Type): ListedJob {
  return describeJob(project, "job", entry);
}

/** Translate one trigger job together with the address of the pipeline that it started. */
function toTrigger(project: CitedProject, entry: typeof TriggerEntry.Type): ListedTrigger {
  const { downstream_pipeline: started } = entry;

  return {
    ...describeJob(project, "triggerJob", entry),
    downstream: started ? toPipelineLink(started) : null,
  };
}

/** Ask for one resource below the API root. */
type Question<A> = {
  /** List the path segments below the API root. */
  readonly segments: readonly string[];

  /** Optionally ask for one page of a list. Leave it out for a single resource. */
  readonly query?: RepositoryQuery;

  /** Decode the used fields of the body. The error can quote the body and is never passed on. */
  readonly decode: (body: unknown) => Effect.Effect<A, unknown>;

  /** Optionally refuse an answer about something else than the question. */
  readonly accepts?: (content: A) => boolean;
};

/** Receive one decoded answer. */
type HostAnswer<A> = {
  /** Receive the used fields of the body. */
  readonly content: A;

  /** State whether GitLab announces a further page. */
  readonly more: boolean;

  /** Receive the count of the whole list, or null when GitLab leaves it out. */
  readonly total: Page<A>["total"];
};

/** Read one resource and keep only its used fields. */
type ReadAnswer = <A>(
  source: VerifiedRead,
  question: Question<A>,
) => Effect.Effect<HostAnswer<A>, ReadRefusal>;

/** Name the header with the number of a further page. GitLab sends it empty on the last one. */
const nextPageHeader = "x-next-page";

/** Look for the number of a further page. A single resource has none. */
function announcesNext(header: RepositoryReply["header"]) {
  return Boolean(header(nextPageHeader));
}

/** Detect a page of a list without the header, which could hide that another page follows. */
function hidesNext(query: Question<unknown>["query"], header: RepositoryReply["header"]) {
  return query !== undefined && header(nextPageHeader) === null;
}

/** Read the count of a list. GitLab leaves it out for a very long one. */
function totalOf(header: RepositoryReply["header"]) {
  return decimalCount(header("x-total"));
}

/** Ask for this many files on each page, because every file brings its changed lines along. */
const filePageSize = 20;

/** Ask for this many items on each page of any other list, which is the most that GitLab permits. */
const pageSize = 100;

/** Ask for one page. GitLab can return smaller pages, so only its header announces the next one. */
function pageQuery(page: number, size: number): RepositoryQuery {
  return {
    page: String(page),
    per_page: String(size),
  };
}

/** Ask for one page of jobs with the attempts that a later one replaced. */
function attemptQuery(page: number): RepositoryQuery {
  return {
    include_retried: "true",
    ...pageQuery(page, pageSize),
  };
}

/** Address a project. The target keeps its configured path, and any other has only a number. */
function projectAddress({ binding, path }: VerifiedRead, projectId: string) {
  return projectId === binding.repositoryId ? projectSegments(path) : ["projects", projectId];
}

/** Address a merge request of the target. */
function changeAddress({ path }: VerifiedRead, number: number) {
  return [...projectSegments(path), "merge_requests", String(number)];
}

/** Address a pipeline in the project that ran it. */
function pipelineAddress(source: VerifiedRead, { projectId, pipelineId }: PipelineLink) {
  return [...projectAddress(source, projectId), "pipelines", pipelineId];
}

/** Translate every entry of a page with the project that its citations name. */
function translatePage<A, T>(
  project: CitedProject,
  { content, more, total }: HostAnswer<readonly A[]>,
  translate: (project: CitedProject, entry: A) => T,
): Page<T> {
  /** Translate one entry. */
  function translated(entry: A) {
    return translate(project, entry);
  }

  return {
    items: content.map(translated),
    more,
    total,
  };
}

/** Read what belongs to the merge request itself. All of it is asked of the target. */
function changeReads(read: ReadAnswer, instance: RepositoryInstance) {
  /** Name the target as the project that the citations point to. */
  function citedTarget({ binding }: VerifiedRead): CitedProject {
    return {
      instance,
      projectId: binding.repositoryId,
    };
  }

  /** Read the present state of a merge request. */
  const change = Effect.fn(function* (source: VerifiedRead, number: number) {
    const { content } = yield* read(source, {
      segments: changeAddress(source, number),
      decode: decodeChange,
    });

    return toChange(content);
  });

  /** Read the newest version, which GitLab lists first. */
  const version = Effect.fn(function* (source: VerifiedRead, number: number) {
    const { content } = yield* read(source, {
      segments: [...changeAddress(source, number), "versions"],
      query: pageQuery(1, 1),
      decode: decodeVersions,
    });

    return toVersion(content[0]);
  });

  /** Read the newest commit of a branch. */
  const branchTip = Effect.fn(function* (source: VerifiedRead, branch: string) {
    const { content } = yield* read(source, {
      segments: [...projectSegments(source.path), "repository", "branches", branch],
      decode: decodeBranch,
    });

    return content.commit.id;
  });

  /** Read one page of changed files. */
  const files = Effect.fn(function* (source: VerifiedRead, number: number, page: number) {
    const answer = yield* read(source, {
      segments: [...changeAddress(source, number), "diffs"],
      query: pageQuery(page, filePageSize),
      decode: decodeFiles,
    });

    return translatePage(citedTarget(source), answer, toFile);
  });

  /** Read one page of the pipelines of any commit. */
  const pipelines = Effect.fn(function* (source: VerifiedRead, number: number, page: number) {
    const answer = yield* read(source, {
      segments: [...changeAddress(source, number), "pipelines"],
      query: pageQuery(page, pageSize),
      decode: decodePipelines,
    });

    return translatePage(citedTarget(source), answer, toPipeline);
  });

  return {
    change,
    version,
    branchTip,
    files,
    pipelines,
  };
}

/** Build a comparison of a reported identity with the pipeline that was asked for. */
function identifies(link: PipelineLink) {
  /** Compare the project, the pipeline and the commit. */
  return function isAsked(entry: typeof IdentityEntry.Type) {
    return isDeepStrictEqual(toPipelineLink(entry), link);
  };
}

/** Build a check that every job of a page belongs to the pipeline that was asked for. */
function holdsOnly(link: PipelineLink) {
  const isAsked = identifies(link);

  /** Compare the pipeline of one job. */
  function belongs({ pipeline }: typeof JobEntry.Type) {
    return isAsked(pipeline);
  }

  /** Compare the pipelines of all jobs. */
  return function allBelong(entries: readonly (typeof JobEntry.Type)[]) {
    return entries.every(belongs);
  };
}

/** Read one pipeline and its jobs in the project that ran it. */
function pipelineReads(read: ReadAnswer, instance: RepositoryInstance) {
  /** Name the project that ran the pipeline as the one that the citations point to. */
  function citedProducer({ projectId }: PipelineLink): CitedProject {
    return {
      instance,
      projectId,
    };
  }

  /** Read one pipeline that a trigger job started. */
  const pipeline = Effect.fn(function* (source: VerifiedRead, link: PipelineLink) {
    const { content } = yield* read(source, {
      segments: pipelineAddress(source, link),
      decode: decodePipeline,
      accepts: identifies(link),
    });

    return toPipeline(citedProducer(link), content);
  });

  /** Read one page of jobs with every attempt. */
  const jobs = Effect.fn(function* (source: VerifiedRead, link: PipelineLink, page: number) {
    const answer = yield* read(source, {
      segments: [...pipelineAddress(source, link), "jobs"],
      query: attemptQuery(page),
      decode: decodeJobs,
      accepts: holdsOnly(link),
    });

    return translatePage(citedProducer(link), answer, toJob);
  });

  /** Read one page of trigger jobs with every attempt. */
  const triggers = Effect.fn(function* (source: VerifiedRead, link: PipelineLink, page: number) {
    const answer = yield* read(source, {
      segments: [...pipelineAddress(source, link), "trigger_jobs"],
      query: attemptQuery(page),
      decode: decodeTriggers,
      accepts: holdsOnly(link),
    });

    return translatePage(citedProducer(link), answer, toTrigger);
  });

  return {
    pipeline,
    jobs,
    triggers,
  };
}

/**
 * Limit one log to 200 lines and 16 KiB, taken from its first 10 MiB. Only logs of failed jobs are
 * read, and GitLab Runner ends each of them with the marked line.
 */
const excerptLimits: ExcerptLimits = {
  marker: "ERROR: Job failed",
  endsWithMarker: true,
  scanBytes: 10 * 1024 * 1024,
  lines: 200,
  bytes: 16 * 1024,
};

/** Keep the relevant part of a log while its stream is open. */
function readExcerpt(stream: ReadableStream<Uint8Array>) {
  return excerptOf(stream, excerptLimits);
}

/** Read the log of one job. GitLab sends it itself, so a redirect is refused. */
function readJobLog(source: VerifiedRead, { projectId, jobId }: JobAddress) {
  return source.api.stream(
    [...projectAddress(source, projectId), "jobs", jobId, "trace"],
    readExcerpt,
  );
}

/**
 * Read merge requests and their pipelines from one GitLab installation. It reads the merge request
 * with its newest version, its changed files and its pipelines, the tip of a branch, and the jobs
 * and trigger jobs of a pipeline in every attempt. Of a job log it returns only a redacted excerpt.
 * An answer that is missing, has another form, has an unknown state or concerns another pipeline
 * fails with a typed refusal, which the collection records as missing evidence. So does a page of a
 * list that does not say whether another one follows. A link is kept only if it leads to the
 * installation and names no user. It never sends a request that changes something.
 * @param instance Installation that every citation and every failure names and that every kept link
 * belongs to. The collection refuses a target of another installation.
 * @returns The translation of GitLab for a collection of pipelines.
 */
export function gitlabPipelines(instance: RepositoryInstance): PipelineReader {
  /** Drop the decoding error, which can quote the body. */
  function invalidReport() {
    return repositoryFailure(instance, "InvalidReport");
  }

  /** Read one resource below the API root. A failure of the API stays unchanged. */
  function read<A>(
    source: VerifiedRead,
    { segments, query, decode, accepts }: Question<A>,
  ): Effect.Effect<HostAnswer<A>, ReadRefusal> {
    return Effect.gen(
      /** Decode the body, compare it with the question and look for a further page. */
      function* readAnswer() {
        const { body, header } = yield* source.api.get(segments, query);

        const content = yield* decode(body).pipe(Effect.mapError(invalidReport));

        const isAccepted = accepts?.(content) ?? true;

        const isUsable = isAccepted && !hidesNext(query, header);

        if (!isUsable) {
          return yield* Effect.fail(invalidReport());
        }

        return {
          content,
          more: announcesNext(header),
          total: totalOf(header),
        };
      },
    );
  }

  return {
    provider: "gitlab",
    instance: instance.id,
    ...changeReads(read, instance),
    ...pipelineReads(read, instance),
    excerpt: readJobLog,
  };
}
