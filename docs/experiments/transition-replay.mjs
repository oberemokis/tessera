import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { Machine } from "@typeonce/effect-machine";
import { Effect, Result } from "effect";
import { DomainEvent, decodeHistory } from "./vocabulary.ts";
import { replaySequential } from "./sequential.ts";

// Isolated comparison, copied alongside the two core sources before running.
const stop = {
  ExecutionCancelled: {
    target: "cancelled",
  },
  ExecutionFailed: {
    target: "failed",
  },
};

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
  initial: {
    target: "idle",
  },
  states: {
    idle: {
      on: {
        ExecutionStarted: {
          target: "running",
        },
      },
    },
    running: {
      on: {
        ...stop,
        ApprovalRequested: {
          target: "waiting",
        },
      },
    },
    waiting: {
      on: {
        ...stop,
        ApprovalGranted: {
          target: "approved",
        },
      },
    },
    approved: {
      on: {
        ...stop,
        ExecutionSucceeded: {
          target: "succeeded",
        },
      },
    },
  },
});

/** Report mismatched event identities, nonincreasing sequences, or repeated event IDs. */
function invalidPosition(first, event, previous, seen) {
  /** The run or execution ID differs from the first event's. */
  function hasRunOrExecutionMismatch() {
    return event.runId !== first.runId || event.executionId !== first.executionId;
  }

  if (hasRunOrExecutionMismatch()) {
    return "identity";
  }

  /** The sequence fails to advance or the event ID repeats. */
  function isNonadvancingOrReusesId() {
    return event.sequence <= previous || seen.has(event.eventId);
  }

  if (isNonadvancingOrReusesId()) {
    return "order";
  }

  /** An event with an attempt ID mismatches the initial attempt, operation, or stage. */
  function hasMismatchedAttemptContext() {
    return (
      "attemptId" in event &&
      (event.attemptId !== first.attemptId ||
        event.operationId !== first.operationId ||
        event.stageId !== first.stageId)
    );
  }

  if (hasMismatchedAttemptContext()) {
    return "identity";
  }
}

/** Flag approval ID mismatches on grants or successes and candidate mismatches on successes. */
function invalidApproval(event, request) {
  /** The grant names a different approval ID than the request. */
  function grantMismatchesApprovalId() {
    return event._tag === "ApprovalGranted" && event.approvalId !== request.approvalId;
  }

  if (grantMismatchesApprovalId()) {
    return "approval";
  }

  /** The success event differs from the request in approval ID or candidate. */
  function successMismatchesApprovalOrCandidate() {
    return (
      event._tag === "ExecutionSucceeded" &&
      (event.approvalId !== request.approvalId || event.candidate !== request.candidate)
    );
  }

  if (successMismatchesApprovalOrCandidate()) {
    return "approval";
  }
}

/** Planning a transition must not schedule commands or publish an additional event. */
function expectPureTransition(step, commands, emissions) {
  assert.deepEqual(step.commands, commands);

  assert.deepEqual(step.emittedEvents, emissions);
}

/** Replay one transition without allowing the planner to schedule external work. */
function planWithoutEffects(snapshot, event) {
  const step = Effect.runSync(Machine.plan(machine, snapshot, event));

  expectPureTransition(step, [], []);

  return step;
}

/** A rejected transition must leave the entire input snapshot intact. */
function expectUnchangedSnapshot(observed, expected) {
  assert.deepEqual(observed, expected);
}

/** Classify a rejected transition only after checking that it leaves the snapshot intact. */
function rejectedTransition(snapshot, event, step) {
  expectUnchangedSnapshot(step.next, snapshot);

  if (["cancelled", "failed", "succeeded"].includes(snapshot.state.path)) {
    return "terminal";
  }

  return event._tag === "ExecutionStarted" ? "transition" : "approval";
}

/** Return the final state or rejection reason, verifying no commands or event emissions. */
function plan(history) {
  const [first] = history;
  if (first._tag !== "ExecutionStarted") {
    return "transition";
  }

  let snapshot = Effect.runSync(Machine.planInitial(machine)).state;
  let previous = 0;
  let request;

  const seen = new Set();

  for (const event of history) {
    const positionError = invalidPosition(first, event, previous, seen);
    if (positionError) {
      return positionError;
    }

    previous = event.sequence;

    seen.add(event.eventId);

    if (event._tag === "ApprovalRequested") {
      request = event;
    }

    const step = planWithoutEffects(snapshot, event);
    if (!step.microsteps.length) {
      return rejectedTransition(snapshot, event, step);
    }

    const approvalError = invalidApproval(event, request);
    if (approvalError) {
      return approvalError;
    }

    snapshot = step.next;
  }

  return snapshot.state.path;
}

/** Both replay implementations must reach the requested state or precise rejection reason. */
function expectReplayOutcome(observed, expected) {
  assert.equal(observed, expected);
}

/** Throw if decoding fails or either replay disagrees with the expected outcome. */
function compare(events, expected) {
  const history = Result.getOrThrow(decodeHistory(events));

  const result = replaySequential(history);

  expectReplayOutcome(Result.isSuccess(result) ? result.success : result.failure.reason, expected);

  const planned = plan(history);

  expectReplayOutcome(planned, expected);
}

const work = {
  stageId: "STAGE-build",
  attemptId: "ATTEMPT-1",
  operationId: "OP-1",
};

/** Build a version-one event with fixed identities and a sequence-derived event ID. */
const event = (_tag, sequence) => ({
  _tag,
  sequence,
  schemaVersion: 1,
  runId: "RUN-1",
  executionId: "EXEC-1",
  actorId: "ACTOR-owner",
  eventId: `EVENT-${sequence}`,
});

const start = {
  ...event("ExecutionStarted", 1),
  ...work,
  taskId: "TASK-a",
};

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

const grant = {
  ...event("ApprovalGranted", 3),
  approvalId,
};

const success = {
  ...event("ExecutionSucceeded", 4),
  ...work,
  approvalId,
  candidate,
  evidence: "report-a",
};

const cancel = {
  ...event("ExecutionCancelled", 4),
  reason: "cancel requested",
};

const prefix = [start, request, grant];

const cancelled = [...prefix, cancel];

const cases = [
  [prefix, "approved"],
  [[...prefix, success], "succeeded"],
  [
    [
      ...prefix,
      {
        ...event("ExecutionFailed", 4),
        reason: "checks",
      },
    ],
    "failed",
  ],
  [cancelled, "cancelled"],
  [
    [
      ...cancelled,
      {
        ...success,
        ...event("ExecutionSucceeded", 5),
      },
    ],
    "terminal",
  ],
  [
    [
      ...prefix,
      success,
      {
        ...cancel,
        ...event("ExecutionCancelled", 5),
      },
    ],
    "terminal",
  ],
  [[start, grant], "approval"],
  [
    [
      ...prefix,
      {
        ...grant,
        ...event("ApprovalGranted", 4),
      },
    ],
    "approval",
  ],
  [
    [
      ...prefix,
      {
        ...success,
        candidate: "revision-b",
      },
    ],
    "approval",
  ],
  [[...prefix, grant], "order"],
  [
    [
      ...prefix,
      {
        ...cancel,
        sequence: 2,
      },
    ],
    "order",
  ],
  [
    [
      start,
      {
        ...request,
        attemptId: "ATTEMPT-2",
      },
    ],
    "identity",
  ],
  [
    [
      start,
      {
        ...start,
        ...event("ExecutionStarted", 2),
      },
    ],
    "transition",
  ],
];

// Observations belong in a separate reconciliation log, never the domain journal.
const child = {
  operationId: work.operationId,
  sequence: 2,
  result: "artifact-a",
};

const observations = [
  child,
  child,
  {
    ...child,
    sequence: 1,
    result: "running",
  },
];

/** Preserve the original events and observations for comparison after restart. */
function initialJournal() {
  return {
    cases,
    observations,
  };
}

/** Parse the previously written journal without replaying the generating actions. */
function restoreJournal(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

/** An initial or reloaded journal must contain the same cases and child observations. */
function expectJournalContents(observed, expected) {
  assert.deepEqual(observed, expected);
}

/** Create the journal without overwriting, or reload and verify its contents on restart. */
function loadJournal(restart) {
  const file = "journal.json";

  if (!restart) {
    writeFileSync(file, JSON.stringify(initialJournal()), {
      flag: "wx",
    });
  }

  const input = restart ? restoreJournal(file) : initialJournal();

  expectJournalContents(input, initialJournal());

  return input;
}

/** Duplicate and stale observations must leave only the latest result for each child. */
function expectRetainedChildren(observed, expected) {
  assert.deepEqual(observed, expected);
}

/** Retain each operation's highest-sequence observation and verify cancellation after every observation. */
function checkReconciliation(input) {
  const reconciliation = new Map();

  /** Identify cases that expect cancellation as the replay outcome. */
  function expectsCancellation([, expected]) {
    return expected === "cancelled";
  }

  /** Select the first history whose expected outcome is cancellation. */
  function findCancelledHistory() {
    return input.cases.find(expectsCancellation);
  }

  const [cancelledHistory] = findCancelledHistory();

  for (const observation of input.observations) {
    const prior = reconciliation.get(observation.operationId);

    /** The operation has no observation or the incoming sequence exceeds the stored sequence. */
    function isFirstOrNewerObservation() {
      return !prior || prior.sequence < observation.sequence;
    }

    if (isFirstOrNewerObservation()) {
      reconciliation.set(observation.operationId, observation);
    }

    compare(cancelledHistory, "cancelled");

    expectRetainedChildren([...reconciliation.values()], [child]);
  }

  return reconciliation;
}

const restart = process.argv[2] === "restart";

const input = loadJournal(restart);

for (const [events, expected] of input.cases) {
  compare(events, expected);
}

const reconciliation = checkReconciliation(input);

console.log(
  restart ? "restart" : "initial",
  input.cases.length,
  "histories matched; cancelled; retained",
  [...reconciliation.values()],
);
