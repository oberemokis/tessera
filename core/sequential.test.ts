import { Result } from "effect";
import { expect, test } from "vitest";
import {
  decodeCommand,
  decodeError,
  decodeEvent,
  decodeHistory,
  type DomainError,
} from "./vocabulary.ts";
import { replaySequential } from "./sequential.ts";

const target = {
  schemaVersion: 1,
  runId: "RUN-1",
  executionId: "EXEC-2",
};

const actorId = "ACTOR-owner";

const command = {
  ...target,
  actorId,
  projectId: "PROJECT-a",
  requestId: "REQUEST-1",
  expectedVersion: 0,
  _tag: "StartExecution",
  taskId: "TASK-a",
};

const conflict = {
  ...target,
  _tag: "VersionConflict",
  expectedVersion: 0,
  actualVersion: 1,
};

const work = {
  stageId: "STAGE-build",
  attemptId: "ATTEMPT-1",
  operationId: "OP-1",
};

/** Build event metadata for the fixed run, execution, and actor using a sequence-derived ID. */
function event(sequence: number) {
  return {
    ...target,
    actorId,
    sequence,
    eventId: `EVENT-${sequence}`,
  };
}

const start = {
  ...event(1),
  ...work,
  _tag: "ExecutionStarted",
  taskId: "TASK-a",
};

const approvalId = "APPROVAL-1";
const candidate = "revision-a";

const request = {
  ...event(2),
  ...work,
  _tag: "ApprovalRequested",
  approvalId,
  candidate,
  action: "publish",
  inputDigest: "a".repeat(64),
  target: "preview",
  policy: "release-v1",
};

const grant = {
  ...event(3),
  _tag: "ApprovalGranted",
  approvalId,
};

const success = {
  ...event(4),
  ...work,
  _tag: "ExecutionSucceeded",
  approvalId,
  candidate,
  evidence: "report-a",
};

const cancel = {
  ...event(5),
  _tag: "ExecutionCancelled",
  reason: "user request",
};

const failure = {
  ...event(5),
  _tag: "ExecutionFailed",
  reason: "check failed",
};

/** Supply one event in the shape a history holds before decoding. */
type RawEvent =
  /** The execution begins with its first operation. */
  | typeof start
  /** The execution pauses until its candidate is approved. */
  | typeof request
  /** The requested approval is granted. */
  | typeof grant
  /** The approved candidate completes the execution. */
  | typeof success
  /** A user ends the execution. */
  | typeof cancel
  /** A failed check ends the execution. */
  | typeof failure;

/** Receive the outcome of one replay. */
type Replay = ReturnType<typeof replaySequential>;

/** Name the state that a valid history reaches. */
type Status = Result.Result.Success<Replay>;

/** Name the rule that an invalid history breaks. */
type Reason = Extract<
  typeof DomainError.Type,
  {
    /** Select the invalid history error. */
    _tag: "InvalidHistory";
  }
>["reason"];

/** Describe the part of a rejected replay that names the broken rule. */
type Rejection = {
  /** Mark the replay as rejected. */
  readonly _tag: "Failure";

  /** Carry the error of the rejection. */
  readonly failure: {
    /** Name the broken rule. */
    readonly reason: Reason;
  };
};

/** Decode one kind of execution record. */
type Decoder =
  /** Read a request to change an execution. */
  | typeof decodeCommand
  /** Read one recorded change. */
  | typeof decodeEvent
  /** Read a public domain error. */
  | typeof decodeError
  /** Read the complete record of one execution. */
  | typeof decodeHistory;

/** Name one defect, the decoder that reads the record, and the defective record itself. */
type MalformedRecord = [defect: string, decode: Decoder, input: object];

/** Decode and replay the supplied events, throwing if history decoding fails. */
function replay(...events: RawEvent[]) {
  return replaySequential(Result.getOrThrow(decodeHistory(events)));
}

test(
  "preserve every field of a decoded start command",
  /** Decoding a valid command drops and changes nothing. */
  function preserveStartCommand() {
    const decoded = Result.getOrThrow(decodeCommand(command));

    expectStartCommandPreserved(decoded, command);
  },
);

/** Decoding preserves every detail of the valid execution start command. */
function expectStartCommandPreserved(
  observed: Result.Result.Success<ReturnType<typeof decodeCommand>>,
  expected: typeof command,
) {
  expect(observed).toEqual(expected);
}

test(
  "preserve the identity and both versions of a decoded version conflict",
  /** Decoding a valid error keeps what a caller needs to resolve the conflict. */
  function preserveVersionConflict() {
    const decoded = Result.getOrThrow(decodeError(conflict));

    expectVersionConflictPreserved(decoded, conflict);
  },
);

/** Decoding preserves the execution identity and both conflicting versions. */
function expectVersionConflictPreserved(
  observed: Result.Result.Success<ReturnType<typeof decodeError>>,
  expected: typeof conflict,
) {
  expect(observed).toEqual(expected);
}

test.each<MalformedRecord>([
  [
    "a command whose run ID is an execution ID",
    decodeCommand,
    {
      ...command,
      runId: target.executionId,
    },
  ],
  [
    "a command with a negative expected version",
    decodeCommand,
    {
      ...command,
      expectedVersion: -1,
    },
  ],
  [
    "a command of an unsupported schema version",
    decodeCommand,
    {
      ...command,
      schemaVersion: 2,
    },
  ],
  [
    "an event whose attempt ID is a session ID",
    decodeEvent,
    {
      ...start,
      attemptId: "SESSION-1",
    },
  ],
  [
    "an event with an operation ID that has no suffix",
    decodeEvent,
    {
      ...start,
      operationId: "OP-",
    },
  ],
  [
    "an event of an unsupported schema version",
    decodeEvent,
    {
      ...start,
      schemaVersion: 2,
    },
  ],
  [
    "a grant with an unknown field",
    decodeEvent,
    {
      ...grant,
      decision: "deny",
    },
  ],
  [
    "an error of an unsupported schema version",
    decodeError,
    {
      ...conflict,
      schemaVersion: 2,
    },
  ],
  [
    "an error whose execution ID is a run ID",
    decodeError,
    {
      ...conflict,
      executionId: "RUN-1",
    },
  ],
  ["an empty history", decodeHistory, []],
])(
  "reject %s",
  /** A decoder refuses a record with mixed identities, a wrong version or unknown content. */
  function rejectMalformedRecord(_defect, decode, input) {
    const result = decode(input);

    expectMalformedRecordRejected(result._tag, "Failure");
  },
);

/** The decoder rejects the malformed record. */
function expectMalformedRecordRejected(
  observed: ReturnType<Decoder>["_tag"],
  expected: ReturnType<Decoder>["_tag"],
) {
  expect(observed).toBe(expected);
}

test(
  "invalid history: a late success cannot replace cancellation",
  /** Replay rejects the whole history and names the later success as the terminal violation. */
  function rejectSuccessAfterCancellation() {
    const result = replay(start, request, grant, cancel, {
      ...success,
      ...event(6),
    });

    if (Result.isSuccess(result)) {
      throw Error("Expected terminal rejection");
    }

    expectLateSuccessRejection(Result.getOrThrow(decodeError(result.failure)), {
      ...target,
      _tag: "InvalidHistory",
      eventId: "EVENT-6",
      reason: "terminal",
    });
  },
);

/** The invalid history error identifies event six as a terminal state violation. */
function expectLateSuccessRejection(
  observed: Result.Result.Success<ReturnType<typeof decodeError>>,
  expected: object,
) {
  expect(observed).toEqual(expected);
}

test.each<[Reason, string, ...RawEvent[]]>([
  ["terminal", "cancellation after success", start, request, grant, success, cancel],
  [
    "terminal",
    "cancellation after failure",
    start,
    failure,
    {
      ...cancel,
      ...event(6),
    },
  ],
  ["approval", "success before the grant", start, request, success],
  [
    "approval",
    "a grant for another approval",
    start,
    request,
    {
      ...grant,
      approvalId: "APPROVAL-other",
    },
  ],
  [
    "approval",
    "a repeated grant",
    start,
    request,
    grant,
    {
      ...grant,
      ...event(4),
    },
  ],
  [
    "approval",
    "success for another candidate",
    start,
    request,
    grant,
    {
      ...success,
      candidate: "revision-b",
    },
  ],
  [
    "approval",
    "success naming another approval",
    start,
    request,
    grant,
    {
      ...success,
      approvalId: "APPROVAL-other",
    },
  ],
  ["approval", "a grant without a request", start, grant],
  [
    "approval",
    "a second request while waiting",
    start,
    request,
    {
      ...request,
      ...event(3),
    },
  ],
  [
    "identity",
    "another attempt",
    start,
    {
      ...request,
      attemptId: "ATTEMPT-2",
    },
  ],
  [
    "identity",
    "another execution",
    start,
    {
      ...request,
      executionId: "EXEC-3",
    },
  ],
  [
    "identity",
    "another run",
    start,
    {
      ...request,
      runId: "RUN-2",
    },
  ],
  [
    "identity",
    "another operation",
    start,
    {
      ...request,
      operationId: "OP-2",
    },
  ],
  [
    "identity",
    "another stage",
    start,
    {
      ...request,
      stageId: "STAGE-other",
    },
  ],
  [
    "order",
    "a repeated sequence",
    start,
    {
      ...request,
      sequence: 1,
    },
  ],
  [
    "order",
    "a sequence repeated from the request",
    start,
    request,
    {
      ...grant,
      sequence: request.sequence,
    },
  ],
  [
    "order",
    "a reused event ID",
    start,
    {
      ...request,
      eventId: start.eventId,
    },
  ],
  [
    "order",
    "an event ID reused from the request",
    start,
    request,
    {
      ...grant,
      eventId: request.eventId,
    },
  ],
  ["transition", "a history without a start", grant],
  [
    "transition",
    "a second start",
    start,
    {
      ...start,
      ...event(2),
    },
  ],
])(
  "reject %s violations: %s",
  /** Replay rejects violations of finality, approval, identity, ordering, and transition rules. */
  function rejectInvalidExecutionHistories(reason, _violation, ...events) {
    expectMatchingViolationReason(replay(...events), {
      _tag: "Failure",
      failure: {
        reason,
      },
    });
  },
);

/** Each replay failure identifies the corresponding history violation. */
function expectMatchingViolationReason(observed: Replay, expected: Rejection) {
  expect(observed).toMatchObject(expected);
}

test.each<[string, Status, RawEvent[]]>([
  ["a start alone", "running", [start]],
  ["an unanswered request", "waiting", [start, request]],
  ["a granted request", "approved", [start, request, grant]],
  ["success of the approved candidate", "succeeded", [start, request, grant, success]],
  ["cancellation after approval", "cancelled", [start, request, grant, cancel]],
  ["failure before any request", "failed", [start, failure]],
])(
  "report %s as %s",
  /** Replay reports the state that a valid history reaches. */
  function reportExecutionStatus(_history, expected, events) {
    const status = Result.getOrThrow(replay(...events));

    expectExecutionStatus(status, expected);
  },
);

/** The execution reports the state that its history reaches. */
function expectExecutionStatus(observed: Status, expected: Status) {
  expect(observed).toBe(expected);
}
