import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { Machine } from "@typeonce/effect-machine";
import { Effect, Result } from "effect";
import { DomainEvent, decodeHistory } from "./vocabulary.ts";
import { replaySequential } from "./sequential.ts";

// Isolated comparison, copied alongside the two core sources before running.
const stop = { ExecutionCancelled: { target: "cancelled" }, ExecutionFailed: { target: "failed" } };

const machine = Machine.make({
  root: Machine.state({
    states: {
      idle: {},
      running: {},
      waiting: {},
      approved: {},
      cancelled: {},
      succeeded: {},
      failed: {},
    },
  }),
  events: Machine.eventsFromSchemas(...DomainEvent.members),
}).handle({
  initial: { target: "idle" },
  states: {
    idle: { on: { ExecutionStarted: { target: "running" } } },
    running: { on: { ...stop, ApprovalRequested: { target: "waiting" } } },
    waiting: { on: { ...stop, ApprovalGranted: { target: "approved" } } },
    approved: { on: { ...stop, ExecutionSucceeded: { target: "succeeded" } } },
  },
});

function invalidPosition(first, event, previous, seen) {
  if (event.runId !== first.runId || event.executionId !== first.executionId) return "identity";
  if (event.sequence <= previous || seen.has(event.eventId)) return "order";

  if (
    "attemptId" in event &&
    (event.attemptId !== first.attemptId ||
      event.operationId !== first.operationId ||
      event.stageId !== first.stageId)
  )
    return "identity";
}

function invalidApproval(event, request) {
  if (event._tag === "ApprovalGranted" && event.approvalId !== request.approvalId)
    return "approval";

  if (
    event._tag === "ExecutionSucceeded" &&
    (event.approvalId !== request.approvalId || event.candidate !== request.candidate)
  )
    return "approval";
}

function plan(history) {
  const [first] = history;
  if (first._tag !== "ExecutionStarted") return "transition";

  let snapshot = Effect.runSync(Machine.planInitial(machine)).state;
  let previous = 0;
  let request;
  const seen = new Set();

  for (const event of history) {
    const positionError = invalidPosition(first, event, previous, seen);
    if (positionError) return positionError;

    previous = event.sequence;
    seen.add(event.eventId);
    if (event._tag === "ApprovalRequested") request = event;

    const step = Effect.runSync(Machine.plan(machine, snapshot, event));
    assert.deepEqual(step.commands, []);
    assert.deepEqual(step.emittedEvents, []);

    if (!step.microsteps.length) {
      assert.deepEqual(step.next, snapshot);
      if (["cancelled", "failed", "succeeded"].includes(snapshot.state.path)) return "terminal";

      return event._tag === "ExecutionStarted" ? "transition" : "approval";
    }

    const approvalError = invalidApproval(event, request);
    if (approvalError) return approvalError;

    snapshot = step.next;
  }

  return snapshot.state.path;
}

function compare(events, expected) {
  const history = Result.getOrThrow(decodeHistory(events));
  const result = replaySequential(history);

  assert.equal(Result.isSuccess(result) ? result.success : result.failure.reason, expected);
  assert.equal(plan(history), expected);
}

const work = { stageId: "STAGE-build", attemptId: "ATTEMPT-1", operationId: "OP-1" };

const event = (_tag, sequence) => ({
  _tag,
  sequence,
  schemaVersion: 1,
  runId: "RUN-1",
  executionId: "EXEC-1",
  actorId: "ACTOR-owner",
  eventId: `EVENT-${sequence}`,
});

const start = { ...event("ExecutionStarted", 1), ...work, taskId: "TASK-a" };
const approvalId = "APPROVAL-1";
const candidate = "revision-a";

const request = {
  ...event("ApprovalRequested", 2),
  ...work,
  approvalId,
  candidate,
  inputDigest: "a".repeat(64),
  action: "publish",
  policy: "v1",
  target: "preview",
};

const grant = { ...event("ApprovalGranted", 3), approvalId };
const success = {
  ...event("ExecutionSucceeded", 4),
  ...work,
  approvalId,
  candidate,
  evidence: "report-a",
};

const cancel = { ...event("ExecutionCancelled", 4), reason: "cancel requested" };
const prefix = [start, request, grant];
const cancelled = [...prefix, cancel];

const cases = [
  [prefix, "approved"],
  [[...prefix, success], "succeeded"],
  [[...prefix, { ...event("ExecutionFailed", 4), reason: "checks" }], "failed"],
  [cancelled, "cancelled"],
  [[...cancelled, { ...success, ...event("ExecutionSucceeded", 5) }], "terminal"],
  [[...prefix, success, { ...cancel, ...event("ExecutionCancelled", 5) }], "terminal"],
  [[start, grant], "approval"],
  [[...prefix, { ...grant, ...event("ApprovalGranted", 4) }], "approval"],
  [[...prefix, { ...success, candidate: "revision-b" }], "approval"],
  [[...prefix, grant], "order"],
  [[...prefix, { ...cancel, sequence: 2 }], "order"],
  [[start, { ...request, attemptId: "ATTEMPT-2" }], "identity"],
  [[start, { ...start, ...event("ExecutionStarted", 2) }], "transition"],
];

// Observations belong in a separate reconciliation log, never the domain journal.
const child = { operationId: work.operationId, sequence: 2, result: "artifact-a" };
const observations = [child, child, { ...child, sequence: 1, result: "running" }];

function loadJournal(restart) {
  const file = "journal.json";

  if (!restart) writeFileSync(file, JSON.stringify({ cases, observations }), { flag: "wx" });

  const input = restart ? JSON.parse(readFileSync(file, "utf8")) : { cases, observations };
  assert.deepEqual(input, { cases, observations });

  return input;
}

function checkReconciliation(input) {
  const reconciliation = new Map();
  const [cancelledHistory] = input.cases.find(([, expected]) => expected === "cancelled");

  for (const observation of input.observations) {
    const prior = reconciliation.get(observation.operationId);
    if (!prior || prior.sequence < observation.sequence)
      reconciliation.set(observation.operationId, observation);

    compare(cancelledHistory, "cancelled");
    assert.deepEqual([...reconciliation.values()], [child]);
  }

  return reconciliation;
}

const restart = process.argv[2] === "restart";
const input = loadJournal(restart);

for (const [events, expected] of input.cases) compare(events, expected);

const reconciliation = checkReconciliation(input);

console.log(
  restart ? "restart" : "initial",
  input.cases.length,
  "histories matched; cancelled; retained",
  [...reconciliation.values()],
);
