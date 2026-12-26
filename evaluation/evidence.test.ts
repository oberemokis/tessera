import { Result } from "effect";
import { expect, it } from "vitest";
import {
  evaluate,
  evaluateImports,
  type ImportedOutput,
  type StartedCheck,
  type StartedOperation,
  type UsedCheck,
} from "./evidence.ts";

/** Observe the first criterion evaluated for this trial. */
type TrialStatus =
  /** Verdict derived from the submitted records. */
  | ReturnType<typeof assess>["verdicts"][number]["status"]
  /** Evaluation produced no verdict for the criterion. */
  | undefined;

const candidate = {
  project: "project",
  revision: "snapshot-4",
  inputs: "a".repeat(64),
};

const report = {
  ownerId: "ACTOR-ci",
  digest: "b".repeat(64),
};

const tests = {
  id: "tests",
  tool: "vitest",
  trials: ["unit"],
  metric: null,
};

const run = {
  candidate,
  criterion: "tests",
  tool: "vitest",
  trial: "unit",
  observation: "run-1",
  source: "fresh",
  command: ["vitest", "run"],
  operation: "completed",
  check: "passed",
  failures: [],
  measurement: null,
  report,
};

/** Evaluate records for the fixed candidate, defaulting to the test criterion and verified report. */
function assess(records: unknown[], criteria: unknown[] = [tests], verified: unknown[] = [report]) {
  return evaluate({
    candidate,
    criteria,
    verified,
    records,
  });
}

it(
  "preserves nested failure paths and evaluates unaffected criteria independently",
  /** Preserve the nested failure path while evaluating tests and lint independently. */
  function isolateNestedFailures() {
    const failure = {
      path: ["collect", "read"],
      required: true,
      code: "Unavailable",
    };

    const partial = {
      ...run,
      failures: [failure],
    };

    const lint = {
      ...tests,
      id: "lint",
      tool: "oxlint",
    };

    const clean = {
      ...run,
      criterion: "lint",
      tool: "oxlint",
      observation: "lint-1",
      command: ["oxlint"],
    };

    const result = assess([partial, clean], [tests, lint]);

    /** Return the status assigned to this criterion. */
    function verdictStatus(v: NonNullable<typeof result.verdicts>[number]) {
      return v.status;
    }

    /** Return verdict statuses in evaluation order. */
    function recordedVerdicts() {
      return result.verdicts.map(verdictStatus);
    }

    expectOnlyLintPasses(recordedVerdicts(), ["inconclusive", "passed"]);

    expectNestedFailurePreserved(result.records[0], partial);
  },
);

/** The nested failure leaves tests inconclusive while lint passes. */
function expectOnlyLintPasses(observed: unknown, expected: readonly string[]) {
  expect(observed).toEqual(expected);
}

/** The first record retains the entire observation, including its nested failure path. */
function expectNestedFailurePreserved(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

it.each([
  ["completed", "failed", "failed"],
  ["completed", "skipped", "skipped"],
  ["completed", "inconclusive", "inconclusive"],
  ["failed", "passed", "inconclusive"],
])(
  "distinguishes operation %s from check %s",
  /** Separate the operation's completion status from the check's reported outcome. */
  function distinguishExecutionFromCheck(operation, check, status) {
    expectTrialStatus(
      assess([
        {
          ...run,
          operation,
          check,
        },
      ]).verdicts[0]?.status,
      status,
    );
  },
);

/**
 * Check the reported verdict for a single trial.
 * @param observed - Trial verdict status.
 * @param expected - Required trial status.
 * @returns Nothing; a mismatch fails the test.
 */
function expectTrialStatus(observed: TrialStatus, expected: string) {
  expect(observed).toBe(expected);
}

it(
  "never hides a failed test behind a passing retry",
  /** A passing retry cannot erase an earlier test failure. */
  function retainFailureAfterRetry() {
    const failed = {
      ...run,
      check: "failed",
      observation: "previous",
    };

    expectTrialStatus(assess([failed, run]).verdicts[0]?.status, "failed");
  },
);

it(
  "requires a verified owner and digest even with a model claim",
  /** A model claim cannot replace evidence with a verified report owner and digest. */
  function requireVerifiedReportIdentity() {
    const claim = {
      ...run,
      source: "model",
    };

    for (const records of [
      [claim],
      [
        {
          ...run,
          report: null,
        },
      ],
      [],
    ]) {
      expectTrialStatus(assess(records).verdicts[0]?.status, "inconclusive");
    }

    for (const refs of [
      [],
      [
        {
          ...report,
          ownerId: "ACTOR-other",
        },
      ],
      [
        {
          ...report,
          digest: "c".repeat(64),
        },
      ],
    ]) {
      expectTrialStatus(assess([run], [tests], refs).verdicts[0]?.status, "inconclusive");
    }
  },
);

it(
  "invalidates observations on candidate or tool changes",
  /** Changes to the candidate or tool invalidate earlier observations. */
  function invalidateMismatchedObservations() {
    for (const changed of [
      {
        revision: "snapshot-5",
      },
      {
        inputs: "0".repeat(64),
      },
      {
        project: "other",
      },
    ]) {
      const stale = {
        ...run,
        candidate: {
          ...candidate,
          ...changed,
        },
      };

      expectTrialStatus(assess([stale]).verdicts[0]?.status, "inconclusive");
    }

    expectTrialStatus(
      assess([
        {
          ...run,
          tool: "echo",
        },
      ]).verdicts[0]?.status,
      "inconclusive",
    );
  },
);

const speed = {
  ...tests,
  trials: ["one", "two"],
  metric: "latency-ms",
};

const first = {
  ...run,
  trial: "one",
  measurement: {
    metric: "latency-ms",
    value: 12,
  },
};

const second = {
  ...first,
  trial: "two",
  observation: "run-2",
};

it(
  "replays stored observations without counting retries or cache hits as new trials",
  /** Replaying stored observations preserves trial coverage without counting retries or cache hits as new trials. */
  function replayStoredObservations() {
    const saved = JSON.stringify(assess([first], [speed]).records);

    const recovered: unknown[] = JSON.parse(saved);

    const retry = {
      ...first,
      observation: "retry",
    };

    const cached = {
      ...second,
      observation: "cache-1",
      source: "cache",
    };

    const result = assess([...recovered, ...recovered, retry, cached], [speed]);

    expectStoredVerdicts(
      result,
      {
        status: "inconclusive",
        samples: ["run-1"],
      },
      3,
    );

    const complete = assess([...result.records, second], [speed]);

    expectBothFreshSamples(complete.verdicts[0], {
      status: "passed",
      samples: ["run-1", "run-2"],
    });

    /** Replay retains the original sample and all distinct records. */
    function expectStoredVerdicts(
      observed: typeof result,
      expectedFirst: object,
      expectedSampleCount: number,
    ) {
      expect(observed.verdicts[0]).toMatchObject(expectedFirst);
      expect(observed.records).toHaveLength(expectedSampleCount);
    }
  },
);

/** The latency criterion passes with both fresh trial observations as its only samples. */
function expectBothFreshSamples(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

it(
  "rejects conflicting reuse of one observation and duplicate planned trials",
  /** Reject reused observation identifiers across trials and duplicate trial identifiers within a criterion. */
  function rejectConflictingTrialIdentifiers() {
    /** Evaluate two latency trials that share one observation identifier. */
    function assessConflictingObservations() {
      return assess(
        [
          first,
          {
            ...first,
            trial: "two",
          },
        ],
        [speed],
      );
    }

    expectInvalidEvidence(Result.try(assessConflictingObservations), "Failure");

    /** Evaluate one observation against a plan that repeats a trial identifier. */
    function assessDuplicateTrialPlan() {
      return assess(
        [first],
        [
          {
            ...speed,
            trials: ["one", "one"],
          },
        ],
      );
    }

    expectInvalidEvidence(Result.try(assessDuplicateTrialPlan), "Failure");
  },
);

/**
 * Require inconsistent evidence to fail validation.
 * @param observed - Attempt to validate the evidence.
 * @param expected - Failure tag.
 * @returns Nothing; a mismatch fails the test.
 */
function expectInvalidEvidence(observed: Result.Result<unknown, unknown>, expected: "Failure") {
  expect(observed._tag).toBe(expected);
}

it(
  "requires matching finite measurements from planned trials",
  /** Require matching finite measurements from planned trials and reject malformed report digests. */
  function requireValidTrialMeasurements() {
    for (const bad of [
      {
        measurement: null,
      },
      {
        measurement: {
          metric: "seconds",
          value: 1,
        },
      },
      {
        trial: "other",
      },
    ]) {
      expectTrialStatus(
        assess(
          [
            first,
            {
              ...second,
              ...bad,
            },
          ],
          [speed],
        ).verdicts[0]?.status,
        "inconclusive",
      );
    }

    /** Evaluate a trial reporting infinite latency in milliseconds. */
    function assessInfiniteLatency() {
      return assess(
        [
          {
            ...first,
            measurement: {
              metric: "latency-ms",
              value: Infinity,
            },
          },
        ],
        [speed],
      );
    }

    expectInvalidEvidence(Result.try(assessInfiniteLatency), "Failure");

    /** Evaluate an observation whose report contains an invalid digest. */
    function assessMalformedReportDigest() {
      return assess([
        {
          ...run,
          report: {
            ...report,
            digest: "invalid",
          },
        },
      ]);
    }

    expectInvalidEvidence(Result.try(assessMalformedReportDigest), "Failure");
  },
);

it(
  "keeps a frozen snapshot separate from incoming mutable data",
  /** Evaluation freezes nested snapshot data and isolates it from later input changes. */
  function isolateFrozenSnapshot() {
    const copy = structuredClone(run);

    const snapshot = assess([copy]);

    copy.candidate.revision = "changed";

    copy.command.push("--changed");

    expectOriginalObservationPreserved(snapshot.records[0], run);

    expectFrozenCandidate(Object.isFrozen(snapshot.records[0]?.candidate), true);

    expectFrozenSamples(Object.isFrozen(snapshot.verdicts[0]?.samples), true);
  },
);

/** Changing the input revision and command leaves the stored observation unchanged. */
function expectOriginalObservationPreserved(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Evaluation freezes the first stored observation's candidate identity. */
function expectFrozenCandidate(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** Evaluation freezes the first verdict's list of sample identifiers. */
function expectFrozenSamples(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

it(
  "rejects ambiguous plans and unrecognized fields on replay",
  /** Replay rejects duplicate criteria and unexpected observation fields. */
  function rejectAmbiguousReplay() {
    /** Evaluate a run against a plan containing the same test criterion twice. */
    function assessDuplicateCriteria() {
      return assess([run], [tests, tests]);
    }

    expectInvalidEvidence(Result.try(assessDuplicateCriteria), "Failure");

    /** Evaluate a test observation that includes an unrecognized override field. */
    function assessUnexpectedOverride() {
      return assess([
        {
          ...run,
          override: true,
        },
      ]);
    }

    expectInvalidEvidence(Result.try(assessUnexpectedOverride), "Failure");
  },
);

const definition = "d".repeat(64);

// The storage project differs from `candidate.project`, so neither can stand in for the other.
const projectId = "PROJECT-evaluated";

const imported: ImportedOutput = {
  projectId,
  ownerId: report.ownerId,
  digest: report.digest,
  operationId: "OP-tests",
  kind: "report",
  candidate,
  tool: tests.tool,
  definition,
};

/** Describe the present test check after the harness ran it in the operation of this owner. */
function startedCheck({ ownerId, operationId }: StartedOperation): StartedCheck {
  const started = {
    ownerId,
    operationId,
  };

  return {
    projectId,
    definition,
    operations: [started],
  };
}

/** Keep only the two names of a started operation, as a verdict lists it. */
function operationName({ ownerId, operationId }: StartedOperation): StartedOperation {
  const named = {
    ownerId,
    operationId,
  };

  return named;
}

/** Describe the present test check as a verdict names it after judging these operations. */
function usedCheck(...judged: readonly StartedOperation[]): UsedCheck {
  return {
    projectId,
    definition,
    operations: judged.map(operationName),
  };
}

/** Describe the whole verdict of the test criterion. */
function testsVerdict(status: string, samples: readonly string[], check: UsedCheck) {
  return {
    criterion: tests.id,
    status,
    samples,
    check,
  };
}

const checks = new Map([[tests.id, startedCheck(imported)]]);

const attached: ImportedOutput = {
  ...imported,
  kind: "attachment",
};

/** Evaluate the test criterion from imports, defaulting to the matching report. */
function assessImports(
  records: unknown[],
  imports: readonly ImportedOutput[] = [imported],
  present: ReadonlyMap<string, StartedCheck> = checks,
  assessed = candidate,
) {
  return evaluateImports(
    {
      candidate: assessed,
      criteria: [tests],
      records,
    },
    present,
    imports,
  );
}

it(
  "passes with a matching imported report and stays inconclusive without an import",
  /** Only the import turns the recorded pass into a verdict. */
  function requireImportedReport() {
    expectTrialStatus(assessImports([run]).verdicts[0]?.status, "passed");

    expectTrialStatus(assessImports([run], []).verdicts[0]?.status, "inconclusive");
  },
);

/** The evaluation names each planned criterion with its status and samples. */
function expectVerdicts(observed: unknown, expected: readonly object[]) {
  expect(observed).toEqual(expected);
}

it(
  "names the criterion as inconclusive when its pass refers only to an attachment",
  /** A screenshot or comment leaves the missing check visible instead of passing it. */
  function rejectAttachmentAsProof() {
    expectTrialStatus(assessImports([run]).verdicts[0]?.status, "passed");

    expectVerdicts(assessImports([run], [attached]).verdicts, [
      {
        criterion: "tests",
        status: "inconclusive",
        samples: [],
        check: usedCheck(),
      },
    ]);
  },
);

it(
  "keeps a failing report failed beside a successful attachment",
  /** An attached success cannot outweigh the check's own failure. */
  function retainReportedFailure() {
    const failed = {
      ...run,
      check: "failed",
    };

    const screenshot = {
      ownerId: report.ownerId,
      digest: "c".repeat(64),
    };

    const success = {
      ...run,
      observation: "run-2",
      report: screenshot,
    };

    const imports = [
      imported,
      {
        ...attached,
        digest: screenshot.digest,
      },
    ];

    expectTrialStatus(assessImports([failed, success], imports).verdicts[0]?.status, "failed");
  },
);

it(
  "does not accept a failure that refers only to an attachment",
  /** An attachment establishes no outcome in either direction. */
  function rejectAttachmentAsFailure() {
    const failed = {
      ...run,
      check: "failed",
    };

    expectTrialStatus(assessImports([failed]).verdicts[0]?.status, "failed");

    expectTrialStatus(assessImports([failed], [attached]).verdicts[0]?.status, "inconclusive");
  },
);

it.each<{
  /** Name the differing fact in the case title. */
  readonly fact: string;
  /** Replace that fact of the matching import. */
  readonly change: Partial<ImportedOutput>;
}>([
  {
    fact: "project",
    change: {
      candidate: {
        ...candidate,
        project: "other",
      },
    },
  },
  {
    fact: "revision",
    change: {
      candidate: {
        ...candidate,
        revision: "snapshot-5",
      },
    },
  },
  {
    fact: "input digest",
    change: {
      candidate: {
        ...candidate,
        inputs: "0".repeat(64),
      },
    },
  },
  {
    fact: "tool",
    change: {
      tool: "echo",
    },
  },
  {
    fact: "check definition",
    change: {
      definition: "e".repeat(64),
    },
  },
])(
  "ignores an import made for another $fact",
  /** A stored report counts only for the check that produced it. */
  function rejectForeignImport({ change }) {
    expectTrialStatus(assessImports([run]).verdicts[0]?.status, "passed");

    const foreign = {
      ...imported,
      ...change,
    };

    expectTrialStatus(assessImports([run], [foreign]).verdicts[0]?.status, "inconclusive");
  },
);

it(
  "keeps an earlier candidate's import valid for that candidate only",
  /** A new revision ignores the old report without invalidating it for the old revision. */
  function retainEarlierImport() {
    const later = {
      ...candidate,
      revision: "snapshot-5",
    };

    const rerun = {
      ...run,
      candidate: later,
    };

    expectTrialStatus(
      assessImports([rerun], [imported], checks, later).verdicts[0]?.status,
      "inconclusive",
    );

    expectTrialStatus(assessImports([run]).verdicts[0]?.status, "passed");
  },
);

it(
  "leaves a criterion without a present definition inconclusive",
  /** An import cannot be current for a check that no definition describes. */
  function requirePresentDefinition() {
    expectTrialStatus(assessImports([run]).verdicts[0]?.status, "passed");

    const unrelated = new Map([["lint", startedCheck(imported)]]);

    expectTrialStatus(
      assessImports([run], [imported], unrelated).verdicts[0]?.status,
      "inconclusive",
    );
  },
);

it.each([
  {
    list: "a filled",
    verified: [report],
  },
  {
    list: "an empty",
    verified: [],
  },
])(
  "rejects an input that carries $list verified list",
  /** A caller cannot vouch for reports, not even by vouching for none. */
  function rejectSuppliedVerification({ verified }) {
    expectTrialStatus(assessImports([run]).verdicts[0]?.status, "passed");

    /** Evaluate the matching import with a caller-supplied verified list. */
    function assessVouchedInput() {
      return evaluateImports(
        {
          candidate,
          criteria: [tests],
          verified,
          records: [run],
        },
        checks,
        [imported],
      );
    }

    expectInvalidEvidence(Result.try(assessVouchedInput), "Failure");
  },
);

it(
  "passes only the criterion an import was made for when two records name the same report",
  /** Equal bytes under one owner do not carry an import over to another check. */
  function separateCriteriaSharingReport() {
    const lint = {
      ...tests,
      id: "lint",
      tool: "oxlint",
    };

    const linted = {
      ...run,
      criterion: lint.id,
      tool: lint.tool,
      observation: "lint-1",
      command: ["oxlint"],
    };

    // Both checks ran in the import's operation, so only tool and definition tell them apart.
    const lintCheck = {
      ...startedCheck(imported),
      definition: "e".repeat(64),
    };

    const present = new Map([
      [tests.id, startedCheck(imported)],
      [lint.id, lintCheck],
    ]);

    const evaluation = evaluateImports(
      {
        candidate,
        criteria: [tests, lint],
        records: [run, linted],
      },
      present,
      [imported],
    );

    expectVerdicts(evaluation.verdicts, [
      {
        criterion: "tests",
        status: "passed",
        samples: ["run-1"],
        check: usedCheck(imported),
      },
      {
        criterion: "lint",
        status: "inconclusive",
        samples: [],
        check: {
          ...usedCheck(),
          definition: lintCheck.definition,
        },
      },
    ]);
  },
);

it.each([
  {
    order: "after",
    imports: [attached, imported],
  },
  {
    order: "before",
    imports: [imported, attached],
  },
])(
  "counts a report listed $order an attachment with the same bytes",
  /** The order of equal bytes does not decide whether a report exists. */
  function preferReportRole({ imports }) {
    expectTrialStatus(assessImports([run], imports).verdicts[0]?.status, "passed");
  },
);

it(
  "ignores a matching report whose operation the harness did not start",
  /** A file in which an agent wrote its own success is no check report. */
  function rejectUnstartedOperation() {
    const written = {
      ...imported,
      operationId: "OP-agent-write",
    };

    const startedToo = new Map([[tests.id, startedCheck(written)]]);

    expectTrialStatus(assessImports([run], [written], startedToo).verdicts[0]?.status, "passed");

    expectTrialStatus(assessImports([run], [written]).verdicts[0]?.status, "inconclusive");
  },
);

it(
  "ignores a report of another owner under the same operation name",
  /** Each owner names operations alone, so a name does not tell whose command ran. */
  function separateOwnersOfOperation() {
    const foreign = {
      ...imported,
      ownerId: "ACTOR-other",
    };

    const named = {
      ...run,
      report: {
        ownerId: foreign.ownerId,
        digest: foreign.digest,
      },
    };

    const imports = [imported, foreign];

    expectTrialStatus(assessImports([run], imports).verdicts[0]?.status, "passed");

    expectTrialStatus(assessImports([named], imports).verdicts[0]?.status, "inconclusive");
  },
);

it(
  "does not let an operation of one criterion support another with the same tool and definition",
  /** Each criterion relies on the operations of its own check alone. */
  function separateStartedOperations() {
    const repeated = {
      ...tests,
      id: "tests-again",
    };

    const observed = {
      ...run,
      criterion: repeated.id,
      observation: "run-2",
    };

    /** Evaluate both criteria when the second check ran in this operation. */
    function assessBoth(operationId: string) {
      const second = {
        ownerId: imported.ownerId,
        operationId,
      };

      const present = new Map([
        [tests.id, startedCheck(imported)],
        [repeated.id, startedCheck(second)],
      ]);

      const request = {
        candidate,
        criteria: [tests, repeated],
        records: [run, observed],
      };

      return evaluateImports(request, present, [imported]).verdicts;
    }

    const passed = {
      criterion: "tests",
      status: "passed",
      samples: ["run-1"],
      check: usedCheck(imported),
    };

    expectVerdicts(assessBoth(imported.operationId), [
      passed,
      {
        criterion: "tests-again",
        status: "passed",
        samples: ["run-2"],
        check: usedCheck(imported),
      },
    ]);

    expectVerdicts(assessBoth("OP-tests-again"), [
      passed,
      {
        criterion: "tests-again",
        status: "inconclusive",
        samples: [],
        check: usedCheck(),
      },
    ]);
  },
);

/** Describe the present test check after the harness ran it in each of these operations. */
function testsRanIn(...operations: StartedOperation[]): ReadonlyMap<string, StartedCheck> {
  const check = {
    projectId,
    definition,
    operations,
  };

  return new Map([[tests.id, check]]);
}

const retryReport = {
  ownerId: report.ownerId,
  digest: "c".repeat(64),
};

const retryImport: ImportedOutput = {
  ...imported,
  digest: retryReport.digest,
  operationId: "OP-tests-retry",
};

const failedRun = {
  ...run,
  check: "failed",
};

const passingRetry = {
  ...run,
  observation: "run-2",
  report: retryReport,
};

it.each<{
  /** Name the gap in the case title. */
  readonly gap: string;
  /** Supply what the first operation left in place of its current report. */
  readonly leftovers: readonly ImportedOutput[];
}>([
  {
    gap: "missing",
    leftovers: [],
  },
  {
    gap: "only an attachment",
    leftovers: [attached],
  },
  {
    gap: "from an earlier definition",
    leftovers: [
      {
        ...imported,
        definition: "e".repeat(64),
      },
    ],
  },
])(
  "does not pass when the report of a failed run is $gap",
  /** A lost report of a failed run must not leave the passing retry as a pass. */
  function requireEveryReport({ leftovers }) {
    const records = [failedRun, passingRetry];

    const bothRan = testsRanIn(imported, retryImport);

    expectTrialStatus(
      assessImports(records, [imported, retryImport], bothRan).verdicts[0]?.status,
      "failed",
    );

    expectTrialStatus(
      assessImports(records, [...leftovers, retryImport], bothRan).verdicts[0]?.status,
      "inconclusive",
    );

    const retryRan = testsRanIn(retryImport);

    expectTrialStatus(
      assessImports(records, [retryImport], retryRan).verdicts[0]?.status,
      "passed",
    );
  },
);

it.each<{
  /** Name the gap in the case title. */
  readonly gap: string;
  /** Supply what the harness recorded for the first run in place of its failed observation. */
  readonly leftovers: readonly (typeof failedRun)[];
}>([
  {
    gap: "is missing",
    leftovers: [],
  },
  {
    gap: "names an unplanned trial",
    leftovers: [
      {
        ...failedRun,
        trial: "other",
      },
    ],
  },
  {
    gap: "belongs to another candidate",
    leftovers: [
      {
        ...failedRun,
        candidate: {
          ...candidate,
          revision: "snapshot-5",
        },
      },
    ],
  },
  {
    gap: "comes from a cache",
    leftovers: [
      {
        ...failedRun,
        source: "cache",
      },
    ],
  },
  {
    gap: "reports an operation that failed",
    leftovers: [
      {
        ...failedRun,
        operation: "failed",
      },
    ],
  },
  {
    gap: "reports a skipped check",
    leftovers: [
      {
        ...failedRun,
        check: "skipped",
      },
    ],
  },
])(
  "does not pass when the observation of a failed run $gap",
  /** A stored report that no observation judges can hide a failure behind the passing retry. */
  function requireNamedReports({ leftovers }) {
    const imports = [imported, retryImport];

    const bothRan = testsRanIn(imported, retryImport);

    expectTrialStatus(
      assessImports([failedRun, passingRetry], imports, bothRan).verdicts[0]?.status,
      "failed",
    );

    expectTrialStatus(
      assessImports([...leftovers, passingRetry], imports, bothRan).verdicts[0]?.status,
      "inconclusive",
    );

    const retryRan = testsRanIn(retryImport);

    expectTrialStatus(
      assessImports([passingRetry], [retryImport], retryRan).verdicts[0]?.status,
      "passed",
    );
  },
);

it(
  "does not let one report stand in for another run with equal bytes",
  /** Equal bytes from two operations still require one import for each of them. */
  function requireReportPerOperation() {
    const planned = {
      ...tests,
      trials: ["unit", "integration"],
    };

    const integration = {
      ...run,
      trial: "integration",
      observation: "run-2",
    };

    const repeated = {
      ...imported,
      operationId: "OP-tests-integration",
    };

    const present = testsRanIn(imported, repeated);

    /** Evaluate both planned trials from these imports. */
    function assessTrials(imports: readonly ImportedOutput[]) {
      const request = {
        candidate,
        criteria: [planned],
        records: [run, integration],
      };

      return evaluateImports(request, present, imports).verdicts[0]?.status;
    }

    expectTrialStatus(assessTrials([imported, repeated]), "passed");

    expectTrialStatus(assessTrials([imported]), "inconclusive");

    expectTrialStatus(assessTrials([repeated]), "inconclusive");
  },
);

// Same owner and report bytes as `imported`, stored under another operation.
const repeatedImport: ImportedOutput = {
  ...imported,
  operationId: "OP-tests-repeat",
};

const firstRun = {
  ...run,
  operationId: imported.operationId,
};

const repeatedRun = {
  ...run,
  observation: "run-2",
  operationId: repeatedImport.operationId,
};

it.each<{
  /** Name what left the first run without a verdict. */
  readonly gap: string;
  /** Replace that outcome of the first run's observation. */
  readonly leftover: Partial<typeof firstRun>;
}>([
  {
    gap: "skipped",
    leftover: {
      check: "skipped",
    },
  },
  {
    gap: "failed",
    leftover: {
      operation: "failed",
    },
  },
])(
  "keeps a passing repeat with equal bytes inconclusive until the $gap first run is judged",
  /** A repeat that writes the same report must not speak for the run before it. */
  function requireOwnVerdictOfFirstRun({ leftover }) {
    const unjudged = {
      ...firstRun,
      ...leftover,
    };

    const rejudged = {
      ...firstRun,
      observation: "run-3",
    };

    const rejected = {
      ...rejudged,
      check: "failed",
    };

    /** Evaluate both runs, followed by any later observation of the first one. */
    function verdictsAfter(...later: object[]) {
      const records = [unjudged, repeatedRun, ...later];

      const imports = [imported, repeatedImport];

      const bothRan = testsRanIn(imported, repeatedImport);

      return assessImports(records, imports, bothRan).verdicts;
    }

    expectVerdicts(verdictsAfter(), [
      testsVerdict("inconclusive", ["run-2"], usedCheck(repeatedImport)),
    ]);

    expectVerdicts(verdictsAfter(rejudged), [
      testsVerdict("passed", ["run-2"], usedCheck(imported, repeatedImport)),
    ]);

    expectVerdicts(verdictsAfter(rejected), [
      testsVerdict("failed", ["run-2"], usedCheck(imported, repeatedImport)),
    ]);
  },
);

it(
  "does not support an observation with the equal report of another operation",
  /** A bound pass or failure needs the report that its own operation left. */
  function requireReportOfOwnOperation() {
    const bothRan = testsRanIn(imported, repeatedImport);

    const passes = [firstRun, repeatedRun];

    const failure = [
      {
        ...firstRun,
        check: "failed",
      },
      repeatedRun,
    ];

    const onlyRepeat = [repeatedImport];

    const both = [imported, repeatedImport];

    expectVerdicts(assessImports(passes, onlyRepeat, bothRan).verdicts, [
      testsVerdict("inconclusive", ["run-2"], usedCheck(repeatedImport)),
    ]);

    expectVerdicts(assessImports(failure, onlyRepeat, bothRan).verdicts, [
      testsVerdict("inconclusive", ["run-2"], usedCheck(repeatedImport)),
    ]);

    expectVerdicts(assessImports(passes, both, bothRan).verdicts, [
      testsVerdict("passed", ["run-1"], usedCheck(imported, repeatedImport)),
    ]);

    expectVerdicts(assessImports(failure, both, bothRan).verdicts, [
      testsVerdict("failed", ["run-2"], usedCheck(imported, repeatedImport)),
    ]);
  },
);

it(
  "lets an unbound observation judge no operation beside a bound one",
  /** An observation without an operation keeps its outcome but cannot complete a bound history. */
  function separateUnboundFromBound() {
    const boundRetry = {
      ...passingRetry,
      operationId: retryImport.operationId,
    };

    // A cached observation does not match the plan, so its operation binds nothing.
    const cachedRetry = {
      ...boundRetry,
      observation: "cache-1",
      source: "cache",
    };

    const unboundFailure = {
      ...run,
      check: "failed",
    };

    /** Evaluate these observations after both operations left their reports. */
    function verdictsOf(...records: object[]) {
      const imports = [imported, retryImport];

      const bothRan = testsRanIn(imported, retryImport);

      return assessImports(records, imports, bothRan).verdicts;
    }

    expectVerdicts(verdictsOf(run, passingRetry), [
      testsVerdict("passed", ["run-1"], usedCheck(imported, retryImport)),
    ]);

    expectVerdicts(verdictsOf(run, passingRetry, cachedRetry), [
      testsVerdict("passed", ["run-1"], usedCheck(imported, retryImport)),
    ]);

    expectVerdicts(verdictsOf(run, boundRetry), [
      testsVerdict("inconclusive", ["run-1"], usedCheck(retryImport)),
    ]);

    expectVerdicts(verdictsOf(unboundFailure, boundRetry), [
      testsVerdict("failed", ["run-2"], usedCheck(retryImport)),
    ]);
  },
);

it(
  "counts only the imports of the evaluated project",
  /** Equal owner, operation and digest in another project prove nothing here. */
  function separateProjects() {
    const foreign = {
      ...imported,
      projectId: "PROJECT-other",
    };

    expectVerdicts(assessImports([run], [foreign]).verdicts, [
      testsVerdict("inconclusive", [], usedCheck()),
    ]);

    expectVerdicts(assessImports([run], [foreign, imported]).verdicts, [
      testsVerdict("passed", ["run-1"], usedCheck(imported)),
    ]);
  },
);

/** The named check, its list and both of its operations are frozen. */
function expectFrozenCheck(observed: UsedCheck | null | undefined) {
  const parts = [observed, observed?.operations, ...(observed?.operations ?? [])];

  expect(parts.map(Object.isFrozen)).toEqual([true, true, true, true]);
}

it(
  "names the definition and the judged operations of a verdict",
  /** A verdict shows which check it used, in the order of that check, or that none is present. */
  function describeUsedCheck() {
    const repeated = {
      ...tests,
      id: "tests-again",
    };

    const lint = {
      ...tests,
      id: "lint",
      tool: "oxlint",
    };

    // Whole imports as operations show that a verdict copies only their two names.
    const ran: StartedCheck = {
      projectId,
      definition,
      operations: [retryImport, imported],
    };

    const present = new Map([
      [tests.id, ran],
      [repeated.id, ran],
    ]);

    const halfJudged = {
      ...run,
      criterion: repeated.id,
      observation: "run-3",
    };

    const unchecked = {
      ...run,
      criterion: lint.id,
      tool: lint.tool,
      observation: "lint-1",
      command: ["oxlint"],
    };

    const request = {
      candidate,
      criteria: [tests, repeated, lint],
      records: [run, passingRetry, halfJudged, unchecked],
    };

    const { verdicts } = evaluateImports(request, present, [imported, retryImport]);

    expectVerdicts(verdicts, [
      testsVerdict("passed", ["run-1"], usedCheck(retryImport, imported)),
      {
        criterion: "tests-again",
        status: "inconclusive",
        samples: ["run-3"],
        check: usedCheck(imported),
      },
      {
        criterion: "lint",
        status: "inconclusive",
        samples: [],
        check: null,
      },
    ]);

    expectFrozenCheck(verdicts[0]?.check);
  },
);

/** The plain evaluation retains the observation with its operation. */
function expectKeptObservation(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

it(
  "keeps an observation with an operation in a plain evaluation",
  /** Without imports the operation is stored but decides nothing; a blank one is malformed. */
  function retainOperationInPlainEvaluation() {
    const bound = {
      ...run,
      operationId: "OP-unrelated",
    };

    const blank = {
      ...run,
      operationId: " ",
    };

    const result = assess([bound]);

    expectVerdicts(result.verdicts, [
      {
        criterion: "tests",
        status: "passed",
        samples: ["run-1"],
      },
    ]);

    expectKeptObservation(result.records[0], bound);

    /** Evaluate an observation whose operation name is blank. */
    function assessBlankOperation() {
      return assess([blank]);
    }

    expectInvalidEvidence(Result.try(assessBlankOperation), "Failure");
  },
);
