import { createSecretKey } from "node:crypto";
import { Exit, Schema as S } from "effect";
import { expect, it } from "vitest";
import type { Progress } from "../core/guided.ts";
import { OperationId } from "../core/vocabulary.ts";
import { correlation, measurements, outcome } from "./signals.ts";
import { pseudonym } from "./trace-fixture.ts";

const key = createSecretKey("correlation-test-key", "utf8");

const session = "raw-session-7";

const workspacePath = "/private/raw-workspace";

const leaseIdentity = "c".repeat(64);

/**
 * Correlate one execution with distinct task, run and execution identifiers in a project.
 * @param projectId Project that scopes every pseudonym.
 * @returns Root pseudonyms and the step projection of the execution.
 */
function telemetry(projectId = "PROJECT-a") {
  return correlation(key, {
    projectId,
    taskId: "TASK-a",
    runId: "RUN-1",
    executionId: "EXEC-2",
  });
}

/**
 * Describe an attempt that is about to open a session on its leased workspace.
 * @param attempt Attempt number to record.
 * @returns Progress in the open phase.
 */
function opening(attempt: number) {
  return {
    _tag: "open",
    grant: S.decodeUnknownSync(OperationId)("OP-1"),
    attempt,
    lease: {
      path: workspacePath,
      generation: "0f8fad5b-d9cb-469f-a165-70867728950e",
      identity: leaseIdentity,
    },
  } satisfies Progress;
}

/**
 * Describe an observed remote session on a leased workspace.
 * @param attempt Attempt number to record.
 * @returns Progress in the observe phase.
 */
function observing(attempt: number): Progress {
  return {
    ...opening(attempt),
    _tag: "observe",
    session,
  };
}

/**
 * Describe an attempt whose captured revision awaits verification.
 * @param attempt Attempt number to record.
 * @returns Progress in the verify phase.
 */
function verifying(attempt: number): Progress {
  return {
    ...opening(attempt),
    _tag: "verify",
    session,
    reference: "output-1",
    revision: "d".repeat(64),
  };
}

it(
  "separates root pseudonyms of different kinds with identical identifiers",
  /** Equal identifier text must not link a project, task, run and execution. */
  function verifyDomainSeparation() {
    const { root } = correlation(key, {
      projectId: "same",
      taskId: "same",
      runId: "same",
      executionId: "same",
    });

    const distinct = new Set(Object.values(root)).size;

    expectDistinctPseudonyms(distinct, 4);
  },
);

/** Every root pseudonym differs from the others. */
function expectDistinctPseudonyms(observed: number, expected: number) {
  expect(observed).toBe(expected);
}

it.each([
  ["zero", 0],
  ["not a safe integer", Number.MAX_SAFE_INTEGER + 1],
])(
  "withholds the attempt and session when the attempt is %s",
  /** An unusable attempt leaves only the phase and the workspace pseudonym. */
  function verifyWithheldAttempt(_kind, attempt) {
    const tags = telemetry().step(observing(attempt));

    expectStepTags(tags, {
      phase: "observe",
      workspace: pseudonym,
    });
  },
);

it(
  "publishes the first attempt with its session pseudonym",
  /** Attempt one is the lowest value that can be reported. */
  function verifyPublishedAttempt() {
    const tags = telemetry().step(observing(1));

    expectStepTags(tags, {
      phase: "observe",
      workspace: pseudonym,
      attempt: 1,
      session: pseudonym,
    });
  },
);

it(
  "reports an unrecognized phase as unknown without its raw text",
  /** The bounded phase label never forwards a tag this version does not know. */
  function verifyUnknownPhase() {
    // Progress cannot type a future phase, so read it from JSON as a newer writer would store it.
    const future: Progress = JSON.parse('{"_tag":"rehearse"}');

    const tags = telemetry().step(future);

    expectStepTags(tags, {
      phase: "unknown",
    });
  },
);

it(
  "publishes only the phase for a succeeded run that still holds a lease to retire",
  /** A lease awaiting retirement is not active work, so it adds no workspace tag. */
  function verifyRetiredLeaseWithheld() {
    const finished: Progress = {
      _tag: "succeeded",
      revision: "d".repeat(64),
      evidence: "e".repeat(64),
      retire: opening(1).lease,
    };

    const tags = telemetry().step(finished);

    expectStepTags(tags, {
      phase: "succeeded",
    });
  },
);

/** Receive the tags that one step publishes. */
type StepTags = ReturnType<ReturnType<typeof telemetry>["step"]>;

/** The step publishes exactly these tags, with no extra keys. */
function expectStepTags(observed: StepTags, expected: StepTags) {
  expect(observed).toStrictEqual(expected);
}

it(
  "keeps the session, workspace path and lease identity out of step tags",
  /** Private values are pseudonymized or omitted, never forwarded. */
  function verifyPrivateValuesWithheld() {
    const serialized = JSON.stringify(telemetry().step(observing(1)));

    expectNoPrivateValues(publishedPrivateValues(serialized), []);
  },
);

/**
 * List the private values that telemetry tags disclose.
 * @param serialized Step tags as JSON text.
 * @returns The raw session, workspace path and lease identity that the text contains.
 */
function publishedPrivateValues(serialized: string) {
  /** The private value appears somewhere in the serialized tags. */
  function isPublished(value: string) {
    return serialized.includes(value);
  }

  return [session, workspacePath, leaseIdentity].filter(isPublished);
}

/** No private value reaches the telemetry tags. */
function expectNoPrivateValues(observed: readonly string[], expected: readonly string[]) {
  expect(observed).toStrictEqual(expected);
}

/**
 * List the pseudonyms that appear in both collections.
 * @param left Pseudonyms to look for.
 * @param right Pseudonyms to search.
 * @returns The values of the first collection that the second contains, in their order.
 */
function sharedPseudonyms(left: readonly string[], right: readonly string[]) {
  /** The other collection contains the same pseudonym. */
  function appearsInRight(value: string) {
    return right.includes(value);
  }

  return left.filter(appearsInRight);
}

it(
  "separates root pseudonyms of identical identifiers in two projects",
  /** Telemetry must not link work across projects that reuse identifier text. */
  function verifyProjectSeparation() {
    const first = telemetry("PROJECT-a").root;

    const second = telemetry("PROJECT-b").root;

    expectNoSharedPseudonyms(sharedPseudonyms(Object.values(first), Object.values(second)), []);
  },
);

/** The two projects have no root pseudonym in common. */
function expectNoSharedPseudonyms(observed: readonly string[], expected: readonly string[]) {
  expect(observed).toStrictEqual(expected);
}

it.each<[string, ReturnType<typeof outcome>, Parameters<typeof outcome>[0], Progress]>([
  [
    "a committed failure",
    "failed",
    undefined,
    {
      _tag: "failed",
      reason: "exhausted",
    },
  ],
  [
    "a committed cancellation",
    "cancelled",
    undefined,
    {
      _tag: "cancelled",
      late: null,
    },
  ],
  ["a higher attempt after verification", "retry", verifying(1), opening(2)],
  ["the same attempt after verification", "completed", verifying(1), opening(1)],
  ["a higher attempt after another phase", "completed", observing(1), opening(2)],
  ["a higher attempt without previous progress", "completed", undefined, opening(2)],
])(
  "reports %s as %s",
  /** Classify a successful operation from the progress before and after it. */
  function verifyOutcome(_transition, expected, before, after) {
    const exit = Exit.succeed({
      progress: after,
    });

    const reported = outcome(before, exit);

    expectOutcome(reported, expected);
  },
);

/** The classification equals the expected outcome label. */
function expectOutcome(observed: ReturnType<typeof outcome>, expected: ReturnType<typeof outcome>) {
  expect(observed).toBe(expected);
}

it(
  "keeps an earlier metric snapshot unchanged after another observation",
  /** A snapshot holds the totals at the time it was taken, not the live counters. */
  function verifySnapshotIsolation() {
    const metrics = measurements();

    metrics.record("step", "completed", 2);

    const earlier = metrics.snapshot();

    metrics.record("step", "completed", 3);

    const later = metrics.snapshot();

    expectMetrics(earlier, [
      {
        operation: "step",
        outcome: "completed",
        count: 1,
        durationMs: 2,
      },
    ]);

    expectMetrics(later, [
      {
        operation: "step",
        outcome: "completed",
        count: 2,
        durationMs: 5,
      },
    ]);
  },
);

it(
  "keeps one metric entry for each pair of operation and outcome",
  /** Neither a shared operation nor a shared outcome merges two series. */
  function verifyMetricGrouping() {
    const metrics = measurements();

    metrics.record("step", "completed", 2);

    metrics.record("step", "failed", 3);

    metrics.record("run", "completed", 5);

    expectMetrics(metrics.snapshot(), [
      {
        operation: "step",
        outcome: "completed",
        count: 1,
        durationMs: 2,
      },
      {
        operation: "step",
        outcome: "failed",
        count: 1,
        durationMs: 3,
      },
      {
        operation: "run",
        outcome: "completed",
        count: 1,
        durationMs: 5,
      },
    ]);
  },
);

/** The snapshot holds exactly these metric entries. */
function expectMetrics(
  observed: ReturnType<ReturnType<typeof measurements>["snapshot"]>,
  expected: ReturnType<ReturnType<typeof measurements>["snapshot"]>,
) {
  expect(observed).toStrictEqual(expected);
}
