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

/** Unequal local caps for the same check stage. */
type UnequalRetryLimits = {
  /** Maximum attempt units available to the leaf. */
  readonly units: number;

  /** Independent ceiling on the number of leaf attempts. */
  readonly maxAttempts: number;
};

/** Projection oracle that also distinguishes attempts from global corrections. */
type RetryLimitExpectation = RetryReadOrderExpectation & {
  /** Corrections already spent globally; the initial attempt does not count. */
  readonly retries: number;
};

const unequalRetryLimits: readonly UnequalRetryLimits[] = [
  {
    units: 2,
    maxAttempts: 4,
  },
  {
    units: 4,
    maxAttempts: 2,
  },
];

const openGlobalRetryAllowance = 4;
const initialLimitEvidence = "initial check evidence";
const correctedLimitEvidence = "corrected check evidence";

/** Offers attempt two when neither unequal local cap is reached. */
function allowsRetryBelowUnequalLocalLimits(limits: UnequalRetryLimits) {
  const stage = {
    ...checkStage,
    ...limits,
  };
  const run = createRun(stage, openGlobalRetryAllowance);
  completeRetry(run, initialLimitEvidence);

  const reads = traceRetryReadOrder(run);

  const projection = projectHarness(run);

  expectRetryLimitDecision(reads, projection, {
    reads: ["plan", "verdict", "plan", "bounds", "retries", "verdict", "current ref"],
    status: "active",
    spent: 1,
    retries: 0,
    next: {
      stage,
      input: null,
      number: 2,
      feedback: initialLimitEvidence,
    },
  });
}

/** Stops at the smaller local cap without comparing distinct evidence or reading global bounds. */
function stopsRetryAtUnequalLocalLimit(limits: UnequalRetryLimits) {
  const stage = {
    ...checkStage,
    ...limits,
  };
  const run = createRun(stage, openGlobalRetryAllowance);
  completeRetry(run, initialLimitEvidence);
  completeRetry(run, correctedLimitEvidence);

  const reads = traceRetryReadOrder(run);

  const projection = projectHarness(run);

  expectRetryLimitDecision(reads, projection, {
    reads: ["plan", "verdict"],
    status: "failed",
    spent: 2,
    retries: 1,
    next: undefined,
  });
}

/** One side of the global boundary with both local caps open. */
type GlobalRetryLimitCase = {
  /** Number of corrections the run may spend after its initial attempt. */
  readonly allowance: number;

  /** Independent outcome and exact trace after two completed attempts. */
  readonly expected: RetryLimitExpectation;
};

const globalRetryBoundaryStage = {
  ...checkStage,
  units: 4,
  maxAttempts: 4,
};

const globalRetryLimitCases: readonly GlobalRetryLimitCase[] = [
  {
    allowance: 2,
    expected: {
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
      retries: 1,
      next: {
        stage: globalRetryBoundaryStage,
        input: null,
        number: 3,
        feedback: correctedLimitEvidence,
      },
    },
  },
  {
    allowance: 1,
    expected: {
      reads: ["plan", "verdict", "past ref", "current ref", "plan", "bounds", "retries"],
      status: "failed",
      spent: 2,
      retries: 1,
      next: undefined,
    },
  },
];

/** Distinguishes one correction below the global allowance from one at exhaustion. */
function projectsRetryAtGlobalBoundary({ allowance, expected }: GlobalRetryLimitCase) {
  const run = createRun(globalRetryBoundaryStage, allowance);
  completeRetry(run, initialLimitEvidence);
  completeRetry(run, correctedLimitEvidence);

  const reads = traceRetryReadOrder(run);

  const projection = projectHarness(run);

  expectRetryLimitDecision(reads, projection, expected);
}

/**
 * Check retry eligibility and accounting before verifying the complete projection trace.
 * @param reads Events from the single projection under test.
 * @param projection Observed decision, spending, and next binding.
 * @param expected Contract-derived outcome and exact access order.
 * @returns Nothing; throws on the first mismatch.
 */
function expectRetryLimitDecision(
  reads: readonly string[],
  projection: ReturnType<typeof projectHarness>,
  expected: RetryLimitExpectation,
) {
  // Report a wrong decision directly even if it also changes the read trace.
  expect(projection.status).toBe(expected.status);
  expect(projection.retries).toBe(expected.retries);

  expectRetryReadOrder(reads, projection, expected);
}

test.each(unequalRetryLimits)(
  "offers attempt 2 below local limits of $units units and $maxAttempts attempts",
  allowsRetryBelowUnequalLocalLimits,
);
test.each(unequalRetryLimits)(
  "stops after two attempts with $units units and $maxAttempts max attempts",
  stopsRetryAtUnequalLocalLimit,
);
test.each(globalRetryLimitCases)(
  "projects $expected.status after one correction with a global allowance of $allowance",
  projectsRetryAtGlobalBoundary,
);

const guard93EvidenceX = "guard evidence x";
const guard93EvidenceY = "guard evidence y";

/**
 * Trace the initial plan lookup and any subsequent bounds or retry-limit reads.
 * @param run Fresh fixture after all setup moves.
 * @param reads Trace owned by this scenario.
 * @returns Nothing; the getters retain their original values.
 */
function guard93ObserveBudgetReads(run: HarnessRun, reads: string[]) {
  const { plan } = run;
  const { bounds } = plan;
  const { retries } = bounds;

  // Unlike traceRetryReadOrder, these probes work with a null verdict and leave operand instrumentation to the caller.
  installRetryReadOrderGetter(run, "plan", reads, "plan", plan);
  installRetryReadOrderGetter(plan, "bounds", reads, "bounds", bounds);
  installRetryReadOrderGetter(bounds, "retries", reads, "retries", retries);
}

/**
 * Complete three attempts with retry verdicts, charging two retries without exhausting any cap.
 * @param first Reference stored on the oldest completed attempt.
 * @param second Reference stored on the next completed attempt.
 * @returns A fresh check run whose current attempt records X.
 */
function guard93CompleteThreeAttempts(first: string, second: string) {
  const run = createRun(globalRetryBoundaryStage, openGlobalRetryAllowance);

  completeRetry(run, first);
  completeRetry(run, second);
  completeRetry(run, guard93EvidenceX);

  return run;
}

/** Fault behavior for a single reference read. */
type Guard93ReferenceFault =
  /** Throw this exact error when the read occurs. */
  | Error
  /** Return the stored reference normally. */
  | undefined;

/** Optional scenario-owned faults keyed by the exact reference read on which they occur. */
type Guard93ReferenceFaults = Readonly<Record<string, Guard93ReferenceFault>>;

/**
 * Record a comparison operand, optionally failing with the original fault.
 * @param reads Trace owned by this scenario.
 * @param event Operand label identifying the read.
 * @param value Original reference from the completed verdict.
 * @param faults Errors to throw at specific read events.
 * @returns The original reference when the event is not configured to throw.
 */
function guard93ReadReference(
  reads: string[],
  event: string,
  value: string,
  faults: Guard93ReferenceFaults,
) {
  reads.push(event);

  const fault = faults[event];
  if (fault) {
    throw fault;
  }

  return value;
}

/**
 * Observe the stored operands, distinguishing each earlier verdict from each current read.
 * @param run Fixture with three attempts completed with retry verdicts, budget probes installed,
 * and no operand probes yet.
 * @param reads Trace owned by this scenario.
 * @param faults Errors to throw at specific reference reads; defaults to no faults.
 * @returns Nothing; projection is the first consumer of the installed getters.
 */
function guard93ObserveReferences(
  run: HarnessRun,
  reads: string[],
  faults: Guard93ReferenceFaults = {},
) {
  const current = completedAttemptAt(run, -1);
  const verdict = retryVerdictAt(run, -1);
  const originalReference = verdict.reference;

  let currentReads = 0;

  /** Expose repeated evaluations of the current reference without changing its value. */
  function readCurrentReference(): Verdict["reference"] {
    // now1 is the first read, not a history index; counting reads exposes caching or extra reads.
    currentReads += 1;

    return guard93ReadReference(reads, `now${currentReads}`, originalReference, faults);
  }

  guard93ObservePastReferences(run, reads, faults);

  installRetryReadOrderGetter(current, "verdict", reads, "verdict", verdict);
  installRetryReadOrderGetter(current, "feedback", reads, "feedback", current.feedback);
  Object.defineProperty(verdict, "reference", {
    get: readCurrentReference,
  });
}

/**
 * Observe all older operands, including ones a short-circuited scan must not touch.
 * @param run Fresh fixture with completed retry attempts.
 * @param reads Trace owned by this scenario.
 * @param faults Errors to throw at specific reference reads.
 * @returns Nothing; each past verdict receives its own getter.
 */
function guard93ObservePastReferences(
  run: HarnessRun,
  reads: string[],
  faults: Guard93ReferenceFaults,
) {
  const past = captureRetryReadOrderPast(run);

  // past0 is the first history entry; its zero-based index stays fixed even on repeat reads.
  for (const [index, { verdict, reference }] of past.entries()) {
    /** Identify this older operand even if projection reads it more than once. */
    function readPastReference(): Verdict["reference"] {
      return guard93ReadReference(reads, `past${index}`, reference, faults);
    }

    Object.defineProperty(verdict, "reference", {
      get: readPastReference,
    });
  }
}

/** Stop on the first repeated reference even though another comparison is available. */
function guard93StopsAtFirstMatch() {
  const run = guard93CompleteThreeAttempts(guard93EvidenceX, guard93EvidenceY);

  const reads: string[] = [];
  guard93ObserveBudgetReads(run, reads);
  guard93ObserveReferences(run, reads);

  const projection = projectHarness(run);

  expectRetryLimitDecision(reads, projection, {
    reads: ["plan", "verdict", "past0", "now1"],
    status: "failed",
    spent: 3,
    retries: 2,
    next: undefined,
  });
}

/** Read the second pair only when the first pair differs. */
function guard93ContinuesAfterMismatch() {
  const run = guard93CompleteThreeAttempts(guard93EvidenceY, guard93EvidenceX);

  const reads: string[] = [];
  guard93ObserveBudgetReads(run, reads);
  guard93ObserveReferences(run, reads);

  const projection = projectHarness(run);

  expectRetryLimitDecision(reads, projection, {
    reads: ["plan", "verdict", "past0", "now1", "past1", "now2"],
    status: "failed",
    spent: 3,
    retries: 2,
    next: undefined,
  });
}

test("stops the evidence scan at the first matching pair", guard93StopsAtFirstMatch);

test("compares the second evidence pair after a first mismatch", guard93ContinuesAfterMismatch);

/** Independent status oracle for a completed attempt with no verdict. */
type Guard93NullVerdictCase = {
  /** Stop recorded on the attempt, not on the enclosing progress. */
  readonly stopped: ReturnType<typeof completedAttemptAt>["stopped"];

  /** Terminal projection status with no verdict. */
  readonly expectedStatus:
    /** The attempt ended without a verdict or an explicit stop. */
    | "failed"
    /** The completed attempt recorded a timeout. */
    | "timeout"
    /** The completed attempt recorded cancellation. */
    | "cancelled";
};

const guard93NullVerdictCases: readonly Guard93NullVerdictCase[] = [
  {
    stopped: null,
    expectedStatus: "failed",
  },
  {
    stopped: "timeout",
    expectedStatus: "timeout",
  },
  {
    stopped: "cancelled",
    expectedStatus: "cancelled",
  },
];

/** Independent projection oracle for a completed attempt with no verdict. */
type Guard93NullVerdictExpectation = {
  /** Exact sequence including the initial plan lookup and verdict, but no feedback, bounds or retries. */
  readonly reads: readonly string[];

  /** Terminal outcome determined by the completed attempt's stop. */
  readonly status: Guard93NullVerdictCase["expectedStatus"];

  /** Completed attempt units spent on the check stage. */
  readonly spent: number;

  /** Global corrections charged, excluding the initial attempt. */
  readonly retries: number;

  /** A terminal projection offers no next binding. */
  readonly next: undefined;
};

/** Verify terminal accounting and allow the initial plan lookup but no feedback, bounds or retries. */
function expectGuard93NullVerdict(
  reads: readonly string[],
  projection: ReturnType<typeof projectHarness>,
  expected: Guard93NullVerdictExpectation,
) {
  expect(projection.status).toBe(expected.status);
  expect(projection.spent).toBe(expected.spent);
  expect(projection.retries).toBe(expected.retries);
  expect(projection.next).toBe(expected.next);

  expect(reads).toStrictEqual(expected.reads);
}

/** Derive a terminal status from the completed attempt alone when its verdict is absent. */
function guard93ProjectsNullVerdict({ stopped, expectedStatus }: Guard93NullVerdictCase) {
  const run = createRun(checkStage, openGlobalRetryAllowance);

  commitSetupMove(run, tick, "check");

  commitSetupMove(
    run,
    {
      type: "finish",
      observation: "no conclusive evidence",
      verdict: null,
    },
    "done",
  );

  // Change only the done attempt so an enclosing stop cannot mask an incorrect leaf outcome.
  const done = {
    ...completedAttemptAt(run, -1),
    stopped,
  };
  run.progress = {
    ...run.progress,
    attempts: [done],
  };

  const reads: string[] = [];
  guard93ObserveBudgetReads(run, reads);
  installRetryReadOrderGetter(done, "verdict", reads, "verdict", done.verdict);
  installRetryReadOrderGetter(done, "feedback", reads, "feedback", done.feedback);

  const projection = projectHarness(run);

  expectGuard93NullVerdict(reads, projection, {
    reads: ["plan", "verdict"],
    status: expectedStatus,
    spent: 1,
    retries: 0,
    next: undefined,
  });
}

test.each(guard93NullVerdictCases)(
  "projects $expectedStatus with a null verdict and attempt stop $stopped",
  guard93ProjectsNullVerdict,
);

/** Independent failure oracle for one operand evaluation. */
type Guard93ComparisonFaultCase = {
  /** Exact operand read that must throw. */
  readonly operand:
    /** The oldest stored reference, before reading its current counterpart. */
    | "past0"
    /** The current reference in the first comparison. */
    | "now1"
    /** The current reference after the first comparison differs. */
    | "now2";

  /** Complete read trace through the thrown error, with no trailing events. */
  readonly expectedReads: readonly string[];
};

const guard93ComparisonFaultCases: readonly Guard93ComparisonFaultCase[] = [
  {
    operand: "past0",
    expectedReads: ["plan", "verdict", "past0"],
  },
  {
    operand: "now1",
    expectedReads: ["plan", "verdict", "past0", "now1"],
  },
  {
    operand: "now2",
    expectedReads: ["plan", "verdict", "past0", "now1", "past1", "now2"],
  },
];

/**
 * Capture the thrown value from one synchronous action without changing its identity.
 * @param action Synchronous operation to execute exactly once.
 * @returns The original thrown value, or undefined if the action returned normally.
 */
function guard93CaptureThrownValue(action: () => void): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }

  return undefined;
}

/** Verify the exact read sequence through the failure and the original sentinel identity. */
function expectGuard93ReadAbort(
  reads: readonly string[],
  failure: unknown,
  expectedReads: readonly string[],
  sentinel: Error,
) {
  expect(reads).toStrictEqual(expectedReads);
  expect(failure).toBe(sentinel);
}

/** Propagate a reference failure at its original place in the comparison scan. */
function guard93PropagatesOperandError({ operand, expectedReads }: Guard93ComparisonFaultCase) {
  // A first-pair mismatch makes the second current read reachable.
  const run = guard93CompleteThreeAttempts(guard93EvidenceY, guard93EvidenceX);

  const reads: string[] = [];
  const sentinel = new Error(`reference read failed at ${operand}`);

  guard93ObserveBudgetReads(run, reads);
  guard93ObserveReferences(run, reads, {
    [operand]: sentinel,
  });

  /** Project the instrumented history once to observe the failing comparison operand. */
  function projectWithOperandFault() {
    projectHarness(run);
  }

  const failure = guard93CaptureThrownValue(projectWithOperandFault);

  expectGuard93ReadAbort(reads, failure, expectedReads, sentinel);
}

test.each(guard93ComparisonFaultCases)(
  "aborts the comparison scan at a throwing $operand reference",
  guard93PropagatesOperandError,
);

/** An attachment command whose session can be observed independently of its type. */
type Guard93Attachment = Extract<Move, Record<"type", "attached">>;

/** Create a fresh agent run and reserve its first attempt in the open phase before the deadline. */
function guard93ReserveAgentWork() {
  const run = createRun({
    ...leafSettings,
    _tag: "agent",
    instructions: "locate the guard session",
    grants: ["loadSession", "dispatch", "observe", "requestCancellation"],
  });

  commitSetupMove(run, tick, "open");

  return run;
}

/**
 * Retrieve the reserved agent attempt without touching probed fields.
 * @param run Attachment fixture whose tick has already reserved work.
 * @returns The reserved attempt; throws if absent.
 */
function guard93ReservedWork(run: HarnessRun) {
  const work = run.progress.attempts.at(-1);
  if (!work) {
    throw new Error("Expected reserved agent work");
  }

  return work;
}

/**
 * Install work and command probes on fresh, in-memory attachment inputs.
 * @param work Reserved agent attempt, before any work probes.
 * @param reads Trace owned by this scenario.
 * @param sentinel Exact error to throw on a session read.
 * @returns Typed synthetic attachment command; not a persisted record.
 */
function guard93ProbeAttachment(
  work: Attempt,
  reads: string[],
  sentinel: Error,
): Guard93Attachment {
  installRetryReadOrderGetter(work, "operationId", reads, "operationId", work.operationId);
  installRetryReadOrderGetter(work, "feedback", reads, "feedback", work.feedback);

  return {
    type: "attached",
    /** Record the attempted session read before throwing the original error. */
    get session(): string {
      reads.push("session");

      throw sentinel;
    },
  };
}

/**
 * Freeze the attachment inputs after probe installation to reject writes without reading probes.
 * @param run Agent fixture with exclusively local plan, ticket and pending work.
 * @param move Synthetic attachment command owned by this scenario.
 * @returns Nothing; the original inputs remain in place.
 */
function guard93FreezeAttachmentInputs(run: HarnessRun, move: Guard93Attachment) {
  const { plan, progress, ticket } = run;
  const stage = plan.stages[0];

  // This fresh, single-leaf fixture has one attempt and no nested input artifact.
  Object.freeze(stage.grants);
  Object.freeze(stage);
  Object.freeze(plan.stages);
  Object.freeze(plan.bounds);
  Object.freeze(plan.objective.selected);
  Object.freeze(plan.objective);
  Object.freeze(plan);
  Object.freeze(ticket);

  Object.freeze(guard93ReservedWork(run));
  Object.freeze(progress.attempts);
  Object.freeze(progress);
  Object.freeze(run);
  Object.freeze(move);
}

/**
 * Observe input identities and plain values without executing any of the getters.
 * @param run Attachment input run.
 * @param move Attachment input command.
 * @returns References and a getter-free snapshot of the guarded inputs.
 */
function guard93CaptureAttachmentInputs(run: HarnessRun, move: Guard93Attachment) {
  const { plan, progress, ticket } = run;
  const work = guard93ReservedWork(run);

  return {
    plan,
    ticket,
    progress,
    attempts: progress.attempts,
    work,
    values: {
      deadline: run.deadline,
      registration: run.registration,
      stop: progress.stop,
      attemptCount: progress.attempts.length,
      phase: work._tag,
      stageId: work.stageId,
      number: work.number,
      input: work.input,
      moveType: move.type,
      operationId: Object.getOwnPropertyDescriptor(work, "operationId"),
      feedback: Object.getOwnPropertyDescriptor(work, "feedback"),
      session: Object.getOwnPropertyDescriptor(move, "session"),
    },
  };
}

/** Verify unchanged identity and values without deep-comparing instrumented objects. */
function expectGuard93UnchangedAttachmentInputs(
  observed: ReturnType<typeof guard93CaptureAttachmentInputs>,
  expected: ReturnType<typeof guard93CaptureAttachmentInputs>,
) {
  expect(observed.plan).toBe(expected.plan);
  expect(observed.ticket).toBe(expected.ticket);
  expect(observed.progress).toBe(expected.progress);
  expect(observed.attempts).toBe(expected.attempts);
  expect(observed.work).toBe(expected.work);
  expect(observed.values).toStrictEqual(expected.values);
}

/** Preserve work-read order and input state when a valid attachment cannot read its session. */
function guard93ReadsWorkBeforeSession() {
  const run = guard93ReserveAgentWork();

  const work = commitSetupMove(
    run,
    {
      type: "opening",
    },
    "locate",
  );

  const reads: string[] = [];
  const sentinel = new Error("valid attachment session read failed");
  const move = guard93ProbeAttachment(work, reads, sentinel);

  guard93FreezeAttachmentInputs(run, move);

  const original = guard93CaptureAttachmentInputs(run, move);

  /** Attempt the locate-phase attachment once with the throwing session getter. */
  function attachWithSessionFault() {
    moveHarness(run, move, now);
  }

  const failure = guard93CaptureThrownValue(attachWithSessionFault);

  const observed = guard93CaptureAttachmentInputs(run, move);

  expectGuard93ReadAbort(reads, failure, ["operationId", "feedback", "session"], sentinel);
  expectGuard93UnchangedAttachmentInputs(observed, original);
}

/** Verify phase rejection without any work copying or session evaluation. */
function expectGuard93AttachmentRejected(
  reads: readonly string[],
  result: ReturnType<typeof moveHarness>,
  expectedReads: readonly string[],
  expectedResult: undefined,
) {
  expect(reads).toStrictEqual(expectedReads);
  expect(result).toBe(expectedResult);
}

/** Reject an attachment while work is still open, without consuming the session. */
function guard93RejectsAttachmentWhileOpen() {
  const run = guard93ReserveAgentWork();

  const work = guard93ReservedWork(run);

  const reads: string[] = [];
  const sentinel = new Error("invalid attachment must not read session");
  const move = guard93ProbeAttachment(work, reads, sentinel);

  guard93FreezeAttachmentInputs(run, move);

  const original = guard93CaptureAttachmentInputs(run, move);

  const result = moveHarness(run, move, now);

  const observed = guard93CaptureAttachmentInputs(run, move);

  expectGuard93AttachmentRejected(reads, result, [], undefined);
  expectGuard93UnchangedAttachmentInputs(observed, original);
}

test(
  "reads locate work before propagating a throwing attachment session",
  guard93ReadsWorkBeforeSession,
);
test(
  "rejects attachment on open work without reading its session",
  guard93RejectsAttachmentWhileOpen,
);

/**
 * Build a fresh run with three distinct retry verdicts and headroom below both retry limits.
 * @returns The populated fixture; throws if fixture decoding or a setup move fails.
 */
function createRetryComparisonRun() {
  return guard93CompleteThreeAttempts("first past evidence", "second past evidence");
}

/**
 * Install synthetic getters to trace comparison operands and any unexpected bounds read.
 * @param run Fixture with three completed retry verdicts; throws during setup if one is missing.
 * @param reads Trace owned by the current scenario.
 * @param readLaterCurrentReference Supplies the current reference from the second read onward and may throw.
 * @returns Nothing; the probes stay installed on the scenario's own fixture.
 */
function traceRetryComparisons(
  run: HarnessRun,
  reads: string[],
  readLaterCurrentReference: () => Verdict["reference"],
) {
  const bounds = run.plan.bounds;
  const current = retryVerdictAt(run, 2);

  // Capture the fixture's fresh reference before any probes can log setup reads.
  const freshCurrentReference = current.reference;

  let currentReads = 0;

  /** Supply fresh evidence on the first read and defer later reads to the scenario. */
  function readCurrentReference() {
    currentReads += 1;
    reads.push(`now${currentReads}`);

    // The first comparison misses on purpose, so the scan reaches a second read of this getter.
    return currentReads === 1 ? freshCurrentReference : readLaterCurrentReference();
  }

  guard93ObservePastReferences(run, reads, {});

  Object.defineProperty(current, "reference", {
    get: readCurrentReference,
  });

  installRetryReadOrderGetter(run.plan, "bounds", reads, "bounds", bounds);
}

/** A match on the second comparison blocks the retry before the budget is read. */
function rereadsCurrentReferenceAfterEachPastReference() {
  const run = createRetryComparisonRun();
  const reads: string[] = [];

  // Capture the match target before its getter could add a past1 event to the trace.
  const secondPastReference = retryVerdictAt(run, 1).reference;

  /** Supply the second past verdict's reference when current evidence is re-read. */
  function readSecondCurrentReference() {
    return secondPastReference;
  }

  traceRetryComparisons(run, reads, readSecondCurrentReference);

  const projection = projectHarness(run);

  expectRetryLimitDecision(reads, projection, {
    reads: ["past0", "now1", "past1", "now2"],
    status: "failed",
    spent: 3,
    retries: 2,
    next: undefined,
  });
}

/** Propagate a failed second current read without redoing the comparison. */
function propagatesSecondCurrentReferenceError() {
  const run = createRetryComparisonRun();
  const reads: string[] = [];
  const sentinel = new Error("Second current reference is unavailable");

  /** Fail on the second current reference read with a distinct error object. */
  function readSecondCurrentReference(): never {
    throw sentinel;
  }

  /** Project the instrumented run so the caller can capture the original thrown value. */
  function projectRetryComparison() {
    projectHarness(run);
  }

  traceRetryComparisons(run, reads, readSecondCurrentReference);

  const failure = guard93CaptureThrownValue(projectRetryComparison);

  expectGuard93ReadAbort(reads, failure, ["past0", "now1", "past1", "now2"], sentinel);
}

test(
  "reads each past reference before re-reading the current one",
  rereadsCurrentReferenceAfterEachPastReference,
);
test(
  "propagates the second current reference error without repeating the comparison",
  propagatesSecondCurrentReferenceError,
);
