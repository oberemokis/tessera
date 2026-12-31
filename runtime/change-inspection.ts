import type { ReadableStream } from "node:stream/web";
import { isDeepStrictEqual } from "node:util";
import { Clock, Effect, Option, Result, Schema as S } from "effect";
import { ReferenceRejected, type RepositoryReference } from "../core/repository.ts";
import { Revision } from "../evaluation/change-gate.ts";
import { readSameChange, readSameRepository } from "./change-identity.ts";
import {
  failedExtent,
  isIncomplete,
  joinSections,
  limited,
  recordFailure,
  replaceItems,
  truncate,
  unanswered,
  whole,
  type Extent,
} from "./coverage.ts";
import { redactCredentials } from "./log-excerpt.ts";
import {
  readWithLookup,
  RepositoryFailure,
  type ReadRefusal,
  type RepositoryHost,
  type RepositoryLookup,
  type RepositoryQuery,
  type RepositoryReading,
  type RepositoryRefusal,
  type VerifiedRead,
} from "./repository-host.ts";
import { readOrigin } from "./run-origin.ts";
import { limitTexts, totalTextLimit, type Written } from "./text-limits.ts";
import { readWorkflowFiles } from "./workflow-files.ts";

/** Supply text containing at least one character other than whitespace. */
const text = S.String.check(S.isPattern(/\S/u));

/** Supply a whole number that is not negative, such as a count or a time. */
const count = S.Int.check(S.isGreaterThanOrEqualTo(0));

/** Supply a line number or an attempt, which both start at one. */
const position = S.Int.check(S.isGreaterThan(0));

/** Supply a lowercase SHA-256 hex digest. */
const digest = S.String.check(S.isPattern(/^[a-f0-9]{64}$/u));

/** State how much of a part was read. Only `complete` permits a conclusion from a missing item. */
export const Coverage = S.Literals([
  /** Every item was read, and nothing contradicts the count of the host. */
  "complete",
  /** Some items were read, and others are missing. */
  "truncated",
  /** The host refused the read to this account. */
  "forbidden",
  /** The host gave no usable answer, or the part was discarded. */
  "unavailable",
]);

/** Receive how much of a part was read. */
export type Coverage = typeof Coverage.Type;

/** Explain why a part is not complete. */
export const CoverageReason = S.Literals([
  /** A limit on pages, calls or bytes ended the read. */
  "limit",
  /** The items repeat or do not match the count that the host reports. */
  "count",
  /** The change or its checks moved during the read, so the items could belong to two states. */
  "changed",
  /** The host asked for fewer requests. */
  "rateLimited",
  /**
   * The host or its log storage refused the read or hides the item. A log address that is not
   * permitted has no reason, because nothing was sent to it.
   */
  "refused",
  /** The answer does not have the documented form. */
  "invalid",
]);

/** Receive the reason for an incomplete part. */
export type CoverageReason = typeof CoverageReason.Type;

/** Hold the items of one part together with their coverage. */
export type Section<T> = {
  /** Receive how much of the part was read. */
  readonly coverage: Coverage;

  /** Receive the reason. It is absent for a complete part and when the host did not answer. */
  readonly reason?: CoverageReason;

  /** List the items that were read. A discarded part has none. */
  readonly items: readonly T[];
};

/**
 * Build the schema of one part.
 * @param item Schema of a single item.
 * @returns A schema that decodes the coverage, its reason and the items.
 */
function sectionOf<A>(item: S.Codec<A>) {
  return S.Struct({
    /** Record how much of the part was read. */
    coverage: Coverage,

    /** Record the reason. Omit it for a complete part and when the host did not answer. */
    reason: S.optionalKey(CoverageReason),

    /** Record the items that were read. */
    items: S.Array(item),
  });
}

/** Point to one item at its host, so that a reader can find it and notice a later edit. */
export const Citation = S.Struct({
  /** Name the installation that reported the item. */
  instance: text,

  /**
   * Identify the repository that keeps the item. This is usually the target, also for a change from a
   * fork. For a pipeline, its jobs and its trigger jobs it is the project that ran them, even if a
   * merge request of another project lists the pipeline.
   */
  repositoryId: text,

  /** Name the type of the item. An identifier is unique only within its type. */
  kind: S.Literals([
    /** The item is a changed file, identified by its path. */
    "file",
    /** The item is a review decision. */
    "review",
    /** The item is a comment on the changed files. */
    "threadComment",
    /** The item is a comment of the general conversation. */
    "comment",
    /** The item is a check run. */
    "check",
    /** The item is a commit status. */
    "status",
    /** The item is a workflow run. */
    "run",
    /** The item is one job of one attempt. */
    "job",
    /** The item is a pipeline. */
    "pipeline",
    /** The item is a job that starts another pipeline. */
    "triggerJob",
  ]),

  /** Supply the identifier that the host gave the item. */
  id: text,

  /** Record the commit that the item concerns, or null when the host names none. */
  revision: S.NullOr(Revision),

  /** Record the digest of the reported content. Another digest for the same item means an edit. */
  digest,
});

/** Receive the source of one item. */
export type Citation = typeof Citation.Type;

/** Identify an account of the host. */
export const Account = S.Struct({
  /** Supply the identifier, which survives a rename. */
  id: text,

  /** Supply the name at the time of the read. Never compare accounts by it. */
  name: S.String,
});

/** Receive one account of the host. */
export type Account = typeof Account.Type;

/** Fix the commits and repositories that all other parts belong to. */
export const Candidate = S.Struct({
  /** Identify the repository that would receive the change. */
  targetRepositoryId: text,

  /**
   * Identify the repository of the proposed commits, or null for a revision. A change whose fork is
   * deleted cannot be identified, so the lookup refuses it.
   */
  sourceRepositoryId: S.NullOr(text),

  /** Record the newest commit of the change, or the requested revision. */
  head: Revision,

  /**
   * Name the branch that would receive the change. It is null for a revision, or when the branch
   * moved during the collection. A branch with the same tip is still another target.
   */
  targetBranch: S.NullOr(text),

  /**
   * Record the newest commit of the target branch, or null when it is unknown or not concerned. The
   * branch itself supplies it, because a change can keep naming an earlier commit of its target.
   */
  targetTip: S.NullOr(Revision),

  /**
   * Record the common ancestor that the files are compared with, or null when it is unknown. It
   * differs from the target tip when the head or the comparison of the host is behind.
   */
  comparisonBase: S.NullOr(Revision),

  /**
   * Record the merge that the host prepared, only if its parents are exactly the target tip and the
   * head. It is null for any other merge and when the host prepared none.
   */
  mergeSha: S.NullOr(Revision),
});

/** Receive the commits and repositories of an inspection. */
export type Candidate = typeof Candidate.Type;

/** Record one file that the change touches. */
export const ChangedFile = S.Struct({
  /** Point to the file in the change. */
  citation: Citation,

  /** Supply the path after the change. */
  path: text,

  /** Supply the path before a rename or a copy, or null for any other change. */
  previousPath: S.NullOr(text),

  /** Name what happened to the file. */
  change: S.Literals([
    /** The file is new. */
    "added",
    /** The content changed. */
    "modified",
    /** The file is gone. */
    "removed",
    /** The file moved from the previous path. */
    "renamed",
    /** The file was copied from the previous path. */
    "copied",
    /** The host reports something that this record does not distinguish. */
    "other",
  ]),

  /**
   * Count the added lines. A host leaves the count out when it withholds the diff of a large or
   * collapsed file.
   */
  additions: S.optionalKey(count),

  /** Count the removed lines. It is left out in the same case as the added ones. */
  deletions: S.optionalKey(count),
});

/** Receive one changed file. */
export type ChangedFile = typeof ChangedFile.Type;

/** Record one review. The citation names the commit that was reviewed. */
export const Review = S.Struct({
  /** Point to the review and to the reviewed commit. */
  citation: Citation,

  /** Record the reviewer, or null for a deleted account. */
  author: S.NullOr(Account),

  /** Record the decision that the host reports. */
  decision: S.Literals([
    /** The reviewer accepted the reviewed commit. */
    "approved",
    /** The reviewer asked for changes. */
    "changesRequested",
    /** The reviewer decided nothing. */
    "commented",
    /** Someone withdrew the decision. */
    "dismissed",
    /** The review is not submitted. */
    "pending",
  ]),

  /** State whether the reviewed commit is not the present head. Such a review certifies nothing. */
  stale: S.Boolean,

  /** Record the time of submission in milliseconds since the Unix epoch, or null before it. */
  submittedAt: S.NullOr(count),

  /**
   * Record the untrusted text of the review, in which known forms of credentials are replaced. It
   * can be empty.
   */
  body: S.String,
});

/** Receive one review. */
export type Review = typeof Review.Type;

/** Record one untrusted text of a discussion. */
export const Comment = S.Struct({
  /** Point to the comment. */
  citation: Citation,

  /** Record the author, or null for a deleted account. */
  author: S.NullOr(Account),

  /** Record the time of creation in milliseconds since the Unix epoch. */
  createdAt: count,

  /** Record the time of the last edit in milliseconds since the Unix epoch. */
  updatedAt: count,

  /** Record the untrusted text, in which known forms of credentials are replaced. */
  body: S.String,
});

/** Receive one comment. */
export type Comment = typeof Comment.Type;

/** Record where a discussion was started and where it is now. */
export const ThreadPosition = S.Struct({
  /** Supply the path of the discussed file. */
  path: text,

  /** Record the line in the present diff, or null when the diff no longer contains it. */
  line: S.NullOr(position),

  /** Record the line at the start of the discussion, or null for a comment on the whole file. */
  originalLine: S.NullOr(position),

  /** Record the commit at the start of the discussion, or null when the host names none. */
  originalRevision: S.NullOr(Revision),

  /** State whether the discussed lines changed since then. The present line is then null. */
  outdated: S.Boolean,
});

/** Receive the position of a discussion. */
export type ThreadPosition = typeof ThreadPosition.Type;

/** Record one discussion of the changed files. */
export const Thread = S.Struct({
  /** Point to the comment that started the discussion. */
  citation: Citation,

  /** Record the discussed place. Replies share it. */
  position: ThreadPosition,

  /** State whether the discussion is resolved, or null when the host does not tell. */
  resolved: S.NullOr(S.Boolean),

  /** List the first comment and its replies from oldest to newest. */
  comments: S.NonEmptyArray(Comment),
});

/** Receive one discussion. */
export type Thread = typeof Thread.Type;

/** Record the progress of a check, a run or a job. */
export const Progress = S.Literals([
  /** The work waits for its start. */
  "queued",
  /** The work has started. */
  "running",
  /** The work ended, and its conclusion is final for this attempt. */
  "completed",
]);

/** Receive the progress of a check, a run or a job. */
export type Progress = typeof Progress.Type;

/** Record how completed work ended. */
export const Conclusion = S.Literals([
  /** The work succeeded. No other conclusion satisfies a required check. */
  "success",
  /** The work failed. */
  "failure",
  /** The work ended without a judgement. */
  "neutral",
  /** Someone or something stopped the work. */
  "cancelled",
  /** The work did not run. */
  "skipped",
  /** The work used up its time. */
  "timedOut",
  /** The work waits for a person. */
  "actionRequired",
  /** The host reports a conclusion that this record does not distinguish. */
  "other",
]);

/** Receive the end of completed work. */
export type Conclusion = typeof Conclusion.Type;

/** Record one check run. A repeated check has one record for each attempt. */
export const Check = S.Struct({
  /** Point to the check run. */
  citation: Citation,

  /** Identify the app that reported the check, or null when the host names none. */
  appId: S.NullOr(text),

  /** Supply the name, which several apps can use at once. */
  name: text,

  /** Record the commit that the check was reported for. */
  sha: Revision,

  /** Record the progress. */
  status: Progress,

  /** Record the conclusion, or null before the check completed. */
  conclusion: S.NullOr(Conclusion),

  /**
   * Record the start in milliseconds since the Unix epoch, or null when the host names none. The
   * newest check of an app without a workflow run counts.
   */
  startedAt: S.NullOr(count),

  /**
   * State whether the app reports checks for its workflow runs. Such a check without a `runId` has
   * a run that was not listed.
   */
  expectsRun: S.Boolean,

  /** Identify the workflow run. Omit it for an app that runs no workflow or an unlisted run. */
  runId: S.optionalKey(text),

  /** Record the attempt of the run, starting at one. Omit it without a run. */
  attempt: S.optionalKey(position),

  /** Record the path of the workflow file. Omit it without a run. */
  workflowPath: S.optionalKey(text),

  /** Record the event that started the run. Omit it without a run. */
  event: S.optionalKey(text),

  /**
   * State whether the run is known to have tested the listed commit. False means that its event
   * usually tests another commit, such as a merge. Omit it without a run.
   */
  testedListedCommit: S.optionalKey(S.Boolean),
});

/** Receive one check run. */
export type Check = typeof Check.Type;

/** Record one commit status. An earlier status of the same context stays in the list. */
export const CommitStatus = S.Struct({
  /** Point to the status. */
  citation: Citation,

  /** Supply the context, which any account with write access can use. */
  context: text,

  /** Identify the account that created the status, or null for a deleted account. */
  creatorId: S.NullOr(text),

  /** Record the commit of the status. */
  sha: Revision,

  /** Record the reported state. */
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

  /** Record the time of creation in milliseconds since the Unix epoch. The newest status counts. */
  createdAt: count,

  /**
   * State that several producers write statuses with this account, so the creator does not name one
   * of them. Omit it when the host shows no such sharing, which proves no single producer.
   */
  sharedCreator: S.optionalKey(S.Literal(true)),
});

/** Receive one commit status. */
export type CommitStatus = typeof CommitStatus.Type;

/** Record the newest attempt of one workflow run. */
export const Run = S.Struct({
  /** Point to the run. */
  citation: Citation,

  /** Supply the path of the workflow file. */
  workflowPath: text,

  /** Name the event that started the run. */
  event: text,

  /** Record the commit that the host lists the run under. The run can have tested a merge of it. */
  sha: Revision,

  /** Record the newest attempt, starting at one. */
  attempt: position,

  /** Record the progress of that attempt. */
  status: Progress,

  /** Record the conclusion of that attempt, or null before it completed. */
  conclusion: S.NullOr(Conclusion),

  /**
   * Record the creation of the run in milliseconds since the Unix epoch. A later attempt keeps it.
   * Omit it when the host names none.
   */
  createdAt: S.optionalKey(count),

  /** Name the branch that the run was started for. Omit it when the host names none. */
  headBranch: S.optionalKey(text),

  /** Identify the repository that holds this branch. Omit it when the host names none. */
  headRepositoryId: S.optionalKey(text),
});

/** Receive one workflow run. */
export type Run = typeof Run.Type;

/** Quote the relevant part of a job log. */
export const Excerpt = S.Struct({
  /** Record how much of the log was read. */
  coverage: Coverage,

  /** Record the reason. Omit it for a complete log and when the host did not answer. */
  reason: S.optionalKey(CoverageReason),

  /** Record the redacted and untrusted text. It is empty when the log could not be read. */
  text: S.String,
});

/** Receive the relevant part of a job log. */
export type Excerpt = typeof Excerpt.Type;

/** Record one job of one attempt. The job of a failed attempt stays beside the job of its retry. */
export const Job = S.Struct({
  /** Point to the job. Every attempt gives it another identifier. */
  citation: Citation,

  /** Identify the workflow run. */
  runId: text,

  /** Record the attempt that the job belongs to, starting at one. */
  attempt: position,

  /** Supply the name of the job. */
  name: text,

  /** Record the commit that the host lists the job under. */
  sha: Revision,

  /** Record the progress. */
  status: Progress,

  /** Record the conclusion, or null before the job completed. */
  conclusion: S.NullOr(Conclusion),

  /** Quote the log of a failed job. Omit it for any other job and beyond the limit of logs. */
  excerpt: S.optionalKey(Excerpt),
});

/** Receive one job. */
export type Job = typeof Job.Type;

/** Address a pipeline that a trigger job started. */
export const PipelineLink = S.Struct({
  /** Identify the project that runs the pipeline. */
  projectId: text,

  /** Identify the pipeline. */
  pipelineId: text,

  /** Record the commit that the pipeline runs for. */
  sha: Revision,
});

/** Receive the address of a started pipeline. */
export type PipelineLink = typeof PipelineLink.Type;

/** Describe the fields that an ordinary job of a pipeline shares with a trigger job. */
const pipelineJobFields = {
  /** Point to the job. Every attempt gives it another identifier. */
  citation: Citation,

  /** Supply the name of the job. Every attempt keeps it. */
  name: text,

  /** Supply the name of the stage that the job belongs to. */
  stage: text,

  /** Record the progress. */
  status: Progress,

  /** Record the conclusion, or null before the job completed. */
  conclusion: S.NullOr(Conclusion),

  /**
   * State whether the host counts the pipeline as passed without this job. That changes nothing for
   * a required job.
   */
  allowFailure: S.Boolean,

  /**
   * State whether a later attempt of the same name exists in this pipeline, or null when the list of
   * jobs is incomplete.
   */
  superseded: S.NullOr(S.Boolean),

  /** Name the reason of a failure in the words of the host. Omit it when the host names none. */
  failureReason: S.optionalKey(text),

  /** Supply the address of the job at its host. Omit it when the host names none. */
  link: S.optionalKey(text),
};

/** Record one job of a pipeline. An earlier attempt stays beside the later one. */
export const PipelineJob = S.Struct({
  ...pipelineJobFields,

  /** Quote the log of a failed job. Omit it for any other job and beyond the limit of logs. */
  excerpt: S.optionalKey(Excerpt),
});

/** Receive one job of a pipeline. */
export type PipelineJob = typeof PipelineJob.Type;

/** Record one job that starts another pipeline. It has no log of its own. */
export const TriggerJob = S.Struct({
  ...pipelineJobFields,

  /** Address the started pipeline, or null when the job started none. */
  downstream: S.NullOr(PipelineLink),
});

/** Receive one job that starts another pipeline. */
export type TriggerJob = typeof TriggerJob.Type;

/** Record one pipeline with the jobs of every attempt. */
export const Pipeline = S.Struct({
  /** Point to the pipeline. */
  citation: Citation,

  /** Identify the project that ran the pipeline. */
  projectId: text,

  /** Record the commit that the pipeline ran for. For a prepared merge this is the merge itself. */
  sha: Revision,

  /** Name the branch, the tag or the other reference that the pipeline ran for. */
  ref: text,

  /** Name what started the pipeline, in the words of the host. */
  source: text,

  /** Name what the pipeline tested. */
  kind: S.Literals([
    /** A push started the pipeline, with or without a change. A scheduled one is `other`. */
    "branch",
    /** The pipeline ran for the head of a change. */
    "mergeRequest",
    /** The pipeline ran for a merge of the change with its target. */
    "mergedResult",
    /** The pipeline ran for a merge that also contains the changes ahead of it in a merge train. */
    "mergeTrain",
    /** A trigger job of another pipeline started the pipeline. */
    "downstream",
    /** The host reports something that this record does not distinguish. */
    "other",
  ]),

  /** Record the progress. */
  status: Progress,

  /** Record the conclusion, or null before the pipeline completed. */
  conclusion: S.NullOr(Conclusion),

  /** Record the jobs of every attempt, except for the trigger jobs. */
  jobs: sectionOf(PipelineJob),

  /** Record the trigger jobs of every attempt. */
  triggers: sectionOf(TriggerJob),

  /** Supply the address of the pipeline at its host. Omit it when the host names none. */
  link: S.optionalKey(text),
});

/** Receive one pipeline. */
export type Pipeline = typeof Pipeline.Type;

/** Record the content of one workflow file at one commit of the candidate. */
export const WorkflowFile = S.Struct({
  /** Supply the path of the workflow file. */
  path: text,

  /** Record the commit that the file was read at. */
  commit: Revision,

  /** Identify the content of the file, or null when the commit does not contain the file. */
  blob: S.NullOr(Revision),
});

/** Receive the content of one workflow file at one commit. */
export type WorkflowFile = typeof WorkflowFile.Type;

/** Record what ties a workflow run to one change and to its present target. */
export const ChangeOrigin = S.Struct({
  /** Supply the number of the change in the target repository. */
  change: position,

  /** Name the branch of the proposed commits in the source repository. */
  headBranch: text,

  /** Record the time at which the change was opened, in milliseconds since the Unix epoch. */
  openedAt: count,

  /**
   * Record the last change of the target branch in milliseconds since the Unix epoch, or null when
   * the target never changed.
   */
  retargetedAt: S.NullOr(count),

  /** List the numbers of the other changes that have the same head. */
  otherChanges: S.Array(position),
});

/** Receive what ties a workflow run to one change. */
export type ChangeOrigin = typeof ChangeOrigin.Type;

/** Record the evidence about one change or revision at one time, for any provider. */
export const ChangeInspection = S.Struct({
  /** Select version 1 of this record. */
  version: S.Literal(1),

  /** Record the end of the collection in milliseconds since the Unix epoch. */
  observedAt: count,

  /** Fix the commits and repositories that the other parts belong to. */
  candidate: Candidate,

  /** Record the changed files. Omit the part for a revision without a change. */
  files: S.optionalKey(sectionOf(ChangedFile)),

  /** Record the reviews. Omit the part for a revision without a change. */
  reviews: S.optionalKey(sectionOf(Review)),

  /** Record the discussions of the files. Omit the part for a revision without a change. */
  threads: S.optionalKey(sectionOf(Thread)),

  /** Record the general conversation. Omit the part for a revision without a change. */
  comments: S.optionalKey(sectionOf(Comment)),

  /** Record the check runs of every attempt. */
  checks: sectionOf(Check),

  /** Record the commit statuses, including earlier ones. */
  statuses: sectionOf(CommitStatus),

  /** Record the workflow runs. */
  runs: sectionOf(Run),

  /** Record the jobs of every attempt. */
  jobs: sectionOf(Job),

  /**
   * Record the pipelines of the change and every downstream pipeline that was followed from them.
   * Omit the part for a host without pipelines.
   */
  pipelines: S.optionalKey(sectionOf(Pipeline)),

  /**
   * Record the workflow files at the commits of the candidate. Without this part nobody compared
   * the file that ran with the one at the target tip.
   */
  workflows: S.optionalKey(sectionOf(WorkflowFile)),

  /** Record what ties a run to the change. Omit it for a revision and when it is unknown. */
  origin: S.optionalKey(ChangeOrigin),

  /**
   * Record the time directly before the second look at the candidate, in milliseconds since the Unix
   * epoch. Nothing that happened later was compared.
   */
  comparedAt: S.optionalKey(count),
});

/** Receive the evidence about one change or revision. */
export type ChangeInspection = typeof ChangeInspection.Type;

/** Ask for the evidence about one change, or about one revision of the repository. */
export type InspectionRequest = RepositoryLookup & {
  /**
   * Optionally select a commit of the target repository. The reference must then name the
   * repository alone, and the inspection has no files, reviews, discussions or comments.
   */
  readonly revision?: string;
};

/** Receive one page of a list. */
export type Page<T> = {
  /** List the items of this page. */
  readonly items: readonly T[];

  /**
   * State whether the host announces a further page, or the list ends at a limit of the host. The
   * address of a further page is never used.
   */
  readonly more: boolean;

  /** Receive the count that the host reports for the whole list, or null when it reports none. */
  readonly total:
    /** The host reports this count. */
    | number
    /** The host reports no count. */
    | null;
};

/** Read one page of a list that belongs to a subject. Pages start at one. */
export type ReadPage<Subject, T> = (
  source: VerifiedRead,
  subject: Subject,
  page: number,
) => Effect.Effect<Page<T>, ReadRefusal>;

/** Receive the present state of a change, before its lists are read. */
export type ChangeState = Omit<Candidate, "comparisonBase"> & {
  /**
   * Receive the target commit that the host compares the changed files with. It can be older than
   * the target tip.
   */
  readonly listedTarget: string;

  /** Receive the number of changed files that the host counts on its own. */
  readonly changedFiles: number;

  /**
   * Receive the last change of the discussion or of the change itself in milliseconds since the
   * Unix epoch. It also moves with a push, so a head that moved and returned leaves a trace.
   */
  readonly updatedAt: number;

  /** Receive the time at which the change was opened, in milliseconds since the Unix epoch. */
  readonly openedAt: number;

  /** Receive the label by which the host finds the changes of the same source branch. */
  readonly sourceLabel:
    /** The host names this label. */
    | string
    /** The host names no label. */
    | null;

  /** Receive the name of the branch with the proposed commits. */
  readonly sourceBranch:
    /** The host names this branch. */
    | string
    /** The host names no branch. */
    | null;
};

/** Receive one file of the directory that holds the workflow files. */
export type WorkflowBlob = {
  /** Receive the path of the file. */
  readonly path: string;

  /** Receive the identifier of its content. */
  readonly blob: string;
};

/** Receive one change of a source branch, which can be the inspected one. */
export type SiblingChange = {
  /** Receive the number of the change. */
  readonly number: number;

  /** Receive its newest commit. */
  readonly head: string;

  /** Receive the time at which it was closed, in milliseconds since the Unix epoch. */
  readonly closedAt:
    /** The change was closed or merged at this time. */
    | number
    /** The change is open. */
    | null;
};

/** Receive one comment on the changed files before the comments are joined to discussions. */
export type ThreadPart = Comment & {
  /** Receive the place that the comment names. */
  readonly position: ThreadPosition;

  /** Receive the identifier of the first comment, or null when this one starts the discussion. */
  readonly replyTo:
    /** The comment answers this one. */
    | string
    /** The comment starts a discussion. */
    | null;
};

/** Connect the checks of a workflow run with the run itself. */
type SuiteMember = {
  /** Identify the suite that a run shares with its checks. */
  readonly suiteId:
    /** The host names this suite. */
    | string
    /** The host names no suite. */
    | null;
};

/** Receive one check run before it is joined with its workflow run and its job. */
export type CheckPart = Check & SuiteMember;

/** Receive one workflow run before the checks take its workflow and event. */
export type RunPart = Run &
  SuiteMember & {
    /** State whether the event of the run is known to test the listed commit. */
    readonly testsListedCommit: boolean;
  };

/** Name one attempt of a workflow run. */
export type RunAttempt = {
  /** Identify the workflow run. */
  readonly runId: string;

  /** Supply the attempt, starting at one. */
  readonly attempt: number;
};

/**
 * Translate one provider's evidence into the shared record. Every read sends GET requests only. A
 * read fails with a typed refusal, and the inspection decides what the missing evidence means.
 */
export type ChangeReader = {
  /** Name the provider, which must be the one that verified the target. */
  readonly provider: string;

  /** List the host name suffixes that serve job logs, each with its leading dot. */
  readonly logHosts: readonly string[];

  /** Read the identifier of the repository that the path of the target leads to now. */
  readonly repository: (source: VerifiedRead) => Effect.Effect<string, ReadRefusal>;

  /**
   * Read the present state of a change by its number. Both repositories in it come from the answer
   * of the host and not from the verified target, so that the inspection can compare them.
   */
  readonly change: (
    source: VerifiedRead,
    number: number,
  ) => Effect.Effect<ChangeState, ReadRefusal>;

  /** Read the common ancestor of the listed target commit and the head. */
  readonly comparisonBase: (
    source: VerifiedRead,
    listedTarget: string,
    head: string,
  ) => Effect.Effect<string, ReadRefusal>;

  /** Read the changed files of a change number. */
  readonly files: ReadPage<number, ChangedFile>;

  /** Read the reviews of a change number. The inspection decides which of them are stale. */
  readonly reviews: ReadPage<number, Omit<Review, "stale">>;

  /** Read the comments on the files of a change number. */
  readonly threadParts: ReadPage<number, ThreadPart>;

  /** Read the general conversation of a change number. */
  readonly comments: ReadPage<number, Comment>;

  /** Read the check runs of a commit, including those of earlier attempts. */
  readonly checks: ReadPage<string, CheckPart>;

  /** Read the statuses of a commit, including earlier ones. */
  readonly statuses: ReadPage<string, CommitStatus>;

  /** Read the workflow runs of a commit. */
  readonly runs: ReadPage<string, RunPart>;

  /** Read the jobs of one attempt, without their logs. */
  readonly jobs: ReadPage<RunAttempt, Job>;

  /**
   * Read every file directly in the directory of the workflow files at a commit. A directory that
   * the host can have cut off is a failure.
   */
  readonly workflowFiles: (
    source: VerifiedRead,
    commit: string,
  ) => Effect.Effect<readonly WorkflowBlob[], ReadRefusal>;

  /**
   * Read the times at which the target branch of a change number was replaced, in milliseconds since
   * the Unix epoch. A page without such a time can be followed by one that has it.
   */
  readonly retargets: ReadPage<number, number>;

  /** Read every open or closed change of a source branch by the label of that branch. */
  readonly sameSource: ReadPage<string, SiblingChange>;

  /** Read the relevant part of a job's log by the identifier of the job. */
  readonly excerpt: (source: VerifiedRead, jobId: string) => Effect.Effect<Excerpt, ReadRefusal>;
};

/** Limit the pages of each list, so that one change cannot use up the calls of a stage. */
const pageLimits = {
  files: 30,
  reviews: 5,
  threadParts: 10,
  comments: 5,
  checks: 10,
  statuses: 5,
  runs: 5,
  jobs: 3,
};

/** Limit the attempts of one run whose jobs are read, the newest first. */
const attemptsPerRun = 10;

/** Limit the attempts of all runs together. */
const attemptLimit = 50;

/** Decode a requested revision. */
const decodeRevision = S.decodeUnknownResult(Revision);

/**
 * Detect a reference that names a change. A link to any other page is refused by the lookup.
 * @param reference Untrusted reference of a request.
 * @returns Whether the reference can only concern a change.
 */
export function namesChange(reference: RepositoryReference) {
  if (reference.kind === "link") {
    return true;
  }

  return reference.kind === "alias" && reference.change !== undefined;
}

/** Accept a request only if it names either a change or one complete revision. */
function checkRequest({
  reference,
  revision,
}: InspectionRequest): Result.Result<void, ReferenceRejected> {
  const hasOneSubject = namesChange(reference) !== (revision !== undefined);

  const isReadable = revision === undefined || Result.isSuccess(decodeRevision(revision));

  const isAcceptable = hasOneSubject && isReadable;

  if (!isAcceptable) {
    return Result.fail(
      new ReferenceRejected({
        reason: "Malformed",
      }),
    );
  }

  return Result.succeed(undefined);
}

/** Describe a part whose items do not match the count of the host. */
export const miscounted: Extent = {
  coverage: "truncated",
  reason: "count",
};

/** Replace a part whose items could belong to two states. */
export const discarded: Section<never> = {
  coverage: "unavailable",
  reason: "changed",
  items: [],
};

/**
 * Read a single value whose absence the record permits.
 * @param read Read of the value.
 * @returns The value, or null after a failure of the host. A withdrawn access and an unsafe
 * connection stay failures.
 */
export function orUnknown<A>(read: Effect.Effect<A, ReadRefusal>) {
  /** Replace a recorded failure with null. */
  function knownOrNull(answer: Result.Result<A, RepositoryFailure>) {
    return Result.getOrNull(answer);
  }

  return Effect.map(recordFailure(read), knownOrNull);
}

/** Hold the request of a host to send less. */
type KnownLimit =
  /** The host asked for fewer requests. */
  | RepositoryFailure
  /** The host still answers. */
  | null;

/** Offer the reads of one collection together with the memory of a rate limit. */
type LimitedSource = {
  /** Read from the target until a rate limit is known. */
  readonly source: VerifiedRead;

  /** Look up the rate limit that ended the reads. */
  readonly knownLimit: () => KnownLimit;
};

/**
 * Answer every read after a rate limit with that limit, so that the host receives no more.
 * @param verified Verified target with its API.
 * @returns The same target with guarded reads, and a look at the limit that ended them.
 */
export function stopAfterRateLimit(verified: VerifiedRead): LimitedSource {
  let limit: KnownLimit = null;

  /** Read the remembered limit. */
  function knownLimit() {
    return limit;
  }

  /** Remember a rate limit and pass every failure on. */
  function remember(failure: RepositoryFailure) {
    if (failure.reason === "RateLimited") {
      limit = failure;
    }

    return Effect.fail(failure);
  }

  /** Send a request only while no limit is known. */
  function guard<A>(request: Effect.Effect<A, ReadRefusal>): Effect.Effect<A, ReadRefusal> {
    /** Look at the limit when the request is due. */
    function send(): Effect.Effect<A, ReadRefusal> {
      if (limit) {
        return Effect.fail(limit);
      }

      return request.pipe(Effect.catchTag("RepositoryFailure", remember));
    }

    return Effect.suspend(send);
  }

  /** Read one resource. */
  function get(segments: readonly string[], query?: RepositoryQuery) {
    return guard(verified.api.get(segments, query));
  }

  /** Read one file, whose storage can limit the requests too. */
  function download<A>(
    segments: readonly string[],
    read: (stream: ReadableStream<Uint8Array>) => Promise<A>,
  ) {
    return guard(verified.api.download(segments, read));
  }

  /** Read one body that the API sends itself. */
  function stream<A>(
    segments: readonly string[],
    read: (body: ReadableStream<Uint8Array>) => Promise<A>,
  ) {
    return guard(verified.api.stream(segments, read));
  }

  const source: VerifiedRead = {
    ...verified,
    api: {
      get,
      download,
      stream,
    },
  };

  return {
    source,
    knownLimit,
  };
}

/** Receive any item of a list together with the fields that show its progress. */
type Evidence = {
  /** Receive the source of the item. */
  readonly citation: Citation;

  /** Receive the progress of a check or a run. */
  readonly status?: Progress;

  /** Receive the conclusion of a check or a run. */
  readonly conclusion?: Check["conclusion"];

  /** Receive the newest attempt of a run. */
  readonly attempt?: number;

  /** Receive the state of a commit status. */
  readonly state?: CommitStatus["state"];

  /** Receive the pipeline that a trigger job started. */
  readonly downstream?: TriggerJob["downstream"];
};

/** Describe one kind of list. All lists are read alike and differ only in these values. */
type HostList<Subject, T> = {
  /** Read one page. */
  readonly read: ReadPage<Subject, T>;

  /** Limit the pages for each subject. */
  readonly pages: number;

  /** List the subjects, each of which has a list of its own. */
  readonly subjects: readonly Subject[];

  /** Optionally supply a count that the host reports outside the list. */
  readonly expected?: number;

  /**
   * Optionally name an item within its list. Two items with one name count as a repetition. Without
   * it the identifier in the citation is the name.
   */
  readonly nameOf?: (item: T) => string;
};

/** Name an item within its list by the identifier that its citation carries. */
function citedIdentifier({ citation }: Evidence) {
  return citation.id;
}

/** Receive the result of reading one part. */
export type Reading<T> = {
  /** Receive the items and their coverage. */
  readonly section: Section<T>;

  /** Receive the first failure of the host. */
  readonly failure:
    /** The host failed, and the coverage states what that means. */
    | RepositoryFailure
    /** The host answered every request. */
    | null;
};

/** Hold what the pages of one list supplied so far. */
type Collected<T> = {
  /** Hold each item once under its name within the list. */
  readonly items: Map<string, T>;

  /** Count the received items, including repeated ones. */
  received: number;

  /** Hold the newest count of the host. */
  total: Page<T>["total"];
};

/** Add one page. An item that moved to a later page meanwhile keeps its first form. */
function addPage<T>(collected: Collected<T>, page: Page<T>, nameOf: (item: T) => string) {
  for (const item of page.items) {
    const name = nameOf(item);

    if (!collected.items.has(name)) {
      collected.items.set(name, item);
    }
  }

  collected.received += page.items.length;

  collected.total = page.total ?? collected.total;
}

/** Judge a list after its last page. A repeated item suggests that another one was missed. */
function countedExtent({ items, received, total }: Collected<unknown>) {
  const hasRepeatedItem = received !== items.size;

  const hasOtherCount = total !== null && total !== items.size;

  const isMiscounted = hasRepeatedItem || hasOtherCount;

  return isMiscounted ? miscounted : whole;
}

/** Join an extent with the collected items. */
function sectionFrom<T>(extent: Extent, { items }: Collected<T>): Section<T> {
  return {
    ...extent,
    items: [...items.values()],
  };
}

/** Read the list of one subject page by page, up to its limit. */
const readList = Effect.fn(function* <Subject, T extends Evidence>(
  source: VerifiedRead,
  { read, pages, expected, nameOf = citedIdentifier }: HostList<Subject, T>,
  subject: Subject,
) {
  const collected: Collected<T> = {
    items: new Map(),
    received: 0,
    total: expected ?? null,
  };

  /** Build the result with everything that was collected. */
  function finish(extent: Extent, failure: Reading<T>["failure"] = null): Reading<T> {
    return {
      section: sectionFrom(extent, collected),
      failure,
    };
  }

  for (let page = 1; page <= pages; page += 1) {
    const answer = yield* recordFailure(read(source, subject, page));

    if (Result.isFailure(answer)) {
      const extent = failedExtent(answer.failure);

      return finish(page === 1 ? extent : truncate(extent), answer.failure);
    }

    addPage(collected, answer.success, nameOf);

    if (!answer.success.more) {
      return finish(countedExtent(collected));
    }
  }

  return finish(limited);
});

/**
 * Read the lists of every subject one after another and join them to one part.
 * @param source Target with its API.
 * @param list Read of one page, its limit of pages and the subjects.
 * @returns The items with their coverage, and the first failure of the host.
 */
export const readLists = Effect.fn(function* <Subject, T extends Evidence>(
  source: VerifiedRead,
  list: HostList<Subject, T>,
) {
  const sections: Section<T>[] = [];

  let failure: Reading<T>["failure"] = null;

  for (const subject of list.subjects) {
    const reading: Reading<T> = yield* readList(source, list, subject);

    sections.push(reading.section);

    failure ??= reading.failure;
  }

  const joined: Reading<T> = {
    section: joinSections(sections),
    failure,
  };

  return joined;
});

/** Hold the change that an inspection concerns. */
export type OpenedChange = {
  /** Supply the number of the change. */
  readonly number: number;

  /** Hold its state before the lists are read. */
  readonly state: ChangeState;
};

/** Hold what an inspection concerns. */
type InspectedSubject = {
  /** Fix the commits and repositories. */
  readonly candidate: Candidate;

  /** Receive the change behind the candidate. */
  readonly change:
    /** The request names this change. */
    | OpenedChange
    /** The request names a revision alone. */
    | null;
};

/** Name a requested revision without the fields that only a change has. */
function revisionCandidate({ binding }: VerifiedRead, revision: string): Candidate {
  return {
    targetRepositoryId: binding.repositoryId,
    sourceRepositoryId: null,
    head: revision,
    targetBranch: null,
    targetTip: null,
    comparisonBase: null,
    mergeSha: null,
  };
}

/** Name the commits and repositories of a change. */
function changeCandidate(
  { targetRepositoryId, sourceRepositoryId, head, targetBranch, targetTip, mergeSha }: ChangeState,
  comparisonBase: Candidate["comparisonBase"],
): Candidate {
  return {
    targetRepositoryId,
    sourceRepositoryId,
    head,
    targetBranch,
    targetTip,
    comparisonBase,
    mergeSha,
  };
}

/** Read the common ancestor that the files are compared with. It stays unknown after a failure. */
function readComparisonBase(
  source: VerifiedRead,
  reader: ChangeReader,
  { listedTarget, head }: ChangeState,
): Effect.Effect<Candidate["comparisonBase"], ReadRefusal> {
  return orUnknown(reader.comparisonBase(source, listedTarget, head));
}

/** Read a change before its lists. Without its state no part could be attributed to a commit. */
const openChange = Effect.fn(function* (
  source: VerifiedRead,
  reader: ChangeReader,
  number: number,
) {
  const state = yield* readSameChange(source, reader, number);

  const comparisonBase = yield* readComparisonBase(source, reader, state);

  const subject: InspectedSubject = {
    candidate: changeCandidate(state, comparisonBase),
    change: {
      number,
      state,
    },
  };

  return subject;
});

/** Settle what the inspection concerns. A revision needs no request. */
function openSubject(
  source: VerifiedRead,
  reader: ChangeReader,
  revision: InspectionRequest["revision"],
): Effect.Effect<InspectedSubject, ReadRefusal> {
  if (revision !== undefined) {
    return Effect.succeed({
      candidate: revisionCandidate(source, revision),
      change: null,
    });
  }

  const { binding, object } = source.binding;

  // The request names a change here, so a binding without one cannot come from its lookup.
  if (!object) {
    return Effect.fail(
      new RepositoryFailure({
        instance: binding.adapter,
        reason: "InvalidReport",
      }),
    );
  }

  return openChange(source, reader, object.number);
}

/** Mark each review whose commit is not the head. */
function markStale(reviews: readonly Omit<Review, "stale">[], head: string): readonly Review[] {
  /** Compare the reviewed commit. An unknown one is stale too. */
  function mark(review: Omit<Review, "stale">): Review {
    return {
      ...review,
      stale: review.citation.revision !== head,
    };
  }

  return reviews.map(mark);
}

/** Hold the comments of one discussion, of which there is at least one. */
type CommentGroup = [ThreadPart, ...ThreadPart[]];

/** Rank the comment that starts a discussion before its replies. */
function rankOf({ replyTo }: ThreadPart) {
  return replyTo === null ? 0 : 1;
}

/** Order the first comments before all replies, and each kind from oldest to newest. */
function compareComments(left: ThreadPart, right: ThreadPart) {
  return rankOf(left) - rankOf(right) || left.createdAt - right.createdAt;
}

/** Group the comments by the first comment of their discussion, even if that one is missing. */
function groupComments(parts: readonly ThreadPart[]): readonly CommentGroup[] {
  const groups = new Map<string, CommentGroup>();

  for (const part of parts.toSorted(compareComments)) {
    const first = part.replyTo ?? part.citation.id;

    const group = groups.get(first);

    if (group) {
      group.push(part);
    } else {
      groups.set(first, [part]);
    }
  }

  return [...groups.values()];
}

/** Drop the fields that only the join needs. */
function toComment({ citation, author, createdAt, updatedAt, body }: ThreadPart): Comment {
  return {
    citation,
    author,
    createdAt,
    updatedAt,
    body,
  };
}

/** Build one discussion, whose first comment supplies its citation and its place. */
function toThread([first, ...replies]: CommentGroup): Thread {
  return {
    citation: first.citation,
    position: first.position,

    // The lists of a change do not report this state.
    resolved: null,
    comments: [toComment(first), ...replies.map(toComment)],
  };
}

/** Join the comments on the files to discussions. */
function joinThreads(parts: readonly ThreadPart[]): readonly Thread[] {
  return groupComments(parts).map(toThread);
}

/** Hold what people wrote about a change. */
type Discussions = {
  /** Hold the reviews. */
  readonly reviews: Section<Review>;

  /** Hold the discussions of the files. */
  readonly threads: Section<Thread>;

  /** Hold the general conversation. */
  readonly comments: Section<Comment>;
};

/** Describe the lists of the candidate that can move and are therefore read twice. */
function describeWork(reader: ChangeReader, { head, mergeSha }: Candidate) {
  const commits = mergeSha === null ? [head] : [head, mergeSha];

  return {
    checks: {
      read: reader.checks,
      pages: pageLimits.checks,
      subjects: commits,
    },
    statuses: {
      read: reader.statuses,
      pages: pageLimits.statuses,
      subjects: commits,
    },
    runs: {
      read: reader.runs,
      pages: pageLimits.runs,
      subjects: commits,
    },
  };
}

/** Receive the description of the lists that are read twice. */
type WorkLists = ReturnType<typeof describeWork>;

/** Read the checks, the statuses and the runs one after another. */
const readWork = Effect.fn(function* (source: VerifiedRead, lists: WorkLists) {
  const checks = yield* readLists(source, lists.checks);

  const statuses = yield* readLists(source, lists.statuses);

  const runs = yield* readLists(source, lists.runs);

  return {
    checks,
    statuses,
    runs,
  };
});

/** Receive the first read of the checks, the statuses and the runs. */
type WorkReadings = Effect.Success<ReturnType<typeof readWork>>;

/** List the newest attempts of one run, the newest first. */
function newestAttempts({ citation, attempt: newest }: RunPart): readonly RunAttempt[] {
  const oldest = Math.max(1, newest - attemptsPerRun + 1);

  const attempts: RunAttempt[] = [];

  for (let attempt = newest; attempt >= oldest; attempt -= 1) {
    attempts.push({
      runId: citation.id,
      attempt,
    });
  }

  return attempts;
}

/** List the newest attempts of every run. */
function listAttempts(runs: readonly RunPart[]): readonly RunAttempt[] {
  return runs.flatMap(newestAttempts);
}

/** Detect a run with more attempts than are read. */
function hasOlderAttempts({ attempt }: RunPart) {
  return attempt > attemptsPerRun;
}

/** Select the attempts whose jobs are read, and state whether others are left out. */
function selectAttempts(runs: readonly RunPart[]) {
  const attempts = listAttempts(runs);

  /** Detect a limit for one run or for all of them. */
  function leavesAttemptsOut() {
    return attempts.length > attemptLimit || runs.some(hasOlderAttempts);
  }

  return {
    attempts: attempts.slice(0, attemptLimit),
    extent: leavesAttemptsOut() ? limited : whole,
  };
}

/** Read the jobs of the selected attempts. An unread run or attempt could have more of them. */
const readJobs = Effect.fn(function* (
  source: VerifiedRead,
  reader: ChangeReader,
  runs: Section<RunPart>,
) {
  const { attempts, extent } = selectAttempts(runs.items);

  const { section } = yield* readLists(source, {
    read: reader.jobs,
    pages: pageLimits.jobs,
    subjects: attempts,
  });

  return joinSections<Job>([replaceItems(runs, []), replaceItems(extent, []), section]);
});

/** Look up each run by its suite. */
function indexRuns(runs: readonly RunPart[]): ReadonlyMap<CheckPart["suiteId"], RunPart> {
  const index = new Map<CheckPart["suiteId"], RunPart>();

  for (const run of runs) {
    // Without this check a check without a suite would join a run without one.
    if (run.suiteId !== null) {
      index.set(run.suiteId, run);
    }
  }

  return index;
}

/** Look up the attempt of each job by the identifier that it shares with its check. */
function indexAttempts(jobs: readonly Job[]): ReadonlyMap<string, number> {
  const index = new Map<string, number>();

  for (const { citation, attempt } of jobs) {
    index.set(citation.id, attempt);
  }

  return index;
}

/** Take the workflow and the event of a run for one of its checks. */
function runFields({ citation, workflowPath, event, testsListedCommit }: RunPart) {
  return {
    runId: citation.id,
    workflowPath,
    event,
    testedListedCommit: testsListedCommit,
  };
}

/** Name the attempt of a check only if its job was read. */
function attemptFields(attempt: Check["attempt"]): Pick<Check, "attempt"> {
  if (attempt === undefined) {
    return {};
  }

  return {
    attempt,
  };
}

/** Join each check with its run and its job. A check of another app stays without both. */
function joinChecks(
  checks: readonly CheckPart[],
  runs: readonly RunPart[],
  jobs: readonly Job[],
): readonly Check[] {
  const runsBySuite = indexRuns(runs);

  const attemptsByJob = indexAttempts(jobs);

  /** Join one check. */
  function joinCheck({ suiteId, ...check }: CheckPart): Check {
    const run = runsBySuite.get(suiteId);

    if (!run) {
      return check;
    }

    return {
      ...check,
      ...runFields(run),
      ...attemptFields(attemptsByJob.get(check.citation.id)),
    };
  }

  return checks.map(joinCheck);
}

/** Take the fields that show where a run comes from, as far as the host names them. */
function sourceFields({
  createdAt,
  headBranch,
  headRepositoryId,
}: RunPart): Pick<Run, "createdAt" | "headBranch" | "headRepositoryId"> {
  return {
    ...(createdAt === undefined
      ? {}
      : {
          createdAt,
        }),
    ...(headBranch === undefined
      ? {}
      : {
          headBranch,
        }),
    ...(headRepositoryId === undefined
      ? {}
      : {
          headRepositoryId,
        }),
  };
}

/** Drop the fields that only the join needs. */
function toRun(run: RunPart): Run {
  const { citation, workflowPath, event, sha, attempt, status, conclusion } = run;

  return {
    citation,
    workflowPath,
    event,
    sha,
    attempt,
    status,
    conclusion,
    ...sourceFields(run),
  };
}

/** Translate every run for the record. */
function toRuns(runs: readonly RunPart[]): readonly Run[] {
  return runs.map(toRun);
}

/** Hold the parts that every candidate has. */
type WorkParts = Pick<ChangeInspection, "checks" | "statuses" | "runs" | "jobs">;

/** Join the first read of the checks and the runs with the jobs. */
function joinWork({ checks, statuses, runs }: WorkReadings, jobs: Section<Job>): WorkParts {
  const joined = joinChecks(checks.section.items, runs.section.items, jobs.items);

  return {
    checks: replaceItems(checks.section, joined),
    statuses: statuses.section,
    runs: replaceItems(runs.section, toRuns(runs.section.items)),
    jobs,
  };
}

/** Name what moved between two looks. */
type Movement =
  /** The change has another head, so no part belongs to it. */
  | "head"
  /** The change has another target branch, whatever its tip is. */
  | "branch"
  /**
   * The change has another target branch, its target branch has another tip, or the host compares
   * the files with another target commit.
   */
  | "target"
  /** The host prepared another merge or withdrew it. */
  | "merge"
  /** Someone wrote, edited or decided something. */
  | "discussion"
  /** A check or a run is new or has another state, or one of their lists has another coverage. */
  | "work"
  /** A status is new, or the list of the statuses has another coverage. */
  | "statuses";

/** Receive the result of a later look, which is compared with the first one. */
type SecondLook = {
  /** List what moved. */
  readonly moved: ReadonlySet<Movement>;

  /**
   * Receive the failure that left the repositories of the candidate unconfirmed. Nothing that the
   * look should confirm is known to belong to them, so it empties every such part.
   */
  readonly identityFailure: Reading<unknown>["failure"];

  /** Receive the failure of a list that was read again. The items that it should confirm stay. */
  readonly listFailure: Reading<unknown>["failure"];
};

/** Describe a look that found nothing. */
const unmoved: SecondLook = {
  moved: new Set(),
  identityFailure: null,
  listFailure: null,
};

/** Detect another target branch, even one with the same tip. */
function hasOtherBranch(first: ChangeState, second: ChangeState) {
  return second.targetBranch !== first.targetBranch;
}

/**
 * Detect another target branch, another tip of the same one, or another target commit that the host
 * compares the files with.
 */
function hasOtherTarget(first: ChangeState, second: ChangeState) {
  return (
    hasOtherBranch(first, second) ||
    second.targetTip !== first.targetTip ||
    second.listedTarget !== first.listedTarget
  );
}

/** Compare both states of a change. */
function compareStates(first: ChangeState, second: ChangeState): ReadonlySet<Movement> {
  const moved = new Set<Movement>();

  if (second.head !== first.head) {
    moved.add("head");
  }

  if (hasOtherBranch(first, second)) {
    moved.add("branch");
  }

  if (hasOtherTarget(first, second)) {
    moved.add("target");
  }

  if (second.mergeSha !== first.mergeSha) {
    moved.add("merge");
  }

  if (second.updatedAt !== first.updatedAt) {
    moved.add("discussion");
  }

  return moved;
}

/** Write the identity and the progress of one item as comparable text. */
function signatureOf({ citation, status, conclusion, attempt, state, downstream }: Evidence) {
  return JSON.stringify([citation.id, status, conclusion, attempt, state, downstream]);
}

/** List the signatures of a part in an order that does not depend on the host. */
function signaturesOf({ items }: Section<Evidence>) {
  return items.map(signatureOf).toSorted();
}

/** Select what two reads of a part must have in common. Equal items can have another coverage. */
function comparableOf(section: Section<Evidence>) {
  const { coverage, reason } = section;

  return [coverage, reason, signaturesOf(section)];
}

/**
 * Read lists again and compare them. A list that failed before has nothing to compare, so it is not
 * read. Another coverage or reason counts as a difference, but the order of the items never does.
 * @param source Target with its API.
 * @param list Same description as for the first read.
 * @param first Result of the first read.
 * @returns Whether an item is new, gone or in another state or the coverage differs, and the
 * failure of the second read. A read that failed never counts as a difference.
 */
export const compareLists = Effect.fn(function* <Subject, T extends Evidence>(
  source: VerifiedRead,
  list: HostList<Subject, T>,
  first: Reading<T>,
) {
  if (first.failure) {
    return {
      moved: false,
      failure: null,
    };
  }

  const { section, failure } = yield* readLists(source, list);

  const isEqual = isDeepStrictEqual(comparableOf(section), comparableOf(first.section));

  return {
    moved: failure === null && !isEqual,
    failure,
  };
});

/** Describe a look that could not confirm the repositories of the candidate. */
function unconfirmedLook(identityFailure: RepositoryFailure): SecondLook {
  return {
    ...unmoved,
    identityFailure,
  };
}

/** Read the change again and compare it with its first state. */
const compareChange = Effect.fn(function* (
  source: VerifiedRead,
  reader: ChangeReader,
  { number, state }: OpenedChange,
) {
  const second = yield* recordFailure(readSameChange(source, reader, number));

  if (Result.isFailure(second)) {
    return unconfirmedLook(second.failure);
  }

  const look: SecondLook = {
    ...unmoved,
    moved: compareStates(state, second.success),
  };

  return look;
});

/** Confirm the repository of a revision. The commit itself cannot move. */
const confirmRepository = Effect.fn(function* (source: VerifiedRead, reader: ChangeReader) {
  const answer = yield* recordFailure(readSameRepository(source, reader));

  return Result.isFailure(answer) ? unconfirmedLook(answer.failure) : unmoved;
});

/** Read the checks, the statuses and the runs again. */
const compareWork = Effect.fn(function* (
  source: VerifiedRead,
  lists: WorkLists,
  first: WorkReadings,
) {
  const checks = yield* compareLists(source, lists.checks, first.checks);

  const statuses = yield* compareLists(source, lists.statuses, first.statuses);

  const runs = yield* compareLists(source, lists.runs, first.runs);

  const moved = new Set<Movement>();

  // The checks take their workflow from the runs, so either one spoils both.
  const hasOtherWork = checks.moved || runs.moved;

  if (hasOtherWork) {
    moved.add("work");
  }

  if (statuses.moved) {
    moved.add("statuses");
  }

  const look: SecondLook = {
    ...unmoved,
    moved,
    listFailure: checks.failure ?? statuses.failure ?? runs.failure,
  };

  return look;
});

/** Hold everything that the second look compares. */
type FirstLook = {
  /** Hold the change, or null for a revision. */
  readonly change: InspectedSubject["change"];

  /** Describe the lists to read again. */
  readonly lists: WorkLists;

  /** Hold the first read of these lists. */
  readonly work: WorkReadings;
};

/**
 * Look once more at everything that was read so far and can move. It starts with the read that names
 * the repositories, which is that of the change or, for a revision, that of the target itself. No
 * list is read a third time. The change is, because its files and its discussions are each confirmed
 * by a read of their own.
 */
const lookAgain = Effect.fn(function* (
  source: VerifiedRead,
  reader: ChangeReader,
  { change, lists, work }: FirstLook,
) {
  const identityLook: SecondLook = change
    ? yield* compareChange(source, reader, change)
    : yield* confirmRepository(source, reader);

  // No other comparison could save a part after either result.
  const isSettled = identityLook.identityFailure !== null || identityLook.moved.has("head");

  if (isSettled) {
    return identityLook;
  }

  const workLook = yield* compareWork(source, lists, work);

  const look: SecondLook = {
    ...workLook,
    moved: new Set([...identityLook.moved, ...workLook.moved]),
  };

  return look;
});

/**
 * Drop the commits that no longer belong to the head. Another target branch drops the first name
 * too, also together with another head. Another tip of the same branch keeps the name.
 */
function settleCandidate(candidate: Candidate, { moved }: SecondLook): Candidate {
  const hasOtherBase = moved.has("head") || moved.has("target");

  if (hasOtherBase) {
    return {
      ...candidate,
      targetBranch: moved.has("branch") ? null : candidate.targetBranch,
      targetTip: null,
      comparisonBase: null,
      mergeSha: null,
    };
  }

  if (moved.has("merge")) {
    return {
      ...candidate,
      mergeSha: null,
    };
  }

  return candidate;
}

/**
 * Keep the items of a complete part, but permit no conclusion from a missing one.
 * @param section Part to doubt. An incomplete one keeps the reason that it has.
 * @param extent Extent whose reason explains the doubt.
 * @returns The part, which is never complete.
 */
export function doubt<T>(section: Section<T>, extent: Extent): Section<T> {
  if (isIncomplete(section)) {
    return section;
  }

  return replaceItems(truncate(extent), section.items);
}

/**
 * Detect a move that can give the change other files. Another prepared merge alone gives it none,
 * because the host prepares the merge later on its own.
 */
function canHaveOtherFiles({ moved }: SecondLook) {
  return moved.has("head") || moved.has("target") || moved.has("discussion");
}

/**
 * Read the change again directly after its files, because their list names no commit. If the change
 * moved meanwhile, the list can belong to another head, even when the first head returns later. An
 * incomplete list permits no conclusion anyway, so it causes no request. A failed read keeps the
 * files, because the second look confirms the repositories for them too.
 */
const confirmFiles = Effect.fn(function* (
  source: VerifiedRead,
  reader: ChangeReader,
  change: OpenedChange,
  files: Section<ChangedFile>,
) {
  if (isIncomplete(files)) {
    return files;
  }

  const look: SecondLook = yield* compareChange(source, reader, change);

  if (look.identityFailure) {
    return doubt(files, failedExtent(look.identityFailure));
  }

  return canHaveOtherFiles(look) ? doubt(files, discarded) : files;
});

/**
 * Replace known forms of credentials in the text of every item. The citation keeps the digest of
 * the original entry, so a later edit stays visible. If the text hides a credential, that digest is
 * comparable only under the same key.
 */
function redactBodies<T extends Written>(section: Section<T>): Section<T> {
  /** Replace the text of one item. */
  function redactBody(item: T): T {
    return {
      ...item,
      body: redactCredentials(item.body),
    };
  }

  return replaceItems(section, section.items.map(redactBody));
}

/** Read the files of a change and confirm that they belong to its first state. */
const readChangedFiles = Effect.fn(function* (
  source: VerifiedRead,
  reader: ChangeReader,
  change: OpenedChange,
) {
  const { section } = yield* readLists(source, {
    read: reader.files,
    pages: pageLimits.files,
    subjects: [change.number],
    expected: change.state.changedFiles,
  });

  return yield* confirmFiles(source, reader, change, section);
});

/**
 * End every list of the discussions this many milliseconds after the start of the collection. The
 * rest of the time belongs to the read that confirms them and to the logs.
 */
const discussionTimeLimit = 40_000;

/** Read lists until a common time. A part that is not whole by then is unanswered. */
const readListsUntil = Effect.fn(function* <Subject, T extends Evidence>(
  source: VerifiedRead,
  list: HostList<Subject, T>,
  end: number,
) {
  const expired: Section<T> = replaceItems(unanswered, []);

  const now = yield* Clock.currentTimeMillis;

  const remaining = end - now;

  // Without this check a list without any time left would still send its first request.
  if (remaining <= 0) {
    return expired;
  }

  const answer = yield* readLists(source, list).pipe(Effect.timeoutOption(remaining));

  return Option.isSome(answer) ? answer.value.section : expired;
});

/** Hold the discussions as the host lists them, with their original texts. */
type DiscussionLists = {
  /** Hold the reviews. */
  readonly reviews: Section<Omit<Review, "stale">>;

  /** Hold the comments on the files, which are not joined yet. */
  readonly threadParts: Section<ThreadPart>;

  /** Hold the general conversation. */
  readonly comments: Section<Comment>;
};

/**
 * Prepare the texts of the discussions for the record. Credentials are replaced before a text is
 * cut, because a form that lost its end is not recognized. All three parts share one total.
 */
function prepareTexts({ reviews, threadParts, comments }: DiscussionLists): DiscussionLists {
  const limitedReviews = limitTexts(redactBodies(reviews), totalTextLimit);

  const limitedParts = limitTexts(redactBodies(threadParts), limitedReviews.left);

  const limitedComments = limitTexts(redactBodies(comments), limitedParts.left);

  return {
    reviews: limitedReviews.section,
    threadParts: limitedParts.section,
    comments: limitedComments.section,
  };
}

/** Mark the stale reviews and join the comments on the files to discussions. */
function joinDiscussions(
  { reviews, threadParts, comments }: DiscussionLists,
  head: string,
): Discussions {
  return {
    reviews: replaceItems(reviews, markStale(reviews.items, head)),
    threads: replaceItems(threadParts, joinThreads(threadParts.items)),
    comments,
  };
}

/**
 * Read the reviews, the discussions and the conversation of a change one after another until a
 * common time. No text leaves this step before its credentials are replaced and its size is
 * limited.
 */
const readDiscussions = Effect.fn(function* (
  source: VerifiedRead,
  reader: ChangeReader,
  { number, state }: OpenedChange,
  end: number,
) {
  const subjects = [number];

  const reviews = yield* readListsUntil(
    source,
    {
      read: reader.reviews,
      pages: pageLimits.reviews,
      subjects,
    },
    end,
  );

  const threadParts = yield* readListsUntil(
    source,
    {
      read: reader.threadParts,
      pages: pageLimits.threadParts,
      subjects,
    },
    end,
  );

  const comments = yield* readListsUntil(
    source,
    {
      read: reader.comments,
      pages: pageLimits.comments,
      subjects,
    },
    end,
  );

  const lists = prepareTexts({
    reviews,
    threadParts,
    comments,
  });

  return joinDiscussions(lists, state.head);
});

/** Hold everything that is read before the second look. */
type FirstParts = {
  /** Hold the changed files. */
  readonly files:
    /** The candidate comes from a change. */
    | Section<ChangedFile>
    /** The candidate is a revision. */
    | null;

  /** Describe the lists that the second look reads again. */
  readonly lists: WorkLists;

  /** Hold the checks, the statuses and the runs. */
  readonly work: WorkReadings;

  /** Hold the jobs of the runs. */
  readonly jobs: Section<Job>;

  /** Hold the workflow files at the commits of the candidate. */
  readonly workflows:
    /** The candidate comes from a change. */
    | Section<WorkflowFile>
    /** The candidate is a revision. */
    | null;

  /** Hold what ties a run to the change. */
  readonly origin:
    /** Every read of the origin succeeded. */
    | ChangeOrigin
    /** No run needs the origin, it is unknown, or the candidate is a revision. */
    | null;
};

/**
 * Read everything that the second look can compare one after another. The files come first, so that
 * their own confirmation follows them directly.
 */
const readFirstParts = Effect.fn(function* (
  source: VerifiedRead,
  reader: ChangeReader,
  { candidate, change }: InspectedSubject,
) {
  const files = change ? yield* readChangedFiles(source, reader, change) : null;

  const lists = describeWork(reader, candidate);

  const work = yield* readWork(source, lists);

  const runs = work.runs.section;

  const jobs = yield* readJobs(source, reader, runs);

  const workflows = change ? yield* readWorkflowFiles(source, reader, candidate, runs) : null;

  const origin = change ? yield* readOrigin(source, reader, change, runs.items) : null;

  const parts: FirstParts = {
    files,
    lists,
    work,
    jobs,
    workflows,
    origin,
  };

  return parts;
});

/** Hold both later looks after the moves of each one were given to the other. */
type FinalLooks = {
  /** Settle everything that was read before the second look. */
  readonly work: SecondLook;

  /** Settle the discussions, which were read after it. */
  readonly discussions: SecondLook;
};

/**
 * Join the moves of the second look and of the read after the discussions. Every move spoils its
 * parts, whichever look saw it. A failure counts only for the parts that its look should confirm.
 */
function joinLooks(second: SecondLook, last: SecondLook): FinalLooks {
  const moved = new Set([...second.moved, ...last.moved]);

  return {
    work: {
      ...second,
      moved,
    },
    discussions: {
      ...last,
      moved,
    },
  };
}

/**
 * Empty or doubt one part after the later looks. Another head and unconfirmed repositories empty
 * every part, because its items can belong to something else.
 */
function settlePart<T>(
  section: Section<T>,
  { moved, identityFailure, listFailure }: SecondLook,
  cause: Movement,
): Section<T> {
  if (moved.has("head")) {
    return discarded;
  }

  if (identityFailure) {
    return replaceItems(failedExtent(identityFailure), []);
  }

  if (moved.has(cause)) {
    // The items of a discussion stay useful, although others can be missing or edited.
    return cause === "discussion" ? doubt(section, discarded) : discarded;
  }

  return listFailure ? doubt(section, failedExtent(listFailure)) : section;
}

/** Settle the changed files. A revision has none. */
function settleFiles(
  files: FirstParts["files"],
  look: SecondLook,
): Pick<ChangeInspection, "files"> {
  if (!files) {
    return {};
  }

  return {
    files: settlePart(files, look, "target"),
  };
}

/** Settle the workflow files. They name the merge too, so another merge empties them. */
function settleWorkflows(
  workflows: FirstParts["workflows"],
  look: SecondLook,
): Pick<ChangeInspection, "workflows"> {
  if (!workflows) {
    return {};
  }

  return {
    workflows: look.moved.has("merge") ? discarded : settlePart(workflows, look, "target"),
  };
}

/**
 * Keep the origin only if the second look succeeded and neither later look found another head or
 * target.
 */
function settleOrigin(
  origin: FirstParts["origin"],
  { moved, identityFailure, listFailure }: SecondLook,
): Pick<ChangeInspection, "origin"> {
  const isUnconfirmed = identityFailure !== null || listFailure !== null;

  const isOutdated = moved.has("head") || moved.has("target");

  const isUnknown = origin === null || isUnconfirmed || isOutdated;

  if (isUnknown) {
    return {};
  }

  return {
    origin,
  };
}

/** Settle what people wrote about the change. */
function settleDiscussions(
  { reviews, threads, comments }: Discussions,
  look: SecondLook,
): Discussions {
  return {
    reviews: settlePart(reviews, look, "discussion"),
    threads: settlePart(threads, look, "discussion"),
    comments: settlePart(comments, look, "discussion"),
  };
}

/** Settle the parts that every candidate has. */
function settleWorkParts({ checks, statuses, runs, jobs }: WorkParts, look: SecondLook): WorkParts {
  return {
    checks: settlePart(checks, look, "work"),
    statuses: settlePart(statuses, look, "statuses"),
    runs: settlePart(runs, look, "work"),
    jobs: settlePart(jobs, look, "work"),
  };
}

/** Limit the logs of one inspection, so that many failed jobs cannot hold it open. */
export const logLimit = 5;

/**
 * Start no log later than this many milliseconds after the start of the collection. A log takes two
 * requests at GitHub and one at GitLab, each of at most 30 seconds. The last one therefore ends
 * before the deadline of the whole work, which would discard the lists that are already read.
 */
export const logStartLimit = 50_000;

/** Read logs from one source until a common time. */
type LogSource = {
  /** Supply the verified target. */
  readonly source: VerifiedRead;

  /** Supply the translation of the provider. */
  readonly reader: ChangeReader;

  /** Supply the latest start of a log in milliseconds since the Unix epoch. */
  readonly latestStart: number;
};

/**
 * Detect a job whose log can explain a failure.
 * @param job Job of a workflow run or of a pipeline.
 * @returns Whether the job failed or used up its time.
 */
export function hasFailed({ conclusion }: Pick<Job, "conclusion">) {
  return conclusion === "failure" || conclusion === "timedOut";
}

/** Order the latest attempt first. Jobs of the same attempt keep the order of the host. */
function compareAttempts(left: Job, right: Job) {
  return right.attempt - left.attempt;
}

/** Select the newest failed jobs, up to the limit of logs. */
function selectFailedJobs(jobs: readonly Job[]) {
  return jobs.filter(hasFailed).toSorted(compareAttempts).slice(0, logLimit);
}

/** Describe a log that could not be read, without any text. */
function unreadExcerpt(extent: Extent): Excerpt {
  return {
    ...extent,
    text: "",
  };
}

/**
 * Read one log if enough time is left. A failure of the host becomes an empty excerpt.
 * @param read Read of the log, which sends nothing before it runs.
 * @param latestStart Latest start of a log in milliseconds since the Unix epoch.
 * @returns The excerpt, whose coverage states why its text is empty or cut.
 */
const readLog = Effect.fn(function* (
  read: Effect.Effect<Excerpt, ReadRefusal>,
  latestStart: number,
) {
  const now = yield* Clock.currentTimeMillis;

  if (now > latestStart) {
    return unreadExcerpt(unanswered);
  }

  const answer = yield* recordFailure(read);

  return Result.isSuccess(answer) ? answer.success : unreadExcerpt(failedExtent(answer.failure));
});

/** Receive a job of a workflow run or of a pipeline, as far as its log concerns it. */
type LoggedJob = Pick<
  Job,
  /** Receive the source of the job, which identifies its log. */
  | "citation"
  /** Receive the quoted part of its log. It is absent for a job whose log was not selected. */
  | "excerpt"
>;

/**
 * Read the logs of selected jobs one after another.
 * @param jobs Selected jobs in the order of the reads.
 * @param read Read of one log by the citation of its job. It sends nothing before it runs.
 * @param latestStart Latest start of a log in milliseconds since the Unix epoch.
 * @returns One excerpt for every selected job by the identifier of the job. The coverage of an
 * excerpt states why its text is empty or cut.
 */
export const readExcerpts = Effect.fn(function* (
  jobs: readonly LoggedJob[],
  read: (citation: Citation) => Effect.Effect<Excerpt, ReadRefusal>,
  latestStart: number,
) {
  const excerpts = new Map<string, Excerpt>();

  for (const { citation } of jobs) {
    const excerpt = yield* readLog(read(citation), latestStart);

    excerpts.set(citation.id, excerpt);
  }

  return excerpts;
});

/** Add the excerpts to a list of jobs. */
function withExcerpts<T extends LoggedJob>(
  jobs: readonly T[],
  excerpts: ReadonlyMap<string, Excerpt>,
): readonly T[] {
  /** Add the excerpt of one job, if its log was selected. */
  function attach(job: T): T {
    const excerpt = excerpts.get(job.citation.id);

    if (!excerpt) {
      return job;
    }

    return {
      ...job,
      excerpt,
    };
  }

  return jobs.map(attach);
}

/**
 * Add the excerpts to their jobs.
 * @param jobs Part with the jobs, whose coverage stays.
 * @param excerpts Excerpts by the identifier of the job.
 * @returns The same part, in which every job without an excerpt stays as it is.
 */
export function attachExcerpts<T extends LoggedJob>(
  jobs: Section<T>,
  excerpts: ReadonlyMap<string, Excerpt>,
): Section<T> {
  return replaceItems(jobs, withExcerpts(jobs.items, excerpts));
}

/** Quote the logs of the newest failed jobs one after another. The coverage of the jobs stays. */
const quoteFailures = Effect.fn(function* (
  { source, reader, latestStart }: LogSource,
  jobs: Section<Job>,
) {
  /** Read the log of one job. */
  function readJobLog({ id }: Citation) {
    return reader.excerpt(source, id);
  }

  const failed = selectFailedJobs(jobs.items);

  const excerpts = yield* readExcerpts(failed, readJobLog, latestStart);

  return attachExcerpts(jobs, excerpts);
});

/** Receive the evidence together with what the host asked for during the collection. */
export type Collection = {
  /** Receive the record of the evidence. */
  readonly inspection: ChangeInspection;

  /** Receive the wait in seconds that a rate limit asked for. */
  readonly retryAfterSeconds:
    /** The host limited a request and named this wait. */
    | number
    /** The host limited no request, or it named no wait. */
    | null;
};

/**
 * Collect the evidence about a verified target. It reads every part one after another: the files,
 * the checks, statuses, runs and jobs, the workflow files, and what ties a run to the change. It
 * then looks at the moving parts once more, so that nothing which decides a gate waits for the
 * discussions. These follow until 40 seconds after the start, and the logs of failed jobs come
 * last, so that no log uses a call that a list needs. The change is read again after a complete list
 * of files and after the discussions. Each of these reads and the second look must name the verified
 * repositories, and any other one fails the collection. It sends nothing more after a rate limit.
 * Known forms of credentials are replaced in the logs and in the text of every review and comment,
 * but an unknown form can remain. A text of a review or comment has at most 16 KiB, and all of them
 * together have at most 256 KiB.
 * @param verified Verified target with its API.
 * @param reader Translation of the provider that serves the target.
 * @param revision Commit to inspect, or nothing for the change that the target names.
 * @returns The record and the wait that a rate limit asked for.
 */
export const collectEvidence = Effect.fn(function* (
  verified: VerifiedRead,
  reader: ChangeReader,
  revision: InspectionRequest["revision"],
) {
  const started = yield* Clock.currentTimeMillis;

  const { source, knownLimit } = stopAfterRateLimit(verified);

  const subject = yield* openSubject(source, reader, revision);

  const { candidate, change } = subject;

  const parts = yield* readFirstParts(source, reader, subject);

  // Nothing after this time is known to be compared, so it is taken before the look and not after.
  const comparedAt = yield* Clock.currentTimeMillis;

  const secondLook = yield* lookAgain(source, reader, {
    change,
    lists: parts.lists,
    work: parts.work,
  });

  const discussions = change
    ? yield* readDiscussions(source, reader, change, started + discussionTimeLimit)
    : null;

  // A revision has no discussions to confirm, and its second look read the repository already.
  const lastLook = change ? yield* compareChange(source, reader, change) : unmoved;

  const looks = joinLooks(secondLook, lastLook);

  const workParts = settleWorkParts(joinWork(parts.work, parts.jobs), looks.work);

  // A discarded part lists no job, so the log of an outdated job is never asked for.
  const quotedJobs = yield* quoteFailures(
    {
      source,
      reader,
      latestStart: started + logStartLimit,
    },
    workParts.jobs,
  );

  const inspection: ChangeInspection = {
    version: 1,
    observedAt: yield* Clock.currentTimeMillis,
    candidate: settleCandidate(candidate, looks.work),
    ...settleFiles(parts.files, looks.work),
    ...(discussions ? settleDiscussions(discussions, looks.discussions) : {}),
    ...workParts,
    jobs: quotedJobs,
    ...settleWorkflows(parts.workflows, looks.work),
    ...settleOrigin(parts.origin, looks.work),
    comparedAt,
  };

  const collection: Collection = {
    inspection,
    retryAfterSeconds: knownLimit()?.retryAfterSeconds ?? null,
  };

  return collection;
});

/** Take the record without the wait. */
function inspectionOf({ inspection }: Collection) {
  return inspection;
}

/**
 * Collect the evidence about one change or revision. It reads the change and its files, and the
 * checks, statuses, runs and jobs of the candidate. For a change it adds the workflow files at the
 * commits of the candidate and what ties a run to the change. The files are complete only if a read
 * directly after them finds the same change. It then reads the moving parts again, and after them
 * the reviews, discussions and comments, which one more read of the change confirms. It discards
 * what no longer belongs together or could not be confirmed. Last it quotes the logs of at most
 * five failed or timed out jobs, redacted and starting with the latest attempt. Missing evidence is
 * recorded as the coverage of its part, an unknown origin as a missing field, and an unreadable log
 * as the coverage of its excerpt. A rejected request, a refused target, an unreadable change, a
 * withdrawn access or an unsafe connection fails the whole call. So does another repository behind
 * the target or the source of the change, with the reason `Changed`. It never sends a request that
 * changes something.
 * @param host Trusted configuration of the lookup.
 * @param reader Translation of the provider that serves the target.
 * @param request Caller, reference and optional revision. It names either a change or a revision.
 * @returns The verified identities and the evidence about them.
 */
export function inspectChange(
  host: RepositoryHost,
  reader: ChangeReader,
  request: InspectionRequest,
): Effect.Effect<RepositoryReading<ChangeInspection>, RepositoryRefusal> {
  /** Collect the evidence while the credential is available. */
  function read(verified: VerifiedRead) {
    return Effect.map(collectEvidence(verified, reader, request.revision), inspectionOf);
  }

  return Effect.gen(
    /** Check the request first, so that a malformed one reads no secret. */
    function* inspectTarget() {
      yield* Effect.fromResult(checkRequest(request));

      return yield* readWithLookup(host, request, {
        provider: reader.provider,
        downloadHosts: reader.logHosts,
        read,
      });
    },
  );
}
