import { Schema as S } from "effect";

// Brands protect callers; disjoint wire prefixes protect decoded JSON.
function identity(name: string) {
  return S.String.check(S.isPattern(new RegExp(`^${name}-[A-Za-z0-9][A-Za-z0-9_-]*$`, "u")));
}

/** Stable references for one task execution and its external work. */
export const RunId = identity("RUN").pipe(S.brand("RUN"));
export const TaskId = identity("TASK").pipe(S.brand("TASK"));
export const ExecutionId = identity("EXEC").pipe(S.brand("EXEC"));
export const StageId = identity("STAGE").pipe(S.brand("STAGE"));
export const AttemptId = identity("ATTEMPT").pipe(S.brand("ATTEMPT"));
export const OperationId = identity("OP").pipe(S.brand("OP"));
export const SessionId = identity("SESSION").pipe(S.brand("SESSION"));

const target = { schemaVersion: S.Literal(1), runId: RunId, executionId: ExecutionId };
const actorId = identity("ACTOR").pipe(S.brand("ACTOR"));
const approvalId = identity("APPROVAL").pipe(S.brand("APPROVAL"));
const version = S.Int.check(S.isGreaterThanOrEqualTo(0));
const reason = S.String.check(S.isPattern(/\S/u));

const command = {
  ...target,
  requestId: identity("REQUEST").pipe(S.brand("REQUEST")),
  projectId: identity("PROJECT").pipe(S.brand("PROJECT")),
  actorId,
  expectedVersion: version,
};

/** A decision refers to the immutable scope of a pending approval. */
export const Command = S.Union([
  S.TaggedStruct("StartExecution", { ...command, taskId: TaskId }),
  S.TaggedStruct("DecideApproval", {
    ...command,
    approvalId,
    decision: S.Literals(["approve", "deny"]),
  }),
  S.TaggedStruct("CancelExecution", { ...command, reason }),
]);

const event = {
  ...target,
  eventId: identity("EVENT").pipe(S.brand("EVENT")),
  sequence: S.Int.check(S.isGreaterThan(0)),
  actorId,
};

const work = { stageId: StageId, attemptId: AttemptId, operationId: OperationId };

const scope = {
  approvalId,
  action: reason,
  inputDigest: S.String.check(S.isPattern(/^[a-f0-9]{64}$/u)),
  candidate: reason,
  target: reason,
  policy: reason,
};

/** Accepted domain facts only. Runtime notifications are not completion events. */
export const DomainEvent = S.Union([
  S.TaggedStruct("ExecutionStarted", { ...event, taskId: TaskId, ...work }),
  S.TaggedStruct("ApprovalRequested", { ...event, ...work, ...scope }),
  S.TaggedStruct("ApprovalGranted", { ...event, approvalId }),
  S.TaggedStruct("ExecutionSucceeded", {
    ...event,
    ...work,
    approvalId,
    candidate: reason,
    evidence: reason,
  }),
  S.TaggedStruct("ExecutionFailed", { ...event, reason }),
  S.TaggedStruct("ExecutionCancelled", { ...event, reason }),
]);

/** Safe failures for decoded execution requests and journal replay. */
export const DomainError = S.Union([
  S.TaggedStruct("VersionConflict", {
    ...target,
    expectedVersion: version,
    actualVersion: version,
  }),
  S.TaggedStruct("InvalidHistory", {
    ...target,
    eventId: event.eventId,
    reason: S.Literals(["identity", "order", "transition", "approval", "terminal"]),
  }),
]);

const strict = { onExcessProperty: "error" } as const;

/** Strict wire decoders return a Result with SchemaError on malformed input. */
export const decodeCommand = S.decodeUnknownResult(Command, strict);
export const decodeEvent = S.decodeUnknownResult(DomainEvent, strict);
export const decodeError = S.decodeUnknownResult(DomainError, strict);
export const decodeHistory = S.decodeUnknownResult(S.NonEmptyArray(DomainEvent), strict);
