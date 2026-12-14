import { Context, type Effect, Schema as S, type Stream } from "effect";
import { Key, LaunchInput, Progress, Ticket } from "../core/guided.ts";
import { Command } from "../core/vocabulary.ts";
import type { ProgressFrame, RunKey, Snapshot } from "../events/progress.ts";

const start = Command.members[0].fields;
const { schemaVersion } = start;

/** Keep the router and schema limits aligned with the approval target. */
export const maxIdentifierLength = 128;

const limit = S.isMaxLength(maxIdentifierLength);
const actorId = start.actorId.check(limit);
const requestId = start.requestId.check(limit);
const projectId = start.projectId.check(limit);
const taskId = start.taskId.check(limit);

/** A stream spans all executions in exactly one project and run. */
export const RunTarget = S.Struct({ projectId, runId: start.runId.check(limit) });

/** Execution coordinates shared by reads, commands and approval decisions. */
export const Target = S.Struct({
  ...RunTarget.fields,
  executionId: start.executionId.check(limit),
});

const { digest } = Ticket.fields;
const snapshot = LaunchInput.fields.snapshot.fields;
const profile = S.optionalKey(snapshot.name);

/** A caller selects a task and profile. The host supplies the plan and all authority. */
export const Start = S.Struct({ ...start, ...Target.fields, taskId, actorId, requestId, profile });

const change = {
  ...Target.fields,
  schemaVersion,
  actorId,
  requestId,
  digest,
  expectedVersion: Ticket.fields.cursor,
};

/** The expected version is the guided cursor, bound to the exact approved input. */
export const Control = S.Struct({ ...change, action: S.Literals(["cancel", "pause", "resume"]) });

/** Answer the pending approval for exactly this plan digest and cursor. */
export const Decision = S.Struct({ ...change, action: S.Literals(["approve", "reject"]) });

/** A receipt always identifies the original committed version, even after later commands. */
export const Receipt = S.Struct({ requestId, ticket: Ticket });

/** Only release the phase and the published evidence reference, never a runtime session or path. */
export const Status = S.Struct({
  ticket: Ticket,
  phase: S.Union(Progress.members.map((member) => member.fields._tag)),
  evidence: S.NullOr(S.Struct({ ownerId: actorId, digest })),
});

/** Configuration inspection and start use the same trusted task resolver. */
export const Selection = S.Struct({ projectId, taskId, profile });

/** Display resolved public settings without source paths or rejected values. */
export const Configuration = S.Struct({
  profile: snapshot.name,
  orchestrator: snapshot.profile.fields.orchestrator,
  checks: snapshot.values.fields["evaluation.checks"],
  responseLength: snapshot.values.fields["output.responseLength"],
});

/** A single committed review view; never resolve live task settings on reattachment. */
export const Plan = S.Struct({
  ticket: Ticket,
  taskId,
  plan: LaunchInput.fields.plan,
  base: LaunchInput.fields.base,
  approverId: actorId,
  expiresAt: LaunchInput.fields.expiresAt,
  ...Configuration.fields,
  contextVersion: digest,
  workspace: S.Struct({ ownership: S.Literals(["managed", "external"]), id: digest }),
  inputEvidence: S.NullOr(S.Struct({ ownerId: actorId, digest })),
  pendingDecision: S.NullOr(S.Literal("accept-plan")),
});

/** Content addressing does not confer access to the owner's bytes. */
export const Artifact = S.Struct({ projectId, ownerId: actorId, digest });

/** Safe failures shared by transports. Internal errors never carry diagnostic details here. */
export const Conflict = S.TaggedStruct("Conflict", {
  reason: S.Literals(["request", "version"]),
});

export type Failure = { readonly _tag: "Denied" | "Unavailable" | "Missing" };
export type CommandFailure = Failure | typeof Conflict.Type;

type Operation<Input, Output, E = Failure> = (input: Input) => Effect.Effect<Output, E>;

/** One authenticated principal per binding. Implementations authorize every call, including replay. */
export class Operations extends Context.Service<
  Operations,
  {
    start: Operation<typeof Start.Type, typeof Receipt.Type, CommandFailure>;
    control: Operation<typeof Control.Type, typeof Receipt.Type, CommandFailure>;
    decide: Operation<typeof Decision.Type, typeof Receipt.Type, CommandFailure>;
    snapshot: Operation<RunKey, Snapshot>;
    events: (
      run: RunKey,
      lastEventId?: string,
    ) => Effect.Effect<Stream.Stream<ProgressFrame>, Failure | { readonly _tag: "InvalidCursor" }>;
    status: Operation<Key, typeof Status.Type>;
    plan: Operation<Key, typeof Plan.Type>;
    configuration: Operation<typeof Selection.Type, typeof Configuration.Type>;
    artifact: Operation<typeof Artifact.Type, Uint8Array>;
  }
>()("tessera/api/Operations") {}
