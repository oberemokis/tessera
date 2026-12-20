import { Context, type Effect, Schema as S, type Stream } from "effect";
import { Key, LaunchInput, Progress, Ticket } from "../core/guided.ts";
import { Command } from "../core/vocabulary.ts";
import type { ProgressFrame, RunKey, Snapshot } from "../events/progress.ts";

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

/** Answer the pending approval for exactly this plan digest and cursor. */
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
});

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

/** Only release the phase and the published evidence reference, never a runtime session or path. */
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

/** Safe failures shared by transports. Internal errors never carry diagnostic details here. */
export const Conflict = S.TaggedStruct("Conflict", {
  /** Distinguish request reuse from a conflict with the execution state. */
  reason: S.Literals([
    /** The request identifier conflicts with a previous command. */
    "request",
    /** The command conflicts with run state, for example a stale start version, an existing execution, or a mismatched cursor or plan digest. */
    "version",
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

/** Commands can report standard service failures, request conflicts, or version conflicts. */
export type CommandFailure =
  /** The command reports access denial, unavailability, or a missing resource. */
  | Failure
  /** The command conflicts with a previous request or the current execution state. */
  | typeof Conflict.Type;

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

    /** Supply project, owner, and digest to retrieve artifact bytes subject to authorization. */
    artifact: Operation<typeof Artifact.Type, Uint8Array>;
  }
>()("tessera/api/Operations") {}
