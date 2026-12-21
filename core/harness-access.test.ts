import { Schema as S } from "effect";
import { expect, test } from "vitest";
import { projectHarness } from "./composition.ts";
import { moveHarness, type Move } from "./harness-moves.ts";
import {
  HarnessPlan,
  HarnessTicket,
  type Attempt,
  type HarnessRun,
  type Verdict,
} from "./harness.ts";
import { StageId } from "./vocabulary.ts";

const now = 99;
const objectiveRevision = "a".repeat(40);
const route = {
  projectId: "PROJECT-a",
  runId: "RUN-b",
  executionId: "EXEC-c",
};

const leafSettings = {
  id: S.decodeUnknownSync(StageId)("STAGE-one"),
  parent: null,
  input: null,
  when: "always",
  failure: "block",
  units: 3,
  maxAttempts: 3,
};

const checkStage = {
  ...leafSettings,
  _tag: "check",
  rule: "check",
  grants: ["check"],
};

const tick: Move = {
  type: "tick",
};

/**
 * Decode a fresh single-leaf fixture before installing probes; invalid fixture data throws.
 * @param stage Leaf configuration to decode in the plan.
 * @param retries Global retry allowance, defaulting to two.
 * @returns A fresh run with no attempts or stop reason.
 */
function createRun(stage: unknown, retries = 2): HarnessRun {
  const ticket = S.decodeUnknownSync(HarnessTicket)({
    ...route,
    cursor: 1,
    digest: "c".repeat(64),
  });

  const plan = S.decodeUnknownSync(HarnessPlan)({
    ...route,
    schemaVersion: 1,
    objective: {
      revision: objectiveRevision,
      brief: "unit",
      selected: [],
    },
    bounds: {
      depth: 3,
      children: 5,
      concurrency: 1,
      timeoutMs: 100,
      retries,
    },
    stages: [stage],
  });

  return {
    ticket,
    plan,
    registration: "test",
    deadline: 100,
    progress: {
      stop: null,
      attempts: [],
    },
  };
}

/**
 * Apply a setup move and replace run progress only if the last attempt reaches the required phase.
 * @param run Fixture whose progress will be updated.
 * @param move Public move to apply at fixture time.
 * @param phase Required tag of the last attempt; missing progress or a phase mismatch throws.
 * @returns The last attempt from the committed progress.
 */
function commitSetupMove(run: HarnessRun, move: Move, phase: Attempt["_tag"]) {
  const progress = moveHarness(run, move, now);
  if (!progress) {
    throw new Error(`Fixture move ${move.type} returned no progress`);
  }

  const attempt = progress.attempts.at(-1);
  if (attempt?._tag !== phase) {
    throw new Error(`Fixture move ${move.type} did not reach ${phase}; got ${attempt?._tag}`);
  }

  run.progress = progress;

  return attempt;
}

/**
 * Reserve and finish a check through public moves, throwing if either setup step fails its guard.
 * @param run Fixture whose progress advances as each step succeeds.
 * @param reference Evidence recorded in the retry verdict.
 * @returns Nothing; the completed retry is stored in the run's progress.
 */
function completeRetry(run: HarnessRun, reference: string) {
  commitSetupMove(run, tick, "check");

  finishCheck(run, {
    status: "retry",
    reference,
  });
}

/**
 * Complete a reserved check, throwing if the public finish move does not reach done.
 * @param run Fixture whose progress is updated on success.
 * @param verdict Outcome to record for the reserved check.
 * @returns Nothing; the completed check is stored in the run's progress.
 */
function finishCheck(run: HarnessRun, verdict: Verdict) {
  commitSetupMove(
    run,
    {
      type: "finish",
      observation: "check completed",
      verdict,
    },
    "done",
  );
}

/**
 * Read a completed attempt, throwing when the selected entry is absent or not done.
 * @param run Fixture with the attempt history to inspect.
 * @param index History position, with negative values counting from the end.
 * @returns The stored completed attempt.
 */
function completedAttemptAt(run: HarnessRun, index: number) {
  const attempt = run.progress.attempts.at(index);
  if (attempt?._tag !== "done") {
    throw new Error(`Expected a completed fixture attempt at ${index}`);
  }

  return attempt;
}

/**
 * Retrieve a stored retry verdict without reading its reference.
 * @param run Fixture whose history must contain a completed retry at the selected position.
 * @param index History position, with negative values counting from the end.
 * @returns The stored verdict; throws if the attempt is not complete or lacks a retry verdict.
 */
function retryVerdictAt(run: HarnessRun, index: number) {
  const attempt = completedAttemptAt(run, index);

  const verdict = attempt.verdict;
  if (verdict?.status !== "retry") {
    throw new Error("Expected a fixture retry verdict");
  }

  return verdict;
}

// Synthetic accessors observe original evaluation order, not actual storage behavior.
/**
 * Create a getter that records evaluation and returns a fixed value.
 * @param reads Trace owned by the current scenario.
 * @param label Entry to append for every evaluation.
 * @param value Fixture value to return unchanged.
 * @returns Named getter for a property on a local fixture.
 */
function traceValue<T>(reads: string[], label: string, value: T) {
  /** Expose when this property is evaluated without changing its value. */
  function readValue() {
    reads.push(label);

    return value;
  }

  return readValue;
}

/**
 * Observe a property of a local fixture without changing its returned value.
 * @param target Fixture object to instrument.
 * @param key Property to replace with a recording getter.
 * @param reads Trace shared by probes in the current scenario.
 * @param label Event that identifies the property read.
 * @param value Original value, captured before any probes were installed.
 * @returns Nothing; the probe lives only on the scenario's own fixture.
 */
function installRetryReadOrderGetter<T extends object, K extends keyof T>(
  target: T,
  key: K,
  reads: string[],
  label: string,
  value: T[K],
) {
  const get = traceValue(reads, label, value);

  Object.defineProperty(target, key, {
    get,
  });
}

/**
 * Snapshot all older retry evidence so any past reference read is observable, even at the cap.
 * @param run Fixture containing only completed retry attempts.
 * @returns Past verdicts and their original references, oldest first and excluding the current one.
 */
function captureRetryReadOrderPast(run: HarnessRun) {
  const pastCount = run.progress.attempts.length - 1;
  const past = [];

  for (let index = 0; index < pastCount; index += 1) {
    const verdict = retryVerdictAt(run, index);

    past.push({
      verdict,
      reference: verdict.reference,
    });
  }

  return past;
}

/**
 * Install independent read probes on a completed retry fixture.
 * @param run Scenario-local fixture with setup moves already completed.
 * @returns Empty trace that subsequent fixture reads populate.
 */
function traceRetryReadOrder(run: HarnessRun) {
  // Capture every value first so installing one probe cannot trigger another.
  const { plan } = run;
  const { bounds } = plan;
  const { retries } = bounds;
  const current = completedAttemptAt(run, -1);
  const verdict = retryVerdictAt(run, -1);
  const reference = verdict.reference;
  const past = captureRetryReadOrderPast(run);

  const reads: string[] = [];

  // Even a bounds lookup on an already captured plan is observable.
  installRetryReadOrderGetter(run, "plan", reads, "plan", plan);
  installRetryReadOrderGetter(plan, "bounds", reads, "bounds", bounds);
  installRetryReadOrderGetter(bounds, "retries", reads, "retries", retries);

  installRetryReadOrderGetter(current, "verdict", reads, "verdict", verdict);
  installRetryReadOrderGetter(verdict, "reference", reads, "current ref", reference);

  for (const prior of past) {
    installRetryReadOrderGetter(prior.verdict, "reference", reads, "past ref", prior.reference);
  }

  return reads;
}

/** Independent oracle for a single projection of completed retry work. */
type RetryReadOrderExpectation = {
  /** Exact events in evaluation order; omitted events must not occur. */
  reads: readonly string[];

  /** Whether retry policy blocks or allows another attempt. */
  status:
    /** The cap or repeated evidence prevents another attempt. */
    | "failed"
    /** Distinct evidence and open budgets allow another attempt. */
    | "active";

  /** Completed attempts charged to the single check stage. */
  spent: number;

  /** Full next binding built from the fixture, or undefined if blocked. */
  next: unknown;
};

/** Verify the exact access order and retry decision without reading the instrumented run. */
function expectRetryReadOrder(
  reads: readonly string[],
  projection: ReturnType<typeof projectHarness>,
  expected: RetryReadOrderExpectation,
) {
  expect(reads).toStrictEqual(expected.reads);

  expect(projection.status).toBe(expected.status);
  expect(projection.spent).toBe(expected.spent);
  expect(projection.next).toStrictEqual(expected.next);
}

/** Reject another attempt at the local cap without comparing evidence or acquiring bounds. */
function retryReadOrderAtLocalCap() {
  // Leave the global budget open so it cannot account for this denial.
  const run = createRun(checkStage, 4);
  completeRetry(run, "evidence one");
  completeRetry(run, "evidence two");
  completeRetry(run, "evidence three");

  const reads = traceRetryReadOrder(run);

  const projection = projectHarness(run);

  expectRetryReadOrder(reads, projection, {
    reads: ["plan", "verdict"],
    status: "failed",
    spent: 3,
    next: undefined,
  });
}

/** Compare past evidence first and reject a repeat without acquiring bounds. */
function retryReadOrderWithRepeatedEvidence() {
  const run = createRun(checkStage, 4);
  completeRetry(run, "same evidence");
  completeRetry(run, "same evidence");

  const reads = traceRetryReadOrder(run);

  const projection = projectHarness(run);

  expectRetryReadOrder(reads, projection, {
    reads: ["plan", "verdict", "past ref", "current ref"],
    status: "failed",
    spent: 2,
    next: undefined,
  });
}

/** Read the global budget only after finding distinct evidence, then read the next feedback. */
function retryReadOrderWithDistinctEvidence() {
  const run = createRun(checkStage, 4);
  completeRetry(run, "evidence one");
  completeRetry(run, "evidence two");

  const reads = traceRetryReadOrder(run);

  const projection = projectHarness(run);

  expectRetryReadOrder(reads, projection, {
    reads: [
      "plan",
      "verdict",
      "past ref",
      "current ref",
      "plan",
      "bounds",
      "retries",
      "verdict",
      "current ref",
    ],
    status: "active",
    spent: 2,
    next: {
      stage: checkStage,
      input: null,
      number: 3,
      feedback: "evidence two",
    },
  });
}

test("checks the local retry cap without reading evidence or bounds", retryReadOrderAtLocalCap);
test("rejects repeated evidence before reading retry bounds", retryReadOrderWithRepeatedEvidence);
test(
  "reads retry bounds after distinct evidence and before feedback",
  retryReadOrderWithDistinctEvidence,
);
