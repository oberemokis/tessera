import { Schema as S } from "effect";

// Brands protect callers; disjoint wire prefixes protect decoded JSON.

/**
 * Build the wire validator for a family of IDs.
 * @param name Fixed family prefix, such as RUN.
 * @returns A schema requiring the prefix, a hyphen and an alphanumeric first character.
 */
function identity(name: string) {
  return S.String.check(S.isPattern(new RegExp(`^${name}-[A-Za-z0-9][A-Za-z0-9_-]*$`, "u")));
}

/** Stable references for one task execution and its external work. */
export const RunId = identity("RUN").pipe(S.brand("RUN"));

/** Identify a task with a TASK-prefixed wire value. */
export const TaskId = identity("TASK").pipe(S.brand("TASK"));

/** Distinguish an EXEC-prefixed execution from its parent run. */
export const ExecutionId = identity("EXEC").pipe(S.brand("EXEC"));

/** Refer to a stage by its STAGE-prefixed identifier. */
export const StageId = identity("STAGE").pipe(S.brand("STAGE"));

/** Identify one attempt with an ATTEMPT-prefixed wire value. */
export const AttemptId = identity("ATTEMPT").pipe(S.brand("ATTEMPT"));

/** Bind retries of one operation to the same OP-prefixed identifier. */
export const OperationId = identity("OP").pipe(S.brand("OP"));

/** Identify a remote session by its SESSION-prefixed wire value. */
export const SessionId = identity("SESSION").pipe(S.brand("SESSION"));

/** Identify the target run and execution under schema version 1. */
const target = {
  /** Specify schema version 1 for the execution target. */
  schemaVersion: S.Literal(1),
  /** Supply the RUN-prefixed identifier of the target run. */
  runId: RunId,
  /** Supply the EXEC-prefixed identifier of the target execution. */
  executionId: ExecutionId,
};

/** Identify the issuing principal by an ACTOR-prefixed value. */
const actorId = identity("ACTOR").pipe(S.brand("ACTOR"));

/** Identify immutable evidence by its owner and content within the authenticated project. */
export const ArtifactReference = S.Struct({
  /** Require the same actor identifier as the command principal. */
  ownerId: actorId,
  /** Identify the stored bytes by a lowercase SHA-256 digest. */
  digest: S.String.check(S.isPattern(/^[a-f0-9]{64}$/u)),
});

/** Refer to a pending decision with an APPROVAL-prefixed value. */
const approvalId = identity("APPROVAL").pipe(S.brand("APPROVAL"));

/** Supply a nonnegative integer as the execution version. */
const version = S.Int.check(S.isGreaterThanOrEqualTo(0));

/** Supply text containing at least one non-whitespace character. */
const reason = S.String.check(S.isPattern(/\S/u));

/** Commands carry both a retry identity and an optimistic version check. */
const command = {
  /** Select the versioned run and execution. */
  ...target,
  /** Identify the request across repeated submissions. */
  requestId: identity("REQUEST").pipe(S.brand("REQUEST")),
  /** Identify the project that owns the execution. */
  projectId: identity("PROJECT").pipe(S.brand("PROJECT")),
  /** Name the actor submitting this command. */
  actorId,
  /** Require the caller's observed version to match the committed run. */
  expectedVersion: version,
};

/** A decision refers to the immutable scope of a pending approval. */
export const Command = S.Union([
  /** Request execution of the identified task within the target run. */
  S.TaggedStruct("StartExecution", {
    /** Supply the start command's target, request ID, project ID, actor ID, and expected version. */
    ...command,
    /** Supply the TASK-prefixed identifier of the task to execute. */
    taskId: TaskId,
  }),

  /** Submit a decision on the fixed scope of a pending approval request. */
  S.TaggedStruct("DecideApproval", {
    /** Supply the decision command's target, request ID, project ID, actor ID, and expected version. */
    ...command,

    /** Identify the pending approval with its APPROVAL-prefixed ID. */
    approvalId,

    /** Choose whether to grant or deny the requested approval. */
    decision: S.Literals([
      /** Authorize the action within the pending request's fixed scope. */
      "approve",
      /** Refuse authorization for the action within the requested scope. */
      "deny",
    ]),
  }),

  /** Request cancellation of the targeted execution with a nonblank reason. */
  S.TaggedStruct("CancelExecution", {
    /** Supply the cancellation command's target, request ID, project ID, actor ID, and expected version. */
    ...command,
    /** Supply a nonblank reason for requesting execution cancellation. */
    reason,
  }),
]);

/** Each event carries an execution target, event ID, sequence number, and actor ID. */
const event = {
  /** Each event specifies schema version 1 and identifies its run and execution. */
  ...target,

  /** Each event carries its own EVENT-prefixed identifier. */
  eventId: identity("EVENT").pipe(S.brand("EVENT")),

  /** A positive integer gives the event's position in the sequence. */
  sequence: S.Int.check(S.isGreaterThan(0)),

  /** An ACTOR-prefixed identifier identifies the actor associated with the event. */
  actorId,
};

/** Link an event to the exact operation that produced it. */
const work = {
  /** Name the stage responsible for the event. */
  stageId: StageId,
  /** Distinguish this attempt from earlier attempts at the stage. */
  attemptId: AttemptId,
  /** Refer to one durable operation within the attempt. */
  operationId: OperationId,
};

/** Each approval scope includes the approval ID, action, input digest, candidate, target, and policy. */
const scope = {
  /** An APPROVAL-prefixed identifier links the request to its fixed scope. */
  approvalId,

  /** Nonblank text describes the action that requires approval. */
  action: reason,

  /** The input digest contains exactly 64 lowercase hexadecimal characters. */
  inputDigest: S.String.check(S.isPattern(/^[a-f0-9]{64}$/u)),

  /** Nonblank text identifies the candidate under consideration for approval. */
  candidate: reason,

  /** Nonblank text identifies the target of the proposed action. */
  target: reason,

  /** Nonblank text identifies the policy governing the requested approval. */
  policy: reason,
};

/** Accepted domain facts only. Runtime notifications are not completion events. */
export const DomainEvent = S.Union([
  /** A start event links the execution to its task, stage, attempt, and operation. */
  S.TaggedStruct("ExecutionStarted", {
    /** The start event carries its execution target, event ID, sequence number, and actor ID. */
    ...event,
    /** A TASK-prefixed identifier identifies the task whose execution began. */
    taskId: TaskId,
    /** The start event identifies the stage, attempt, and operation. */
    ...work,
  }),

  /** An approval request records the work and the exact scope awaiting authorization. */
  S.TaggedStruct("ApprovalRequested", {
    /** The approval request carries its execution target, event ID, sequence number, and actor ID. */
    ...event,
    /** The request identifies the stage, attempt, and operation awaiting approval. */
    ...work,
    /** The request fixes the approval ID, action, input digest, candidate, target, and policy. */
    ...scope,
  }),

  /** A grant event records authorization of the identified approval request. */
  S.TaggedStruct("ApprovalGranted", {
    /** The grant event carries its execution target, event ID, sequence number, and actor ID. */
    ...event,
    /** An APPROVAL-prefixed identifier specifies which request received authorization. */
    approvalId,
  }),

  /** A success event records completed work, its approval, the candidate, and supporting evidence. */
  S.TaggedStruct("ExecutionSucceeded", {
    /** The success event carries its execution target, event ID, sequence number, and actor ID. */
    ...event,

    /** The success event identifies the stage, attempt, and operation involved. */
    ...work,

    /** An APPROVAL-prefixed identifier links the successful execution to its approval. */
    approvalId,

    /** Nonblank text identifies the candidate for the successful execution. */
    candidate: reason,

    /** Nonblank text provides evidence supporting the execution's success. */
    evidence: reason,
  }),

  /** A failure event records why the execution failed. */
  S.TaggedStruct("ExecutionFailed", {
    /** The failure event carries its execution target, event ID, sequence number, and actor ID. */
    ...event,
    /** Nonblank text explains why the execution failed. */
    reason,
  }),

  /** A cancellation event records the execution's cancellation and its reason. */
  S.TaggedStruct("ExecutionCancelled", {
    /** The cancellation event carries its execution target, event ID, sequence number, and actor ID. */
    ...event,
    /** Nonblank text explains the reason for cancelling the execution. */
    reason,
  }),
]);

/** Safe failures for decoded execution requests and journal replay. */
export const DomainError = S.Union([
  /** A version conflict reports the execution's expected and actual versions. */
  S.TaggedStruct("VersionConflict", {
    /** The conflict identifies the run and execution under schema version 1. */
    ...target,

    /** A nonnegative integer gives the execution version the caller expected. */
    expectedVersion: version,

    /** A nonnegative integer gives the actual execution version. */
    actualVersion: version,
  }),

  /** An invalid history report identifies the execution, offending event, and failure category. */
  S.TaggedStruct("InvalidHistory", {
    /** The history error identifies the run and execution under schema version 1. */
    ...target,

    /** An EVENT-prefixed identifier points to the event that caused the history error. */
    eventId: event.eventId,

    /** The reason distinguishes identity, ordering, transition, approval, and terminal state violations. */
    reason: S.Literals([
      /** An identity error flags inconsistent identifiers in the execution history. */
      "identity",
      /** An ordering error flags a sequence that does not increase or a repeated event ID. */
      "order",
      /** A transition error flags an invalid change in execution state. */
      "transition",
      /** An approval error flags an event that violates approval rules. */
      "approval",
      /** A terminal state error flags an event incompatible with a finished execution. */
      "terminal",
    ]),
  }),
]);

/** Reject undeclared fields instead of dropping them silently. */
const strict = {
  onExcessProperty: "error",
} as const;

/** Strict wire decoders return a Result with SchemaError on malformed input. */
export const decodeCommand = S.decodeUnknownResult(Command, strict);

/** Decode one journal event, returning a schema failure for extra fields. */
export const decodeEvent = S.decodeUnknownResult(DomainEvent, strict);

/** Decode a domain failure without accepting undeclared fields. */
export const decodeError = S.decodeUnknownResult(DomainError, strict);

/** Reject an empty history or any event outside the strict journal schema. */
export const decodeHistory = S.decodeUnknownResult(S.NonEmptyArray(DomainEvent), strict);
