import { Predicate, Result } from "effect";
import { expect, it } from "vitest";
import { collect, digest, pair, plan, profile, queries, searches } from "./benchmark-fixture.ts";
import { statistics } from "./statistics.ts";

const { baseline, candidate } = profile;

const different = ["c", "d", "h", "missing"];

/** Pair the supplied candidate with a fresh default baseline. */
function withCandidate(variant: ReturnType<typeof searches>["candidate"]) {
  return pair({
    baseline: searches().baseline,
    candidate: variant,
  });
}

/** Apply the supplied benchmark plan to both runs and their comparison. */
function withPlan(benchmark: typeof profile.benchmark) {
  const { baseline, candidate } = searches();

  const snapshot = pair({
    baseline: {
      ...baseline,
      profile: benchmark,
    },
    candidate: {
      ...candidate,
      profile: benchmark,
    },
  });

  return {
    ...snapshot,
    profile: {
      ...profile,
      benchmark,
    },
  };
}

it(
  "identifies a stored capture by the SHA-256 of compact JSON in schema order",
  /** Reordering input fields must not change the stored bytes or add a line ending. */
  function checkCaptureIdentity() {
    const trial = {
      id: "row-0",
      input: "3".repeat(64),
    };

    const capture = {
      variant: {
        runId: "scan",
        build: "4".repeat(64),
      },
      profile: {
        schemaVersion: 1,
        project: "search",
        workload: "1".repeat(64),
        dataset: "2".repeat(64),
        environment: {
          hardware: "fixture",
          runtime: "v1",
          concurrency: 1,
        },
        metric: {
          name: "key probes",
          unit: "probes",
          scale: "ratio",
        },
        warmup: [],
        repetitions: [trial],
        exclusions: [],
      },
      warmup: [],
      repetitions: [
        {
          ...trial,
          outcome: {
            _tag: "measured",
            value: 1,
          },
        },
      ],
    };

    const report = collect(capture);

    // Deriving this vector from the serializer under test would hide changes to the wire format.
    expectLabArtifactReference(report.result.reference, {
      ownerId: "lab",
      digest: "a29260e6fc338d3f54624b88cae5c96356656d5491ce0ee241dd1f443ccb19c7",
    });
  },
);

it(
  "retains warm-up, raw repetitions and excluded failures in a standalone benchmark",
  /** A standalone benchmark retains warm-up data, raw repetitions, and excluded failures. */
  function retainStandaloneBenchmarkEvidence() {
    const raw = searches().baseline;

    const report = collect(raw);

    expectRecordedBaseline(report, "complete", raw);

    expectLabArtifactReference(report.result.reference, {
      ownerId: "lab",
      digest: digest(report.result.artifact),
    });

    raw.repetitions.pop();

    expectFourStoredRepetitions(report.result.artifact.repetitions, 4);

    expectMissingKeyFailure(report.result.artifact.repetitions.at(-1)?.outcome, {
      _tag: "failed",
      reason: "Not found",
    });

    /** Completing a baseline must retain the original capture. */
    function expectRecordedBaseline(
      observed: typeof report,
      expectedStatus: string,
      expectedArtifact: unknown,
    ) {
      expect(observed.status).toBe(expectedStatus);
      expect(observed.result.artifact).toEqual(expectedArtifact);
    }
  },
);

/** The reference identifies the lab as owner and includes the artifact's digest. */
function expectLabArtifactReference(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** The artifact keeps all four repetitions after the caller removes one. */
function expectFourStoredRepetitions(observed: unknown, expected: number) {
  expect(observed).toHaveLength(expected);
}

/** The final stored repetition records the missing key as a lookup failure. */
function expectMissingKeyFailure(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

it(
  "estimates paired gains rather than subtracting marginal medians",
  /** The comparison uses the median of paired gains rather than subtracting separate medians. */
  function estimatePairedGains() {
    const snapshot = pair();

    const report = statistics(snapshot);
    if (report.status !== "compared") {
      throw Error("Expected paired estimates");
    }

    // Probes: 1 vs 3, 4 vs 1, 8 vs 4. Omitting each pair gives 3.5, 1 and 0.5.
    const expectedPairedEstimate = {
      estimate: {
        count: 3,
        medianGain: 3,
        range: [-2, 4],
        uncertainty: {
          method: "leave-one-pair-out",
          low: 0.5,
          high: 3.5,
        },
        target: "unstable",
      },
      minimumLimitations: 0,
      captures: {
        baseline: snapshot.baseline,
        candidate: snapshot.candidate,
      },
    };

    expectPairedEstimate(report, expectedPairedEstimate);

    expectComparisonResult(statistics(JSON.parse(JSON.stringify(snapshot))), report);

    /** An estimate includes its limitations and both raw captures. */
    function expectPairedEstimate(
      observed: Extract<typeof report, Record<"status", "compared">>,
      expected: typeof expectedPairedEstimate,
    ) {
      expect(observed.artifact.estimate).toEqual(expected.estimate);
      expect(observed.artifact.limitations.length).toBeGreaterThan(expected.minimumLimitations);
      expect(observed.artifact).toMatchObject(expected.captures);
    }
  },
);

/**
 * Compare the complete result of a benchmark replay.
 * @param observed - Recomputed comparison.
 * @param expected - Original comparison or evidence failure.
 * @returns Nothing; a mismatch fails the test.
 */
function expectComparisonResult(observed: ReturnType<typeof statistics>, expected: unknown) {
  expect(observed).toEqual(expected);
}

it(
  "keeps a valid comparison separate from evidence of improvement",
  /** A valid comparison can meet or miss the improvement target. */
  function separateComparisonFromImprovement() {
    const snapshot = pair();

    const reverse = {
      ...profile,
      better: "higher",
    };

    const lower = {
      ...profile,
      minimumGain: 0.5,
    };

    expectComparisonFields(
      statistics({
        ...snapshot,
        profile: reverse,
      }),
      {
        status: "compared",
        artifact: {
          estimate: {
            medianGain: -3,
            target: "missed",
          },
        },
      },
    );

    expectComparisonFields(
      statistics({
        ...snapshot,
        profile: lower,
      }),
      {
        status: "compared",
        artifact: {
          estimate: {
            target: "met",
          },
        },
      },
    );
  },
);

/**
 * Check a benchmark verdict without depending on unrelated statistics.
 * @param observed - Computed comparison.
 * @param expected - Required verdict and measurement fields.
 * @returns Nothing; a mismatch fails the test.
 */
function expectComparisonFields(observed: ReturnType<typeof statistics>, expected: object) {
  expect(observed).toMatchObject(expected);
}

it(
  "computes even-sample sensitivity from all eligible pairs",
  /** All four eligible pairs contribute to the median and leave-one-out uncertainty. */
  function measureEvenSampleSensitivity() {
    const rows = [...queries, "b"];

    const snapshot = pair(searches(rows));

    const result = statistics({
      ...snapshot,
      profile: {
        ...profile,
        benchmark: plan(rows),
      },
    });

    expectFourPairEstimate(result, {
      status: "compared",
      artifact: {
        estimate: {
          count: 4,
          medianGain: 1.5,
          uncertainty: {
            low: 0,
            high: 3,
          },
        },
      },
    });
  },
);

/** Four pairs yield a 1.5-probe median gain with uncertainty spanning 0 to 3. */
function expectFourPairEstimate(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

it(
  "retains both complete result sets and identities when only the candidate query set changes",
  /** Changing candidate queries preserves both captures but prevents a paired estimate. */
  function retainMismatchedQueryCaptures() {
    const raw = searches(queries, different);

    const snapshot = pair(raw);

    /** Collect the default candidate's repetition outcomes in trial order. */
    function collectOriginalCandidateOutcomes() {
      const repetitions = searches().candidate.repetitions;

      /** Return the outcome of one default candidate repetition. */
      function originalTrialOutcome(row: NonNullable<typeof repetitions>[number]) {
        return row.outcome;
      }

      return repetitions.map(originalTrialOutcome);
    }

    const original = collectOriginalCandidateOutcomes();

    expectChangedCandidateComplete(collect(raw.candidate).status, "complete");

    /** Return one candidate repetition's outcome from the modified query set. */
    function changedQueryOutcome(row: NonNullable<typeof raw.candidate.repetitions>[number]) {
      return row.outcome;
    }

    /** Apply changed query outcomes to the candidate repetitions. */
    function revisedRepetitions() {
      return raw.candidate.repetitions.map(changedQueryOutcome);
    }

    expectUnchangedSearchOutcomes(revisedRepetitions(), original);

    expectDistinctCaptureDigests(
      snapshot.baseline.reference.digest,
      snapshot.candidate.reference.digest,
    );

    const report = statistics(snapshot);
    if (report.status !== "inconclusive") {
      throw Error("Different queries cannot be paired");
    }

    const expectedIncomparableProfiles = {
      baseline: snapshot.baseline,
      candidate: snapshot.candidate,
      issue: "candidate:profile",
      absent: "estimate",
    };

    expectIncomparableProfiles(report, expectedIncomparableProfiles);

    /** Incomparable captures stay available without an estimate. */
    function expectIncomparableProfiles(
      observed: Extract<typeof report, Record<"status", "inconclusive">>,
      expected: typeof expectedIncomparableProfiles,
    ) {
      expect(observed.artifact.baseline).toEqual(expected.baseline);
      expect(observed.artifact.candidate).toEqual(expected.candidate);
      expect(observed.artifact.issues).toContain(expected.issue);
      expect(observed.artifact).not.toHaveProperty(expected.absent);
    }
  },
);

/** The candidate completes independently with its changed query set. */
function expectChangedCandidateComplete(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** Changing the candidate queries leaves all repetition outcomes unchanged. */
function expectUnchangedSearchOutcomes(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** The baseline and modified candidate references carry different artifact digests. */
function expectDistinctCaptureDigests(observed: string, expected: string) {
  expect(observed).not.toBe(expected);
}

it(
  "retains both captures when the candidate drops or moves the absent-key control",
  /** Moving or dropping the candidate's absent-key control preserves both captures but prevents comparison. */
  function alterAbsentKeyControl() {
    for (const rows of [
      ["a", "d", "h"],
      ["missing", "a", "d", "h"],
    ]) {
      const raw = searches(queries, rows);

      const snapshot = pair(raw);

      const report = statistics(snapshot);

      expectIndependentCandidateCompletion(collect(raw.candidate).status, "complete");

      expectControlProfileMismatch(report, {
        status: "inconclusive",
        artifact: {
          baseline: snapshot.baseline,
          candidate: snapshot.candidate,
          issues: ["candidate:profile"],
        },
      });
    }
  },
);

/** The candidate completes independently after moving or dropping the absent-key control. */
function expectIndependentCandidateCompletion(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** The inconclusive report retains both captures and flags only the candidate's profile. */
function expectControlProfileMismatch(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

it(
  "checks actual input and trial order even if the declared profile still matches",
  /** Matching declared profiles cannot override changed inputs, reversed trials, or duplicate trials. */
  function rejectUndeclaredTrialChanges() {
    const raw = searches().candidate;
    const drift = searches(queries, different).candidate;

    const reversed = raw.repetitions.toReversed();

    const duplicate = [...raw.repetitions.slice(0, 2), ...raw.repetitions.slice(0, 2)];

    for (const repetitions of [drift.repetitions, reversed, duplicate]) {
      const variant = {
        ...raw,
        repetitions,
      };

      expectInconclusiveCandidateCapture(collect(variant).status, "inconclusive");

      expectInconclusiveTrialComparison(statistics(withCandidate(variant)).status, "inconclusive");
    }
  },
);

/** Changed inputs, reversed trials, or duplicates make standalone collection inconclusive. */
function expectInconclusiveCandidateCapture(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** The comparison remains inconclusive when actual candidate trials violate the plan. */
function expectInconclusiveTrialComparison(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

it(
  "refuses partial, extra and failed observations without dropping them",
  /** Missing, extra, or failed observations prevent comparison without erasing candidate evidence. */
  function retainInvalidObservations() {
    const raw = searches().candidate;

    const failed = {
      _tag: "failed",
      reason: "Not found",
    } as const;

    /** Preserve the repetition's identity and replace its outcome with a missing-key failure. */
    function failedRepetition(row: NonNullable<typeof raw.repetitions>[number]) {
      return {
        ...row,
        outcome: failed,
      };
    }

    /** Mark every candidate repetition as a failed lookup. */
    function failAllCandidateRepetitions() {
      return raw.repetitions.map(failedRepetition);
    }

    const observations = failAllCandidateRepetitions();

    /** Keep the warm-up trial's identity and record a missing-key failure. */
    function failedWarmupTrial(row: NonNullable<typeof raw.warmup>[number]) {
      return {
        ...row,
        outcome: failed,
      };
    }

    /** Mark all candidate warm-up trials as failed lookups. */
    function failCandidateWarmups() {
      return raw.warmup.map(failedWarmupTrial);
    }

    for (const change of [
      {
        warmup: [],
      },
      {
        warmup: failCandidateWarmups(),
      },
      {
        repetitions: raw.repetitions.slice(0, 2),
      },
      {
        repetitions: [...raw.repetitions, ...raw.warmup],
      },
      {
        repetitions: observations,
      },
    ]) {
      const variant = {
        ...raw,
        ...change,
      };

      const report = statistics(withCandidate(variant));

      expectInvalidCaptureRetained(report, {
        status: "inconclusive",
        artifact: {
          candidate: {
            artifact: variant,
          },
        },
      });
    }
  },
);

/** The inconclusive comparison preserves the candidate artifact exactly as supplied. */
function expectInvalidCaptureRetained(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

it(
  "binds the comparison to both intended runs, builds and predeclared conditions",
  /** The comparison requires the planned runs, builds, and benchmark conditions. */
  function enforceDeclaredBenchmarkConditions() {
    const raw = searches().candidate;
    const expected = raw.profile;

    const changes = [
      {
        dataset: digest("new data"),
      },
      {
        project: "other",
      },
      {
        workload: digest("prefix"),
      },
      {
        environment: {
          ...expected.environment,
          concurrency: 2,
        },
      },
      {
        metric: {
          ...expected.metric,
          unit: "cycles",
        },
      },
      {
        exclusions: [
          ...expected.exclusions,
          {
            id: "row-0",
            reason: "Outlier",
          },
        ],
      },
    ];

    for (const change of changes) {
      const variant = {
        ...raw,
        profile: {
          ...expected,
          ...change,
        },
      };

      expectInconclusiveProfileChange(statistics(withCandidate(variant)).status, "inconclusive");
    }

    for (const change of [
      {
        runId: "replay",
      },
      {
        build: baseline.build,
      },
    ]) {
      const variant = {
        ...raw,
        variant: {
          ...candidate,
          ...change,
        },
      };

      expectRunOrBuildMismatch(statistics(withCandidate(variant)).status, "inconclusive");
    }
  },
);

/** Departures from declared benchmark conditions make the comparison inconclusive. */
function expectInconclusiveProfileChange(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** Changing the candidate run ID or build makes the comparison inconclusive. */
function expectRunOrBuildMismatch(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

it(
  "rejects shared drift from the planned dataset even when the captures agree",
  /** Matching captures cannot justify comparison against a different planned dataset. */
  function rejectSharedDatasetDrift() {
    const snapshot = pair();

    const benchmark = {
      ...profile.benchmark,
      dataset: digest("another index"),
    };

    const report = statistics({
      ...snapshot,
      profile: {
        ...profile,
        benchmark,
      },
    });

    expectBothProfilesFlagged(report, {
      status: "inconclusive",
      artifact: {
        issues: ["baseline:profile", "candidate:profile"],
      },
    });
  },
);

/** The inconclusive report flags both profiles for using the wrong dataset. */
function expectBothProfilesFlagged(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

it(
  "requires a scale that supports paired differences",
  /** Ordinal measurements cannot support the paired differences this comparison requires. */
  function rejectOrdinalDifferences() {
    const metric = {
      ...profile.benchmark.metric,
      scale: "ordinal",
    } as const;

    const ordinal = withPlan({
      ...profile.benchmark,
      metric,
    });

    expectComparisonFields(statistics(ordinal), {
      status: "inconclusive",
      artifact: {
        issues: ["scale"],
      },
    });
  },
);

it(
  "requires three eligible pairs for leave-one-out uncertainty",
  /** Leave-one-out uncertainty requires at least three eligible trial pairs. */
  function requireThreeEligiblePairs() {
    const exclusions = [
      ...profile.benchmark.exclusions,
      {
        id: "row-1",
        reason: "Reserved",
      },
    ];

    const benchmark = {
      ...profile.benchmark,
      exclusions,
    };

    const snapshot = withPlan(benchmark);

    expectComparisonFields(statistics(snapshot), {
      status: "inconclusive",
      artifact: {
        issues: ["insufficient-pairs"],
      },
    });
  },
);

it(
  "blocks replay on revoked reads, wrong ownership or changed bytes",
  /** Missing read verification, incorrect ownership, or altered evidence blocks replay. */
  function blockUnverifiedReplay() {
    const snapshot = pair();

    const replaced = collect(searches(queries, different).candidate).result.artifact;

    const forged = {
      ...snapshot.candidate,
      artifact: replaced,
    };

    const other = {
      ...snapshot.candidate.reference,
      ownerId: "other",
    };

    for (const change of [
      {
        verified: [snapshot.candidate.reference],
      },
      {
        verified: [snapshot.baseline.reference, other],
      },
      {
        candidate: forged,
      },
    ]) {
      expectComparisonResult(
        statistics({
          ...snapshot,
          ...change,
        }),
        {
          status: "blocked",
          reason: "Evidence",
        },
      );
    }
  },
);

it(
  "rejects ambiguous plans and untrusted derived fields",
  /** Invalid comparison settings, supplied estimates, or conflicting trial declarations trigger errors. */
  function rejectAmbiguousBenchmarkPlans() {
    const snapshot = pair();

    const duplicate = {
      ...candidate,
      runId: baseline.runId,
    };

    const invalid = [
      {
        method: "independent",
      },
      {
        candidate: duplicate,
      },
      {
        minimumGain: 0,
      },
      {
        estimate: 42,
      },
    ];

    for (const change of invalid) {
      /** Run the comparison with one invalid change to its declared profile. */
      function compareWithInvalidProfile() {
        return statistics({
          ...snapshot,
          profile: {
            ...profile,
            ...change,
          },
        });
      }

      expectComparisonPlanError(Result.try(compareWithInvalidProfile), "Failure");
    }

    const raw = searches().candidate;

    const repeat = [...raw.profile.repetitions, ...raw.profile.repetitions];

    for (const change of [
      {
        repetitions: repeat,
      },
      {
        exclusions: [
          {
            id: "unknown",
            reason: "Noise",
          },
        ],
      },
      {
        exclusions: [...raw.profile.exclusions, ...raw.profile.exclusions],
      },
      {
        warmup: raw.profile.repetitions,
      },
    ]) {
      /** Collect the candidate with one invalid change to its benchmark plan. */
      function collectInvalidTrialPlan() {
        return collect({
          ...raw,
          profile: {
            ...raw.profile,
            ...change,
          },
        });
      }

      expectTrialPlanError(Result.try(collectInvalidTrialPlan), "Failure");
    }
  },
);

/** Comparison throws for unsupported methods, duplicate run IDs, zero gain thresholds, or supplied estimates. */
function expectComparisonPlanError(observed: Result.Result<unknown, unknown>, expected: "Failure") {
  expect(observed._tag).toBe(expected);
}

/** Collection throws for duplicate trials, unknown or repeated exclusions, or overlapping warm-up IDs. */
function expectTrialPlanError(observed: Result.Result<unknown, unknown>, expected: "Failure") {
  expect(observed._tag).toBe(expected);
}

it(
  "checks the nonnegative domain of required ratio measurements",
  /** Negative probe counts violate the ratio scale for required repetitions. */
  function rejectNegativeRatioMeasurements() {
    const raw = searches().baseline;

    const outcome = {
      _tag: "measured",
      value: -1,
    } as const;

    /** Preserve the trial's identity and record a measurement of negative one probe. */
    function negativeProbeMeasurement(row: NonNullable<typeof raw.repetitions>[number]) {
      return {
        ...row,
        outcome,
      };
    }

    /** Set every baseline repetition's measured probe count to negative one. */
    function assignNegativeProbeCounts() {
      return raw.repetitions.map(negativeProbeMeasurement);
    }

    const repetitions = assignNegativeProbeCounts();

    expectRepetitionScaleViolation(
      collect({
        ...raw,
        repetitions,
      }),
      {
        status: "inconclusive",
        issues: ["repetitions:scale"],
      },
    );
  },
);

/** The inconclusive benchmark flags negative repetition measurements as a scale violation. */
function expectRepetitionScaleViolation(observed: ReturnType<typeof collect>, expected: object) {
  expect(observed).toMatchObject(expected);
}

it(
  "checks stored evidence independently of object field order",
  /** Reordering object fields preserves evidence verification and the comparison report. */
  function ignoreEvidenceFieldOrder() {
    const snapshot = pair();

    /** Reverse object field order while preserving array order and primitive values. */
    function reverseEvidenceFields(_key: string, value: unknown) {
      if (!Predicate.isObject(value)) {
        return value;
      }

      return Object.fromEntries(Object.entries(value).reverse());
    }

    /** Preserve every value but reorder fields at every nesting level before reading the evidence. */
    function reorderedEvidence() {
      return JSON.stringify(snapshot, reverseEvidenceFields);
    }

    expectComparisonResult(statistics(JSON.parse(reorderedEvidence())), statistics(snapshot));
  },
);

/** Pair maximum finite baseline measurements with the supplied candidate value on an interval scale. */
function extremePair(value: number) {
  const metric = {
    ...profile.benchmark.metric,
    scale: "interval",
  } as const;

  const benchmark = {
    ...profile.benchmark,
    metric,
  };

  const { baseline, candidate } = searches();

  /** Apply the interval-scale plan and assign the supplied measurement to every repetition. */
  function replace(raw: typeof baseline, value: number) {
    const outcome = {
      _tag: "measured",
      value,
    } as const;

    /** Keep the trial ID and input while replacing its outcome with the supplied measurement. */
    function measuredIntervalTrial(row: NonNullable<typeof raw.repetitions>[number]) {
      return {
        ...row,
        outcome,
      };
    }

    /** Give every repetition the same supplied interval-scale measurement. */
    function setIntervalMeasurements() {
      return raw.repetitions.map(measuredIntervalTrial);
    }

    const repetitions = setIntervalMeasurements();

    return {
      ...raw,
      profile: benchmark,
      repetitions,
    };
  }

  const snapshot = pair({
    baseline: replace(baseline, Number.MAX_VALUE),
    candidate: replace(candidate, value),
  });

  return {
    ...snapshot,
    profile: {
      ...profile,
      benchmark,
    },
  };
}

it(
  "reports unrepresentable differences without losing finite extreme medians",
  /** The comparison flags overflowing differences but preserves finite extreme uncertainty bounds. */
  function distinguishOverflowFromFiniteGains() {
    expectComparisonFields(statistics(extremePair(-Number.MAX_VALUE)), {
      status: "inconclusive",
      artifact: {
        issues: ["nonfinite-gain"],
      },
    });

    expectComparisonFields(statistics(extremePair(0)), {
      status: "compared",
      artifact: {
        estimate: {
          uncertainty: {
            low: Number.MAX_VALUE,
            high: Number.MAX_VALUE,
          },
        },
      },
    });
  },
);
