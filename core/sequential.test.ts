import { Result } from "effect";
import { expect, test } from "vitest";
import { decodeCommand, decodeError, decodeEvent, decodeHistory } from "./vocabulary.ts";
import { replaySequential } from "./sequential.ts";

const target = { schemaVersion: 1, runId: "RUN-1", executionId: "EXEC-2" };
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

const work = { stageId: "STAGE-build", attemptId: "ATTEMPT-1", operationId: "OP-1" };

const event = (sequence: number) => ({
  ...target,
  actorId,
  sequence,
  eventId: `EVENT-${sequence}`,
});

const start = { ...event(1), ...work, _tag: "ExecutionStarted", taskId: "TASK-a" };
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

const grant = { ...event(3), _tag: "ApprovalGranted", approvalId };
const success = {
  ...event(4),
  ...work,
  _tag: "ExecutionSucceeded",
  approvalId,
  candidate,
  evidence: "report-a",
};

const cancel = { ...event(5), _tag: "ExecutionCancelled", reason: "user request" };
const failure = { ...event(5), _tag: "ExecutionFailed", reason: "check failed" };

function replay(...events: unknown[]) {
  return replaySequential(Result.getOrThrow(decodeHistory(events)));
}

test("commands, events and failures reject mixed identities, unsupported versions and unknown fields", () => {
  const conflict = { ...target, _tag: "VersionConflict", expectedVersion: 0, actualVersion: 1 };

  expect(Result.getOrThrow(decodeCommand(command))).toEqual(command);
  expect(Result.getOrThrow(decodeError(conflict))).toEqual(conflict);

  for (const result of [
    decodeCommand({ ...command, runId: target.executionId }),
    decodeCommand({ ...command, expectedVersion: -1 }),
    decodeCommand({ ...command, schemaVersion: 2 }),
    decodeEvent({ ...start, attemptId: "SESSION-1" }),
    decodeEvent({ ...start, operationId: "OP-" }),
    decodeEvent({ ...start, schemaVersion: 2 }),
    decodeEvent({ ...grant, decision: "deny" }),
    decodeError({ ...conflict, schemaVersion: 2 }),
    decodeError({ ...conflict, executionId: "RUN-1" }),
    decodeHistory([]),
  ])
    expect(result._tag).toBe("Failure");
});

test("valid history: one scoped approval permits a verified terminal result", () => {
  expect(Result.getOrThrow(replay(start, request))).toBe("waiting");
  expect(Result.getOrThrow(replay(start, request, grant, success))).toBe("succeeded");
});

test("invalid history: a late success cannot replace cancellation", () => {
  const result = replay(start, request, grant, cancel, { ...success, ...event(6) });

  if (Result.isSuccess(result)) throw Error("Expected terminal rejection");

  expect(Result.getOrThrow(decodeError(result.failure))).toEqual({
    ...target,
    _tag: "InvalidHistory",
    eventId: "EVENT-6",
    reason: "terminal",
  });

  expect(Result.getOrThrow(replay(start, request, grant, cancel))).toBe("cancelled");
  expect(Result.getOrThrow(replay(start, failure))).toBe("failed");
});

test.each([
  ["terminal", start, request, grant, success, cancel],
  ["terminal", start, failure, { ...cancel, ...event(6) }],
  ["approval", start, request, success],
  ["approval", start, request, { ...grant, approvalId: "APPROVAL-other" }],
  ["approval", start, request, grant, { ...grant, ...event(4) }],
  ["approval", start, request, grant, { ...success, candidate: "revision-b" }],
  ["identity", start, { ...request, attemptId: "ATTEMPT-2" }],
  ["identity", start, { ...request, executionId: "EXEC-3" }],
  ["order", start, { ...request, sequence: 1 }],
  ["order", start, { ...request, eventId: start.eventId }],
  ["transition", grant],
])("reject %s violations", (reason, ...events) => {
  expect(replay(...events)).toMatchObject({ _tag: "Failure", failure: { reason } });
});
