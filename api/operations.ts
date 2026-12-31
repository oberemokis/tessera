import { Context, type Effect, Schema as S, type Stream } from "effect";
import { Binding } from "../core/binding.ts";
import { DecisionState, isStorable, Reply, Shown } from "../core/decision.ts";
import { Key, LaunchInput, Progress, Ticket } from "../core/guided.ts";
import { HostState } from "../core/host-operation.ts";
import { Delivery, InputReferences, InputType, ManifestEntry } from "../core/input.ts";
import { RepositoryAlias } from "../core/repository.ts";
import { Command, OperationId } from "../core/vocabulary.ts";
import type { ProgressFrame, RunKey, Snapshot } from "../events/progress.ts";
import { IssueReference, SavedIssue } from "../memory/repository-issue.ts";
import { CiAction, CiReason } from "../policies/ci-control.ts";

/** Derive the public start fields from the journal's start command. */
const start = Command.members[0].fields;

/** Use the same wire version on start and subsequent changes. */
const { schemaVersion } = start;

/** Keep the router and schema limits aligned with the approval target. */
export const maxIdentifierLength = 128;

/** Reject identifiers that exceed the router's maximum segment length. */
const limit = S.isMaxLength(maxIdentifierLength);

/** Validate the bounded ACTOR identifier on command requests. */
const actorId = start.actorId.check(limit);

/** Bound the REQUEST identifier used to recognize retries. */
const requestId = start.requestId.check(limit);

/** Bound the PROJECT identifier shared by reads and commands. */
const projectId = start.projectId.check(limit);

/** Bound the TASK identifier used for profile selection. */
const taskId = start.taskId.check(limit);

/** A stream spans all executions in exactly one project and run. */
export const RunTarget = S.Struct({
  /** Supply a project identifier of at most 128 characters for the run. */
  projectId,
  /** Supply a run identifier of at most 128 characters within that project. */
  runId: start.runId.check(limit),
});

/** Execution coordinates shared by reads, commands and approval decisions. */
export const Target = S.Struct({
  /** Identify the project and run that contain the execution. */
  ...RunTarget.fields,

  /** Identify the execution within that run using at most 128 characters. */
  executionId: start.executionId.check(limit),
});

/** Use the ticket's digest schema on all guarded changes. */
const { digest } = Ticket.fields;

/** Use the launch snapshot's vocabulary for public profile names. */
const snapshot = LaunchInput.fields.snapshot.fields;

/** Supply a snapshot profile name or omit the selection. */
const profile = S.optionalKey(snapshot.name);

/** A caller selects a task and profile. The host supplies the plan and all authority. */
export const Start = S.Struct({
  /** Supply the start command details, including its schema version. */
  ...start,
  /** Specify the project, run, and execution for this launch. */
  ...Target.fields,
  /** Identify the task to launch using at most 128 characters. */
  taskId,
  /** Identify the actor requesting the launch using at most 128 characters. */
  actorId,
  /** Supply a start request identifier of at most 128 characters. */
  requestId,
  /** Optionally select the profile for this task launch. */
  profile,
  /**
   * Optionally name the issue to work on as `<alias>#<number>`. The host captures it once, and a
   * repeated request returns the first receipt even if the issue was edited since.
   */
  issue: S.optionalKey(IssueReference),
  /**
   * Optionally list the imported files for the stages, each as `<ownerId>/<sha256>:required` or
   * `<ownerId>/<sha256>:optional`. Their order is the order of delivery.
   */
  inputs: S.optionalKey(InputReferences),
});

/** A control or decision targets a specific version of a specific plan. */
const change = {
  /** Name the project, run and execution to change. */
  ...Target.fields,
  /** Require the same wire version as the launch request. */
  schemaVersion,
  /** Identify the caller asking for the change. */
  actorId,
  /** Bind retries to the original request identifier. */
  requestId,
  /** Pin the plan the caller inspected. */
  digest,
  /** Reject a change based on a stale guided cursor. */
  expectedVersion: Ticket.fields.cursor,
};

/** The expected version is the guided cursor, bound to the exact approved input. */
export const Control = S.Struct({
  /** Supply execution identifiers, schema version, actor ID, request ID, plan digest, and expected cursor. */
  ...change,
  /** Choose whether to cancel, pause, or resume the execution. */
  action: S.Literals([
    /** Request cancellation of the specified execution. */
    "cancel",
    /** Request a temporary halt to the execution. */
    "pause",
    /** Request that the paused execution continue. */
    "resume",
  ]),
});

/** The part of a decision that tells whether it may name a captured record. */
type RecordChoice = {
  /** The answer to the pending plan. */
  readonly action:
    /** An approval relies on the captured record. */
    | "approve"
    /** A rejection relies on no record. */
    | "reject";

  /** The digest of the record that the approver read. */
  readonly sourceDigest?: string;
};

/** Let only an approval name a record, because a rejection accepts none. */
function namesRecordOnlyToApprove({ action, sourceDigest }: RecordChoice) {
  return action === "approve" || sourceDigest === undefined;
}

/**
 * Refuse a rejection that names a record, because only an approval relies on one. A form that is
 * built from `Decision.fields` has to apply this filter itself.
 */
export const recordOnlyWithApproval = S.makeFilter(namesRecordOnlyToApprove);

/**
 * Answer the pending approval for exactly this plan digest and cursor. A rejection that carries a
 * `sourceDigest` is invalid.
 */
export const Decision = S.Struct({
  /** Specify the execution, schema version, actor, request, plan digest, and expected cursor for approval. */
  ...change,
  /** Choose whether to approve or reject the pending plan. */
  action: S.Literals([
    /** Approve the plan matching the specified digest and cursor. */
    "approve",
    /** Reject the plan matching the specified digest and cursor. */
    "reject",
  ]),
  /**
   * Optionally name the captured record that the approver read, by the `sourceDigest` of the
   * source. A digest of another record is answered with the conflict `source`. Without this field,
   * the approval binds the record that is stored when it is given.
   */
  sourceDigest: S.optionalKey(digest),
}).check(recordOnlyWithApproval);

/** A receipt always identifies the original committed version, even after later commands. */
export const Receipt = S.Struct({
  /** Receive the original request identifier, limited to 128 characters. */
  requestId,
  /** Receive the ticket for the original committed version, even after later commands. */
  ticket: Ticket,
});

/** Extract the phase tag that identifies each progress variant. */
function progressPhaseTag(member: NonNullable<typeof Progress.members>[number]) {
  return member.fields._tag;
}

/** Derive public phase tags from the progress variants. */
function progressPhases() {
  return Progress.members.map(progressPhaseTag);
}

/**
 * Only release the phase, the published evidence reference and the selected inputs, never a runtime
 * session or path.
 */
export const Status = S.Struct({
  /** Receive the ticket associated with the reported execution status. */
  ticket: Ticket,

  /** Receive the execution's progress phase without runtime session details. */
  // Full progress variants can expose private session identifiers and checkout paths.
  phase: S.Union(progressPhases()),

  /** Receive a published evidence reference with owner ID and digest, or null. */
  evidence: S.NullOr(
    S.Struct({
      /** Receive the published evidence owner's actor ID, limited to 128 characters. */
      ownerId: actorId,
      /** Receive the content digest for the published evidence. */
      digest,
    }),
  ),

  /**
   * Receive which inputs the current attempt sends, leaves out or misses. The field is absent for a
   * run without inputs, before the first selection and after a failure or a cancellation.
   */
  inputs: S.optionalKey(Delivery),
});

/** Configuration inspection and start use the same trusted task resolver. */
export const Selection = S.Struct({
  /** Supply a project ID of at most 128 characters for configuration lookup. */
  projectId,
  /** Supply the task ID for configuration lookup, limited to 128 characters. */
  taskId,
  /** Optionally name the profile to use when resolving task settings. */
  profile,
});

/** Display resolved public settings without source paths or rejected values. */
export const Configuration = S.Struct({
  /** Receive the name of the resolved configuration profile. */
  profile: snapshot.name,

  /** Receive the orchestrator that the resolved profile specifies. */
  orchestrator: snapshot.profile.fields.orchestrator,

  /** Receive the evaluation checks from the resolved task settings. */
  checks: snapshot.values.fields["evaluation.checks"],

  /** Receive the resolved setting for output response length. */
  responseLength: snapshot.values.fields["output.responseLength"],
});

/** Show parts of a captured issue in the forms that the capture itself uses. */
const captured = SavedIssue.fields;

/** Identify the verified repository of an issue, whichever alias named it. */
const issueRepository = {
  /** Receive the name of the configured installation. */
  installation: captured.binding.fields.binding.fields.adapter,

  /** Receive the identifier that the host gave the repository. */
  repositoryId: captured.binding.fields.repositoryId,
};

/** Name the captured issue that a plan rests on, without any text of it. */
const PlanIssue = S.Struct({
  /** Receive the installation and the repository. */
  ...issueRepository,

  /** Receive the number of the issue within its repository. */
  number: captured.issue.fields.number,

  /** Receive the version of the captured content. The approval judges exactly this version. */
  version: captured.contentVersion,

  /**
   * Learn whether a trusted review settles every statement of the captured issue. False does not
   * block an approval. Only changed content, a conflict, a question or a comment without a review
   * does.
   */
  ready: S.Boolean,
});

/** Show one frozen input to the approver, without its owner and its size. */
const PlanInput = S.Struct({
  /** Receive the digest of the content. */
  digest: ManifestEntry.fields.digest,

  /** Receive the media type that the inspection found. */
  type: InputType,

  /** Learn whether a stage must not run without this input. */
  required: ManifestEntry.fields.required,
});

/** Show one saved adapter choice, without its fingerprint and the full list of optional wishes. */
const PlanBinding = S.Struct({
  /** Receive the name of the stage. */
  stage: Binding.fields.stage,

  /** Receive the contract that the adapter serves for this stage. */
  contract: Binding.fields.contract,

  /** Receive the name of the adapter that does the work. */
  adapter: Binding.fields.adapter,

  /** Learn whether the stage, the default or the legacy rule chose the adapter, and from where. */
  origin: Binding.fields.origin,

  /** Receive the capabilities that the stage cannot run without. */
  required: Binding.fields.required,

  /** Receive the optional capabilities that the adapter lacks. */
  gaps: Binding.fields.gaps,
});

/** A single committed review view; never resolve live task settings on reattachment. */
export const Plan = S.Struct({
  /** Receive the execution ticket for the committed plan under review. */
  ticket: Ticket,

  /** Receive the committed plan's task ID, limited to 128 characters. */
  taskId,

  /** Receive the launch plan recorded for this execution. */
  plan: LaunchInput.fields.plan,

  /** Receive the base recorded alongside the committed launch plan. */
  base: LaunchInput.fields.base,

  /** Receive the designated approver's actor ID, limited to 128 characters. */
  approverId: actorId,

  /** Read the plan's expiry as a Unix timestamp in milliseconds. */
  expiresAt: LaunchInput.fields.expiresAt,

  /** Review the committed profile, orchestrator, evaluation checks, and response length instead of live settings. */
  ...Configuration.fields,

  /** Receive the digest identifying the plan's context version. */
  contextVersion: digest,

  /** Receive the workspace's ownership category and digest identifier. */
  workspace: S.Struct({
    /** Distinguish system-managed workspaces from workspaces under external ownership. */
    ownership: S.Literals([
      /** The system manages the workspace for this plan. */
      "managed",
      /** An external party owns the workspace for this plan. */
      "external",
    ]),
    /** Receive the digest that identifies the plan's workspace. */
    id: digest,
  }),

  /** Receive an input evidence reference with owner ID and digest, or null. */
  inputEvidence: S.NullOr(
    S.Struct({
      /** Receive the input evidence owner's actor ID, limited to 128 characters. */
      ownerId: actorId,
      /** Receive the content digest of the plan's input evidence. */
      digest,
    }),
  ),

  /** Learn whether the plan awaits acceptance, with null indicating no pending decision. */
  pendingDecision: S.NullOr(S.Literal("accept-plan")),

  /** Receive the frozen inputs in the order of delivery. A run without any has no such field. */
  inputs: S.optionalKey(S.Array(PlanInput)),

  /**
   * Learn which adapter does the work of each stage, what chose it and which optional capabilities
   * it lacks. The choices are fixed at launch and keep their saved order. A run from before the
   * bindings has no such field.
   */
  bindings: S.optionalKey(S.Array(PlanBinding)),

  /**
   * Receive the captured issue behind the plan. A run that started without one has no such field.
   * The host confirms only the access of the reader, so the content there can be newer.
   */
  issue: S.optionalKey(
    S.Union([
      /** The host confirmed that the reader may see the issue. */
      PlanIssue,
      /** The run has an issue, but the access of the reader was refused or not confirmed. */
      S.Literal("withheld"),
    ]),
  ),
});

/** Content addressing does not confer access to the owner's bytes. */
export const Artifact = S.Struct({
  /** Identify the artifact's project using at most 128 characters. */
  projectId,
  /** Supply the artifact owner's actor ID, limited to 128 characters. */
  ownerId: actorId,
  /** Supply the artifact's content digest, which alone grants no access. */
  digest,
});

/** Describe a file before its import. The host supplies the owner. */
export const InputSelection = S.Struct({
  /** Supply the project that receives the file, using at most 128 characters. */
  projectId,

  /** Claim the media type of the file. The import refuses bytes of another type. */
  type: InputType,
});

/** Name an imported file, so that a start can refer to it. */
export const ImportedInput = S.Struct({
  /** Receive the actor who owns the file, limited to 128 characters. */
  ownerId: actorId,

  /** Receive the digest of the content. */
  digest,

  /** Receive the media type that the inspection found. */
  type: InputType,

  /** Receive the number of bytes. */
  size: ManifestEntry.fields.size,
});

/** Tell why a file cannot become an input. Nothing was stored. */
export const InputRefusal = S.Struct({
  /** Receive the first problem of the file, without any part of its content. */
  input: S.Literals([
    /** The bytes do not start like the claimed type. */
    "Type",
    /** The file is larger than its type allows. */
    "Size",
    /** The picture is wider or higher than a side may be. */
    "Pixels",
    /** The document names an encryption entry. */
    "Encrypted",
    /** The structure is incomplete or contradicts itself. */
    "Damaged",
  ]),
});

/** Select the runs that started from one issue. */
export const IssueSelection = S.Struct({
  /** Supply a project ID of at most 128 characters. Runs of other projects are never listed. */
  projectId,

  /** Name the issue as `<alias>#<number>`. A web link is not accepted. */
  issue: IssueReference,
});

/** Name the command that started a run and the profile that it launched. */
const runStart = {
  /** Receive the actor who started the run, limited to 128 characters. */
  actorId,

  /** Receive the request that started the run, limited to 128 characters. */
  requestId,

  /** Receive the launched profile, even if the request named none. */
  profile: snapshot.name,
};

/** List the runs of one issue that the caller may read. */
export const IssueRuns = S.Struct({
  /** Receive the issue that the reference names. Success does not say that the issue exists. */
  issue: S.Struct({
    /** Receive the installation and the repository. */
    ...issueRepository,

    /** Receive the number of the issue within its repository. */
    number: captured.issue.fields.number,
  }),

  /** Receive the runs in the order of their creation. Runs without read access are left out. */
  runs: S.Array(
    S.Struct({
      /** Receive the run identifier, limited to 128 characters. */
      runId: Target.fields.runId,

      /** Receive the execution identifier, limited to 128 characters. */
      executionId: Target.fields.executionId,

      /** Receive who started the run and with which profile. */
      ...runStart,
    }),
  ),
});

/** Cite a statement by its position in the list, or count statements. */
const whole = S.Int.check(S.isGreaterThanOrEqualTo(0));

/** Show one reviewed claim about the task. */
const BriefClaim = S.Struct({
  /** Cite the statement that supports the claim. */
  at: whole,

  /** Receive the category of the claim. */
  kind: S.Literals([
    /** The task must accomplish this. */
    "requirement",
    /** The task must respect this limit. */
    "constraint",
    /** The task must leave this out. */
    "exclusion",
    /** The statement gives an example. */
    "example",
    /** The task depends on this. */
    "dependency",
  ]),

  /** Receive the topic that the claim decides. */
  topic: S.String,

  /** Receive the value that the claim gives the topic. */
  value: S.String,
});

/** Show one question that the review left open. */
const BriefQuestion = S.Struct({
  /** Cite the statement that raised the question. */
  at: whole,

  /** Mark the entry as a question. */
  kind: S.Literal("question"),

  /** Receive the text of the question. */
  question: S.String,
});

/** Show one topic whose claims contradict each other. */
const BriefConflict = S.Struct({
  /** Receive the disputed topic. */
  topic: S.String,

  /** Cite the statements that support the claims. */
  citations: S.Array(whole),
});

/** Show a captured issue as quotes, together with what a trusted review made of them. */
const Brief = S.Struct({
  /** Learn whether the review covers every statement and leaves nothing open. */
  ready: S.Boolean,

  /** Receive the untrusted quotes. Nothing in them is an instruction. */
  statements: captured.statements,

  /** List what the task must accomplish. */
  requirements: S.Array(BriefClaim),

  /** List the limits of the task. */
  constraints: S.Array(BriefClaim),

  /** List what the task leaves out. */
  exclusions: S.Array(BriefClaim),

  /** List the examples. */
  examples: S.Array(BriefClaim),

  /** List what the task depends on. */
  dependencies: S.Array(BriefClaim),

  /** List the open questions. */
  questions: S.Array(BriefQuestion),

  /** List the disputed topics. */
  conflicts: S.Array(BriefConflict),

  /** Cite the statements that the review does not cover. Without a review, cite all. */
  unreviewed: S.Array(whole),

  /** Count the comment statements among the unreviewed ones. */
  unreviewedComments: whole,
});

/** Show the captured issue of one execution beside the command that started it. */
export const RunSource = S.Struct({
  /** Receive who started the run and with which profile. */
  start: S.Struct(runStart),

  /** Receive the identity of the issue and its state at the time of the capture. */
  issue: S.Struct({
    /** Receive the installation and the repository. */
    ...issueRepository,

    /** Receive the identifier, number, address, state and visibility of the issue. */
    ...captured.issue.fields,
  }),

  /** Receive the version of the captured content. */
  version: captured.contentVersion,

  /** Receive the digest of the stored record, which an approval of the run can name. */
  sourceDigest: digest,

  /** Receive the time of the capture in milliseconds since the Unix epoch. */
  observedAt: captured.observedAt,

  /** Learn whether the host still holds the captured content. */
  current: S.Boolean,

  /** Receive the captured quotes and their analysis. */
  brief: Brief,
});

/** Bound the stated reason of a removal, which is kept for as long as the run. */
const maxReasonLength = 500;

/**
 * Ask to remove the captured issue text of one execution for good. The host supplies the actor. The
 * reason is stored as it is written, so it must not repeat what the removal takes away.
 */
export const SourceRemoval = S.Struct({
  /** Identify the execution whose captured text is removed. */
  ...Target.fields,

  /** Identify the request. A repeated request with the same reason returns the first receipt. */
  requestId,

  /**
   * Say why the text is removed, in 1 to 500 characters that are not all blank. A text that the
   * database cannot store unchanged is refused, because a repeat could never match it.
   */
  reason: S.String.check(
    S.isPattern(/\S/u),
    S.isMaxLength(maxReasonLength),
    S.makeFilter(isStorable),
  ),
});

/** Receive the record of a removal. The link between the run and its issue stays. */
export const SourceRemovalReceipt = S.Struct({
  /** Receive the run identifier, limited to 128 characters. */
  runId: Target.fields.runId,

  /** Receive the execution identifier, limited to 128 characters. */
  executionId: Target.fields.executionId,

  /** Receive the version of the removed content. */
  contentVersion: captured.contentVersion,

  /** Receive the digest of the removed record, which an approval of the run names. */
  sourceDigest: digest,

  /** Receive the time of the removal in milliseconds since the Unix epoch. It never changes. */
  removedAt: S.Int,
});

/** Name a configured repository with the same limit as every other identifier of a request. */
const repository = RepositoryAlias.check(limit);

/** Supply a commit as 40 lowercase hexadecimal digits, because a short form can change its meaning. */
const revision = S.String.check(S.isPattern(/^[0-9a-f]{40}$/u));

/** Limit the number of inputs, so that a request stays small enough to review. */
const maxInputs = 25;

/** Accept the name of an input within the limit of every identifier. */
function isShortName(name: string) {
  return name.length <= maxIdentifierLength;
}

/** Accept a small set of inputs with short names. The policy decides which names are permitted. */
function hasFewInputs(inputs: Readonly<Record<string, string>>) {
  const names = Object.keys(inputs);

  return names.length <= maxInputs && names.every(isShortName);
}

/** Say what a requested start would run. */
const CiTarget = S.Union([
  /** Run the present commit of a branch. */
  S.Struct({
    /** Select a branch. */
    kind: S.Literal("branch"),

    /** Supply the short name of the branch, limited to 255 characters. */
    ref: S.String.check(S.isMaxLength(255)),

    /** Supply the commit that the approver saw at the branch. */
    revision,
  }),

  /** Run one commit, wherever the branches are. */
  S.Struct({
    /** Select a commit. */
    kind: S.Literal("commit"),

    /** Supply the only commit that may run. */
    revision,
  }),
]);

/**
 * Ask for the start of one workflow, for a preview or for the start itself. The host supplies the
 * actor, the account, the decision and the approval, so a request cannot name any of them.
 */
export const CiStart = S.Struct({
  /** Identify the execution that the start belongs to. */
  ...Target.fields,

  /** Require the same wire version as the other commands. */
  schemaVersion,

  /** Identify the request. A repeated request returns what is known about the first one. */
  requestId,

  /** Name the alias of the repository that contains the workflow. */
  repository,

  /** Supply the identifier that the host assigned to the workflow, with 1 to 32 digits. */
  workflowId: S.String.check(S.isPattern(/^[0-9]{1,32}$/u)),

  /** Name the branch or the commit to run. */
  target: CiTarget,

  /** Supply the value of each input. There are at most 25, each with at most 128 characters. */
  inputs: S.Record(S.String, S.String.check(limit)).check(S.makeFilter(hasFewInputs)),
});

/** Select the CI state of one run, together with the repository whose actions are listed. */
export const CiSelection = S.Struct({
  /** Identify the execution whose run is read. */
  ...Target.fields,

  /** Name the alias of the repository. */
  repository,
});

/** Show one action and whether it is available. */
const CiSupport = S.Struct({
  /** Receive the name of the action. */
  action: CiAction,

  /** Receive the reason against the action, or null if it is available. */
  reason: S.NullOr(CiReason),

  /** Learn which jobs the action would affect. */
  affects: S.Literals([
    /** The action affects the whole run. */
    "run",
    /** The action affects the failed jobs and the jobs that depend on them. */
    "failedAndDependents",
    /** The action affects one job and the jobs that depend on it. */
    "jobAndDependents",
  ]),

  /** Receive the scope of a retry. Every other action has null. */
  scope: S.NullOr(
    S.Literals([
      /** The retry repeats every job. */
      "all",
      /** The retry repeats the failed jobs. */
      "failed",
      /** The retry repeats one job. */
      "job",
    ]),
  ),
});

/** Show what a start would meet now. A preview stores nothing and starts nothing. */
export const CiPreview = S.Struct({
  /** Receive the first reason against the start, or null if every check passes. */
  reason: S.NullOr(CiReason),

  /** Receive every action with the reason against it. */
  support: S.Array(CiSupport),

  /** Receive the terms that an approval must name, or null if the request gives none. */
  terms: S.NullOr(
    S.Struct({
      /** Receive the name of the action. */
      action: S.String,

      /** Receive the alias of the repository. */
      target: S.String,

      /** Receive the commit that the approval covers. */
      candidate: S.String,

      /** Receive the digest of every input of the operation. */
      inputDigest: S.String,
    }),
  ),
});

/** Name one attempt of a run at the host. */
const hostRun = {
  /** Receive the identifier that the host assigned to the run. */
  id: S.String,

  /** Receive the number of the attempt. The first one is 1. */
  attempt: S.Int,
};

/** Receive what is known about a start after one call. A refusal is an answer and not an error. */
export const CiReceipt = S.Struct({
  /** Receive the name of the action. */
  action: CiAction,

  /** Learn what is known about the start. */
  result: S.Literals([
    /** The host started a run for this operation. */
    "published",
    /** The start had no effect. */
    "refused",
    /** The host may have started a run. Nothing is sent again. */
    "uncertain",
  ]),

  /** Receive the reason for a refusal that this call saw, or null. */
  reason: S.NullOr(CiReason),

  /** Receive the operation behind the started run, or null if no run is attributed to it. */
  operationId: S.NullOr(OperationId),

  /**
   * Learn that an operation is stored, although the reason of a recorded decision ended the call.
   * The operation had no effect. A missing field means "not stated".
   */
  stored: S.optionalKey(S.Literal(true)),

  /** Receive the started attempt, or null if no run is attributed to the operation. */
  hostRun: S.NullOr(
    S.Struct({
      /** Receive the identifier and the number of the attempt. */
      ...hostRun,

      /** Receive the commit that the host showed after the start, or null if it was not read. */
      revision: S.NullOr(S.String),
    }),
  ),
});

/** Show one attempt of a run as the host reports it now. */
const CiRun = S.Struct({
  /** Receive the identifier and the number of the attempt. */
  ...hostRun,

  /** Receive the commit that the run really uses. */
  revision: S.String,

  /** Receive the short name of the branch that the run started from. */
  ref: S.String,

  /** Receive the identifier of the workflow. */
  workflowId: S.String,

  /** Receive the identifier of the repository that contains the run. */
  repositoryId: S.String,

  /** Receive the identifier of the repository that contains the commit. */
  sourceRepositoryId: S.String,

  /** Learn how far the run is. */
  phase: S.Literals([
    /** The run waits for its start. */
    "queued",
    /** The run executes jobs. */
    "running",
    /** The host accepted a cancellation, but the run did not end yet. */
    "stopping",
    /** The run ended by itself. */
    "completed",
    /** The run ended through a cancellation. */
    "canceled",
    /** The host reports a phase that Tessera does not know. */
    "unknown",
  ]),

  /** Learn how the run ended, or receive null without a result. */
  conclusion: S.NullOr(
    S.Literals([
      /** The host reports a success. */
      "success",
      /** The host reports a failure. */
      "failure",
      /** The host reports another end, for example a skipped run. */
      "other",
    ]),
  ),
});

/** Show one stored operation together with what the host shows now. */
const CiObservation = S.Struct({
  /** Receive the identifier of the operation. */
  operationId: OperationId,

  /** Receive the name of the action. */
  action: CiAction,

  /** Learn what is known about the effect of the operation. */
  state: HostState,

  /** Receive what the approval was about. */
  approved: S.Struct({
    /** Receive the branch that the present decision permits, or null without such a decision. */
    ref: S.NullOr(S.String),

    /** Receive the approved commit, or null for an action that names none. */
    revision: S.NullOr(S.String),
  }),

  /** Receive the started attempt, or null if none is known or it could not be read. */
  run: S.NullOr(CiRun),

  /** Learn what the attempt proves about the approved commit. */
  gate: S.Literals([
    /** The approved commit passed. */
    "eligible",
    /** The approved commit did not pass. */
    "failed",
    /** The run is not the approved one, so its result does not count. */
    "mismatch",
    /** The evidence is missing or not complete. */
    "inconclusive",
  ]),
});

/** Show the CI operations of one run and the actions of the named repository. */
export const CiState = S.Struct({
  /** Receive the operations of the run in the order of their creation, whoever started them. */
  operations: S.Array(CiObservation),

  /** Receive every action with the reason against it. */
  support: S.Array(CiSupport),
});

/** Select the triggers of one project. */
export const TriggerSelection = S.Struct({
  /** Supply a project ID of at most 128 characters. Decisions of other projects are never listed. */
  projectId,
});

/**
 * Ask the triggers to judge one object now, as if a delivery had reported it. The request holds no
 * rule and no fact, so it can cause nothing that a delivery could not cause.
 */
export const TriggerRefresh = S.Struct({
  /** Require the same wire version as the other commands. */
  schemaVersion,

  /** Supply the project whose rules apply, using at most 128 characters. */
  projectId,

  /** Name the alias of the repository that contains the object. */
  repository,

  /** Name the object as `issue/N` or `change/N`, without a leading zero. */
  object: S.String.check(S.isPattern(/^(?:issue|change)\/[1-9][0-9]*$/u), limit),
});

/** Name the rule behind an answer, or null if no rule was asked. */
const ruleId = S.NullOr(S.String);

/** Say what was done with an object. */
const triggerResult = S.Literals([
  /** The object has its run, which still waits for its approval. */
  "start",
  /** The linked runs of the change have the present evidence. */
  "refresh",
  /** The object is settled without any effect. */
  "ignore",
  /** The object waits for a later attempt. */
  "defer",
]);

/** Say why nothing was done, or give null for a decision with an effect. */
const triggerReason = S.NullOr(
  S.Literals([
    /** No rule matches the repository and the event. */
    "no-rule",
    /** The rule is switched off. */
    "disabled",
    /** Nothing proves that the provider is read correctly. */
    "unproven-reader",
    /** The object belongs to another repository, or its kind is not that of the rule. */
    "repository",
    /** Tessera wrote the issue itself. */
    "own",
    /** The rule does not list the author. */
    "actor",
    /** The object is not open. */
    "closed",
    /** The commits come from another repository. */
    "untrusted-fork",
    /** The named workflow has no run at the present head. */
    "workflow",
    /** No run is linked to the change. */
    "unlinked",
    /** The rule behind a waiting start is gone or changed. */
    "rule-changed",
    /** The host gave no usable answer, or the start was not confirmed. */
    "unreadable",
    /** The present permissions do not allow the read or the start. */
    "denied",
    /** The rule has reached a limit of its starts. */
    "limit",
    /** Another actor holds the waiting start. */
    "claimed",
    /** The start was submitted as often as the rule permits. */
    "attempts",
  ]),
);

/** Receive what the rules did with the object of one refresh. */
export const TriggerReport = S.Struct({
  /** Receive one outcome for each rule in the order of the rules, or one if no rule matches. */
  outcomes: S.Array(
    S.Struct({
      /** Receive the ID of the rule, or null if no rule matches. */
      ruleId,

      /** Learn what was done. */
      result: triggerResult,

      /** Receive the reason if nothing was done, or null. */
      reason: triggerReason,

      /** Receive the started or refreshed runs. Runs without read access are left out. */
      runIds: S.Array(Target.fields.runId),

      /** Learn whether this call started a run or recorded new evidence. */
      changed: S.Boolean,
    }),
  ),
});

/** Show what a host reported about one attempt of a workflow. */
const TriggerWorkflow = S.Struct({
  /** Receive the path of the workflow at GitHub, or the source of the pipeline at GitLab. */
  workflow: S.String,

  /** Receive the decimal ID that the host gave the run. */
  runId: S.String,

  /** Receive the commit that the run checks. */
  sha: S.String,

  /** Receive the number of the attempt. The first one is 1. */
  attempt: S.Int,

  /** Learn how far the attempt is. */
  progress: S.Literals([
    /** The attempt waits for its start. */
    "queued",
    /** The attempt has started and has not ended. */
    "running",
    /** The attempt has ended. */
    "completed",
  ]),

  /** Receive the word of the host for the end of the attempt, or null before its end. */
  conclusion: S.NullOr(S.String),
});

/** Show one recorded decision of a rule. */
const TriggerDecision = S.Struct({
  /** Receive the ID of the rule, or null if no rule was asked. */
  ruleId,

  /** Receive the alias of the repository. Its address is never shown. */
  repository: S.String,

  /** Receive the object, or null if the event reached none. */
  object: S.NullOr(S.String),

  /** Learn what was done. */
  result: triggerResult,

  /** Receive the reason if nothing was done, or null. */
  reason: triggerReason,

  /** Receive the started or refreshed run, or null. */
  runId: S.NullOr(S.String),

  /** Receive the time of the decision in milliseconds since the Unix epoch. */
  recordedAt: S.Int,
});

/** Show the last evidence that one rule recorded for a run. It is no approval and no gate. */
const TriggerEvidence = S.Struct({
  /** Receive the ID of the rule. */
  ruleId: S.String,

  /** Receive the alias of the repository. Its address is never shown. */
  repository: S.String,

  /** Receive the change that the run published. */
  object: S.String,

  /** Receive the run that the evidence belongs to. */
  runId: S.String,

  /** Receive the head commit that the host showed. */
  head: S.String,

  /** Receive the attempts of the workflow at this head. Only a CI rule records any. */
  runs: S.Array(TriggerWorkflow),

  /** Receive the time of the first record of this evidence in milliseconds since the Unix epoch. */
  observedAt: S.Int,
});

/** Show what the triggers of a project did. Decisions about hidden runs are left out. */
export const TriggerState = S.Struct({
  /** Receive up to 100 recorded decisions, the newest first. */
  decisions: S.Array(TriggerDecision),

  /** Receive the last evidence of the runs that the decisions name. */
  evidence: S.Array(TriggerEvidence),
});

/** Name one pending decision in the form of every other identifier. */
const decisionId = S.String.check(S.isPattern(/^DECISION-[A-Za-z0-9][A-Za-z0-9_-]*$/u), limit);

/**
 * Reply to one native request of an execution. The host supplies the actor, and a reply to a
 * permission request is no approval of Tessera.
 */
export const Answer = S.Struct({
  /** Identify the execution that waits for the reply. */
  ...Target.fields,

  /** Require the same wire version as the other commands. */
  schemaVersion,

  /** Identify the decision, as the list of pending decisions names it. */
  decisionId,

  /** Identify the request. A repeated request with the same reply returns the first receipt. */
  requestId,

  /** Supply the digest of the request that the client showed. Another digest is refused. */
  seen: digest,

  /** Supply the reply. Whether the request takes it is decided against the stored request. */
  reply: Reply,
});

/** Receive what is known about a claimed reply. Only the actor who claimed it gets the receipt. */
export const AnswerReceipt = S.Struct({
  /** Receive the identifier of the decision. */
  decisionId,

  /** Receive the identifier of the request that claimed the reply. */
  requestId,

  /** Learn where the decision stands. A claimed reply does not have to be the one that won. */
  state: DecisionState,

  /** Receive the reply as it was claimed. */
  reply: Reply,

  /** Receive the time of the claim in milliseconds since the Unix epoch. It never changes. */
  recordedAt: S.Int,
});

/** Show one native request and whether the reading client may answer it. */
const PendingDecision = S.Struct({
  /** Receive the identifier under which a client replies. */
  decisionId,

  /** Learn which tool holds the request. */
  source: S.Literals([
    /** OpenCode holds the request. */
    "opencode",
    /** Orca holds the request. */
    "orca",
  ]),

  /** Learn which kind of reply the request takes. */
  kind: S.Literals([
    /** The request takes an answer or a dismissal. */
    "question",
    /** The request takes only a permission decision. */
    "permission",
  ]),

  /** Receive a fixed sentence of Tessera that says what a reply leads to. */
  consequence: S.String,

  /** Receive the untrusted text of the request, or null if Tessera cannot show it. */
  shown: S.NullOr(Shown),

  /** Receive the digest of the request, which a reply must repeat. */
  seen: digest,

  /** Receive the end of the time to reply in milliseconds since the Unix epoch. */
  deadline: S.Int,

  /** Learn where the decision stands. */
  state: DecisionState,

  /** Learn whether the reading client may reply now. */
  canAnswer: S.Boolean,

  /** Receive the receipt of the reading client. The field is absent if it claimed no reply. */
  receipt: S.optionalKey(AnswerReceipt),
});

/** Show the native requests of one execution. Reading them answers nothing. */
export const PendingView = S.Struct({
  /** Receive the stored decisions in any state, the oldest first. */
  decisions: S.Array(PendingDecision),

  /** Learn where every open request can be answered. */
  route: S.Literals([
    /** Tessera shows every open request. */
    "tessera",
    /** At least one open request can only be seen or answered at the host. */
    "host-only",
  ]),

  /** Name what the adapter lacks: `decisions`, or a kind of reply that it cannot send. */
  missing: S.Array(S.String),
});

/** Safe failures shared by transports. Internal errors never carry diagnostic details here. */
export const Conflict = S.TaggedStruct("Conflict", {
  /** Distinguish request reuse, the execution state, an unsettled issue and oversized inputs. */
  reason: S.Literals([
    /** The request identifier conflicts with a previous command. */
    "request",
    /** The command conflicts with run state, for example a stale start version, an existing execution, or a mismatched cursor or plan digest. */
    "version",
    /**
     * The issue of the run changed after its capture, or its brief has an open item. The same reason
     * tells that the approval names another record than the stored one, or names a record for a run
     * without an issue. The approval needs a new review. Nothing was stored, so the request ID can
     * be used again.
     */
    "source",
    /** The listed inputs are too large together. Nothing was stored. */
    "inputs",
  ]),
});

/** Refuse a reply to a native request. The call sent nothing, and the reason holds no content. */
export const AnswerConflict = S.TaggedStruct("Conflict", {
  /** Distinguish the end of a decision, request reuse and a reply that does not fit. */
  reason: S.Literals([
    /** Another reply won, or the decision ended. */
    "settled",
    /** The request identifier already belongs to another reply or to another decision. */
    "otherReply",
    /** The client saw another text, or the run, its plan or its grant changed. */
    "stale",
    /** The time to reply passed before the claim. */
    "expired",
    /** The request does not take this reply. */
    "invalid",
    /** The adapter of the run cannot send this reply. */
    "unsupported",
  ]),
});

/** Receive a failure category without internal diagnostic details. */
export type Failure = {
  /** Distinguish access denial, service unavailability, and missing resources. */
  readonly _tag:
    /** The service denies access to the requested operation. */
    | "Denied"
    /** The service reports that the requested operation is unavailable. */
    | "Unavailable"
    /** The service cannot find the requested resource. */
    | "Missing";
};

/** Commands can report standard service failures or a conflict with its reason. */
export type CommandFailure =
  /** The command reports access denial, unavailability, or a missing resource. */
  | Failure
  /** The command conflicts with an earlier request, the run, its issue, or the input limit. */
  | typeof Conflict.Type;

/** A reply can report standard service failures or the reason why it was not sent. */
export type AnswerFailure =
  /** The reply reports access denial, unavailability, or a missing decision. */
  | Failure
  /** The decision does not take the reply, or does not take it any more. */
  | typeof AnswerConflict.Type;

/** An import can report standard service failures or the problem of the file. */
export type ImportFailure =
  /** The import reports access denial or unavailability. */
  | Failure
  /** The inspection refused the file. */
  | typeof InputRefusal.Type;

/** Supply one file together with its project and its claimed type. */
export type InputFile = typeof InputSelection.Type & {
  /** Supply the untrusted content. */
  readonly bytes: Uint8Array;
};

/** Supply input and receive an effect with typed output and standard failures by default. */
type Operation<Input, Output, E = Failure> = (input: Input) => Effect.Effect<Output, E>;

/** One authenticated principal per binding. Implementations authorize every call, including replay. */
export class Operations extends Context.Service<
  Operations,
  {
    /** Request a task launch and receive a receipt or command failure. */
    start: Operation<typeof Start.Type, typeof Receipt.Type, CommandFailure>;

    /** Request cancellation, pausing, or resumption and receive a receipt or command failure. */
    control: Operation<typeof Control.Type, typeof Receipt.Type, CommandFailure>;

    /** Approve or reject the pending plan and receive a receipt or command failure. */
    decide: Operation<typeof Decision.Type, typeof Receipt.Type, CommandFailure>;

    /** Supply a run key to retrieve a snapshot across its executions. */
    snapshot: Operation<RunKey, Snapshot>;

    /** Request a run's progress stream, optionally supplying the last event ID. */
    events: (
      run: RunKey,
      lastEventId?: string,
    ) => Effect.Effect<
      Stream.Stream<ProgressFrame>,
      /** Stream requests can report denied access, unavailability, or a missing resource. */
      | Failure
      /** An invalid cursor can prevent the progress stream from opening. */
      | {
          /** The failure tag identifies an invalid progress stream cursor. */
          readonly _tag: "InvalidCursor";
        }
    >;

    /** Supply an execution key to receive its ticket, phase, and optional evidence reference. */
    status: Operation<Key, typeof Status.Type>;

    /** Retrieve the committed plan by execution key without resolving live task settings. */
    plan: Operation<Key, typeof Plan.Type>;

    /** Select a project, task, and optional profile to inspect resolved public settings. */
    configuration: Operation<typeof Selection.Type, typeof Configuration.Type>;

    /** Name an issue to list the runs that started from it. Hidden runs are left out. */
    issueRuns: Operation<typeof IssueSelection.Type, typeof IssueRuns.Type>;

    /** Supply an execution key to read its captured issue. This asks the host of the issue. */
    runSource: Operation<Key, typeof RunSource.Type>;

    /** Remove the captured issue text of an execution for good. A repeat returns the receipt. */
    removeSource: Operation<
      typeof SourceRemoval.Type,
      typeof SourceRemovalReceipt.Type,
      CommandFailure
    >;

    /** Check a workflow start against its host without starting it. */
    ciPreview: Operation<typeof CiStart.Type, typeof CiPreview.Type>;

    /** Start one workflow with the approval of the owner. A refusal is a receipt with its reason. */
    ciStart: Operation<typeof CiStart.Type, typeof CiReceipt.Type>;

    /** Read the CI operations of a run and the actions of one repository. */
    ciState: Operation<typeof CiSelection.Type, typeof CiState.Type>;

    /** Read what the triggers of a project decided. Decisions about hidden runs are left out. */
    triggerState: Operation<typeof TriggerSelection.Type, typeof TriggerState.Type>;

    /** Judge one object with the present rules. A repeat neither starts a second run nor fails. */
    triggerRefresh: Operation<typeof TriggerRefresh.Type, typeof TriggerReport.Type>;

    /** Supply an execution key to list its native requests. Listing them answers nothing. */
    pending: Operation<Key, typeof PendingView.Type>;

    /** Reply once to one native request. This is no approval, and a repeat returns the receipt. */
    answer: Operation<typeof Answer.Type, typeof AnswerReceipt.Type, AnswerFailure>;

    /** Store one file for later starts. The same bytes keep their reference. */
    importInput: Operation<InputFile, typeof ImportedInput.Type, ImportFailure>;

    /** Supply project, owner, and digest to retrieve artifact bytes subject to authorization. */
    artifact: Operation<typeof Artifact.Type, Uint8Array>;
  }
>()("tessera/api/Operations") {}
