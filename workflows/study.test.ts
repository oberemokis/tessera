import { Result } from "effect";
import { expect, it } from "vitest";
import { fingerprint } from "./artifacts.ts";
import {
  decodeExperimentSnapshot,
  experimentRoute,
  type ExperimentSnapshot,
  type Trial,
} from "./experiment.ts";
import { expectRejection, expectRouteError } from "./route-assertions.ts";
import { checkedOutput } from "./harness-fixture.ts";
import { researchRoute } from "./research.ts";
import { request } from "./study.ts";

const scope = {
  schemaVersion: 1,
  protocolVersion: 2,
  projectId: "PROJECT-encoding",
  runId: "RUN-width",
  revision: "a".repeat(40),
} as const;

const source = {
  ownerId: "archive",
  digest: fingerprint("One byte each for count and value"),
};

const research = {
  protocol: {
    ...scope,
    question: "Can we shorten binary rows?",
    sources: [source],
  },
  verified: [source],
  result: null,
};

const citation = {
  source,
  locator: "line 1",
};

const findings = {
  schemaVersion: 1,
  approaches: ["Encode runs as count and value pairs"],
  findings: [
    {
      claim: "A run costs two bytes.",
      citations: [citation],
    },
  ],
  uncertainties: ["The run length distribution is unknown."],
  hypotheses: ["Encoding each row reduces its size."],
};

/**
 * Require a completed investigation before reading its artifact.
 * @param observed - The research or trial decision under test.
 * @param expected - The required acceptance status.
 * @returns Narrows the observed decision to its accepted result.
 */
function expectAccepted<
  Decision extends
    /** A trial decision must be accepted before its measurements can be inspected. */
    | ReturnType<typeof experimentRoute>
    /** A research decision must be accepted before reading the cited findings. */
    | ReturnType<typeof researchRoute>,
>(
  observed: Decision,
  expected: "accepted",
): asserts observed is Decision & Record<"status", "accepted"> {
  expect(observed.status).toBe(expected);
}

/** Attach checked output to supplied or default findings, throwing if research isn't ready. */
function investigate(artifact = findings) {
  const request = researchRoute(research);
  if (request.status !== "ready") {
    throw Error("Missing research request");
  }

  const output = checkedOutput(request, fingerprint(artifact));

  return {
    ...research,
    result: {
      output,
      artifact,
    },
  };
}

it(
  "finish a cited investigation without requesting a change",
  /** Accept and replay cited research without requesting a change. */
  function completeCitedResearch() {
    const snapshot = investigate();

    const decision = researchRoute(snapshot);

    expectAccepted(decision, "accepted");

    expectResearchDetailsPreserved(decision.artifact, {
      protocol: research.protocol,
      result: snapshot.result,
    });

    expectArtifactFingerprint(decision.reference, fingerprint(decision.artifact));

    expectStableResearchReplay(researchRoute(JSON.parse(JSON.stringify(snapshot))), decision);
  },
);

/** The accepted research artifact preserves the protocol, output, and findings. */
function expectResearchDetailsPreserved(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** The research reference matches the fingerprint of the entire accepted artifact. */
function expectArtifactFingerprint(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** Replaying the snapshot after JSON serialization reproduces the same research decision. */
function expectStableResearchReplay(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

it(
  "require the authorized source owner and content before dispatch and replay",
  /** Require matching source ownership and content before research dispatch and replay. */
  function requireSourceAuthorization() {
    const other = {
      ...source,
      ownerId: "another",
    };

    for (const snapshot of [research, investigate()]) {
      expectWrongOwnerBlocked(
        researchRoute({
          ...snapshot,
          verified: [other],
        }).status,
        "blocked",
      );

      expectMissingAccessBlocked(
        researchRoute({
          ...snapshot,
          verified: [],
        }).status,
        "blocked",
      );
    }
  },
);

/** Matching content under another owner blocks research dispatch and replay. */
function expectWrongOwnerBlocked(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** An empty authorization list blocks research dispatch and replay. */
function expectMissingAccessBlocked(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

it(
  "require coverage of every pinned source even when the cited source is valid",
  /** Require citations for both declared sources despite one valid citation. */
  function requireEverySourceCitation() {
    const sources = [
      source,
      {
        ...source,
        digest: fingerprint("Independent observation"),
      },
    ];

    const protocol = {
      ...research.protocol,
      sources,
    };

    const study = {
      ...research,
      protocol,
      verified: sources,
    };

    const target = researchRoute(study);
    if (target.status !== "ready") {
      throw Error("Missing multi-source request");
    }

    const output = checkedOutput(target, fingerprint(findings));

    const result = {
      output,
      artifact: findings,
    };

    /** Submit two-source research with findings that cite only the first source. */
    function submitPartiallyCitedResearch() {
      return researchRoute({
        ...study,
        result,
      });
    }

    expectRouteError(Result.try(submitPartiallyCitedResearch), "Missing citation");
  },
);

it(
  "reject uncited findings, undeclared sources and changed interpretations",
  /** Reject uncited claims, undeclared sources, and hypotheses altered after checking. */
  function rejectUncitedOrAlteredFindings() {
    const foreign = {
      ...citation,
      source: {
        ...source,
        digest: "b".repeat(64),
      },
    };

    const altered = {
      ...findings,
      hypotheses: ["All encodings succeed."],
    };

    for (const citations of [[], [foreign], [citation, foreign]]) {
      const snapshot = {
        ...findings,
        findings: [
          {
            claim: "Cheap.",
            citations,
          },
        ],
      };

      /** Submit findings with no citations or with an undeclared source. */
      function submitInvalidCitations() {
        return researchRoute(investigate(snapshot));
      }

      expectRejection(Result.try(submitInvalidCitations), "Failure");
    }

    const { result } = investigate();

    /** Submit a changed hypothesis with the original research receipt. */
    function submitAlteredHypothesis() {
      return researchRoute({
        ...research,
        result: {
          ...result,
          artifact: altered,
        },
      });
    }

    expectRejection(Result.try(submitAlteredHypothesis), "Failure");
  },
);

const protocol = {
  ...scope,
  question: "Is run-length encoding always smaller?",
  hypothesis: "strict-improvement-per-seed",
  inputs: "Four binary digits of the seed, padded on the left. One byte per digit.",
  control: "Raw row",
  candidate: "One byte each for count and value per run",
  metric: {
    name: "length",
    unit: "bytes",
    better: "lower",
  },
  seeds: [0, 5, 16],
  stop: "fixed",
} as const;

/** Start an investigation with the test protocol, no trials, and no verified evidence. */
function start() {
  return {
    protocol,
    goal: "investigate",
    history: [],
    verified: [],
  };
}

const limitation = "Other rows were not sampled. No population estimate.";

/** Decode one binary digit as the value of its control byte. */
function bitValue(digit: string) {
  return Number(digit);
}

/**
 * Store one byte per digit, including leading zeroes.
 * @param row Binary digits in the protocol's input order.
 * @returns Uncompressed bytes for the control measurement.
 */
function rawRow(row: string) {
  return Uint8Array.from(row, bitValue);
}

/** Return the run length followed by its numeric bit value. */
function encodeRunPair(run: string) {
  return [run.length, Number(run[0])];
}

/**
 * Encode each maximal run as two bytes in input order.
 * @param row Binary digits of the four-bit trial.
 * @returns Alternating run lengths and bit values.
 */
function runLengthBytes(row: string) {
  const runs = row.match(/0+|1+/gu) ?? [];

  return Uint8Array.from(runs.flatMap(encodeRunPair));
}

/** Measure both representations of the same four-bit row. */
function measureRow(row: string) {
  return {
    _tag: "measured",
    control: rawRow(row).byteLength,
    candidate: runLengthBytes(row).byteLength,
  } as const;
}

/** Record a failed trial without inventing a measurement for an oversized row. */
function oversizedRow() {
  return {
    _tag: "failed",
    reason: "Row exceeds four bits",
  } as const;
}

/** Keep out-of-protocol seeds in the trial history instead of truncating their bits. */
function encode(seed: number) {
  const row = seed.toString(2).padStart(4, "0");

  // Truncating extra bits would record a measurement for a different seed.
  if (row.length !== 4) {
    return oversizedRow();
  }

  return measureRow(row);
}

/** Return a trial with the seed, outcome, lab report reference, and sampling limitation. */
function observe(seed: number): Trial {
  const outcome = encode(seed);

  const report = {
    ownerId: "lab",
    digest: fingerprint({
      seed,
      outcome,
    }),
  };

  return {
    schemaVersion: 1,
    seed,
    outcome,
    report,
    uncertainty: limitation,
  };
}

/** Append the checked trial to history and its report to verified evidence. */
function append(snapshot: ExperimentSnapshot, target: ReturnType<typeof request>, seed: number) {
  const artifact = observe(seed);

  const output = checkedOutput(target, fingerprint(artifact));

  return {
    ...snapshot,
    verified: [...snapshot.verified, artifact.report],
    history: [
      ...snapshot.history,
      {
        output,
        artifact,
      },
    ],
  };
}

/** Decode the snapshot and record the next trial, throwing if none is ready. */
function record(input: unknown) {
  const snapshot = decodeExperimentSnapshot(input);

  const next = experimentRoute(snapshot);
  if (next.status !== "ready") {
    throw Error("Missing trial request");
  }

  return append(snapshot, next, next.seed);
}

/** Record all three planned trials in order, including the failed measurement. */
function collect() {
  const first = record(start());

  const second = record(first);

  return record(second);
}

it(
  "retain actual paired sizes, a failed trial and uncertainty in a valid refutation",
  /** Preserve paired byte counts, failure details, and uncertainty when accepting a refutation. */
  function retainRefutationEvidence() {
    const snapshot = collect();

    const result = experimentRoute(snapshot);

    expectAccepted(result, "accepted");

    expectRefutedClaim(result, "refuted", protocol);

    /** Extract the paired measurements or failure from one trial. */
    function trialOutcome({ artifact }: (typeof snapshot.history)[number]) {
      return artifact.outcome;
    }

    /** Preserve trial outcomes in history order. */
    function trialOutcomes(history: Readonly<typeof snapshot.history>) {
      return history.map(trialOutcome);
    }

    expectMeasuredSizesAndFailure(trialOutcomes(result.artifact.history), [
      {
        _tag: "measured",
        control: 4,
        candidate: 2,
      },
      {
        _tag: "measured",
        control: 4,
        candidate: 8,
      },
      {
        _tag: "failed",
        reason: "Row exceeds four bits",
      },
    ]);

    /** Extract the uncertainty statement from this trial's artifact. */
    function trialUncertainty({ artifact }: (typeof snapshot.history)[number]) {
      return artifact.uncertainty;
    }

    /** Read the uncertainty recorded for each trial. */
    function trialUncertainties(history: Readonly<typeof snapshot.history>) {
      return history.map(trialUncertainty);
    }

    expectLimitationsPreserved(trialUncertainties(result.artifact.history), [
      limitation,
      limitation,
      limitation,
    ]);

    expectTrialHistoryPreserved(result.artifact.history, snapshot.history);

    expectStableExperimentReplay(experimentRoute(JSON.parse(JSON.stringify(snapshot))), result);

    /** Refutation retains the original protocol as evidence. */
    function expectRefutedClaim(
      observed: Extract<typeof result, Record<"artifact", unknown>>,
      expectedAssessment: string,
      expectedProtocol: unknown,
    ) {
      expect(observed.artifact.assessment).toBe(expectedAssessment);
      expect(observed.artifact.protocol).toEqual(expectedProtocol);
    }
  },
);

/** Four-byte rows encode to two and eight bytes; the third exceeds four bits. */
function expectMeasuredSizesAndFailure(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Each trial, even the failed one, retains the same sampling limitation. */
function expectLimitationsPreserved(observed: readonly string[], expected: readonly string[]) {
  expect(observed).toEqual(expected);
}

/** The accepted artifact preserves every trial and receipt in order. */
function expectTrialHistoryPreserved(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Replaying the experiment after a JSON round trip reproduces the same decision. */
function expectStableExperimentReplay(
  observed: ReturnType<typeof experimentRoute>,
  expected: unknown,
) {
  expect(observed).toEqual(expected);
}

it(
  "reject a demand for improvement with exactly the same evidence",
  /** Accept the refutation for investigation but reject improvement on identical evidence. */
  function rejectRefutedImprovement() {
    const snapshot = collect();

    const negative = experimentRoute(snapshot);

    const delivery = experimentRoute({
      ...snapshot,
      goal: "improve",
    });

    expectRefutationPolicy(negative, delivery, "accepted", {
      status: "rejected",
      artifact: {
        assessment: "refuted",
        history: snapshot.history,
        goal: "improve",
      },
    });

    /** A refutation can complete an investigation but cannot prove an improvement. */
    function expectRefutationPolicy(
      observedNegative: typeof negative,
      observedDelivery: typeof delivery,
      expectedInvestigation: string,
      expectedDelivery: object,
    ) {
      expect(observedNegative.status).toBe(expectedInvestigation);

      expect(observedDelivery).toMatchObject(expectedDelivery);
    }
  },
);

/**
 * Check the next planned seed before recording a trial.
 * @param observed - The experiment route after the preceding sample.
 * @param expected - The exact seed required by the protocol.
 * @returns Narrows the route to a pending trial with a checked seed.
 */
function expectSeedRequest(
  observed: ReturnType<typeof experimentRoute>,
  expected: number,
): asserts observed is Extract<ReturnType<typeof experimentRoute>, Record<"status", "ready">> {
  expect(observed).toMatchObject({
    status: "ready",
    seed: expected,
  });
}

it(
  "require every planned improvement, including the final observation",
  /** Require both planned seeds to show improvement before accepting the claim. */
  function requireAllPlannedImprovements() {
    const plan = {
      ...start(),
      goal: "improve",
      protocol: {
        ...protocol,
        seeds: [0, 15],
      },
    };

    const first = record(plan);

    const next = experimentRoute(first);

    expectSeedRequest(next, 15);

    const second = append(first, next, next.seed);

    expectExperimentVerdict(experimentRoute(second), {
      status: "accepted",
      artifact: {
        assessment: "supported",
      },
    });
  },
);

/**
 * Check the conclusion reached from the recorded trials.
 * @param observed - Replayed experiment route.
 * @param expected - Required verdict fields.
 * @returns Nothing; a mismatch fails the test.
 */
function expectExperimentVerdict(observed: ReturnType<typeof experimentRoute>, expected: object) {
  expect(observed).toMatchObject(expected);
}

it(
  "count a tie as a counterexample and honor the early stop",
  /** Treat equal sizes as a counterexample and reject trials after stopping. */
  function stopAtFirstTie() {
    const plan = {
      ...protocol,
      seeds: [3, 5],
      stop: "first-counterexample",
    };

    const first = record({
      ...start(),
      protocol: plan,
    });

    expectExperimentVerdict(experimentRoute(first), {
      status: "accepted",
      artifact: {
        assessment: "refuted",
      },
    });

    const previous = first.history[0]?.output;
    if (!previous) {
      throw Error("Missing first receipt");
    }

    const extra = request(first.protocol, "trial", previous);

    const overrun = append(first, extra, 5);

    /** Replay a history that adds seed 5 after the tie. */
    function submitTrialAfterStop() {
      return experimentRoute(overrun);
    }

    expectRouteError(Result.try(submitTrialAfterStop), "Trial after stop");
  },
);

it(
  "never use an execution failure as a counterexample or a successful sample",
  /** Count failed trials as neither counterexamples nor successful measurements. */
  function excludeFailedMeasurements() {
    const first = record({
      ...start(),
      protocol: {
        ...protocol,
        seeds: [16, 0],
      },
    });

    const result = record(first);

    for (const goal of ["investigate", "improve"]) {
      expectExperimentVerdict(
        experimentRoute({
          ...result,
          goal,
        }),
        {
          status: "inconclusive",
          artifact: {
            assessment: "inconclusive",
            history: result.history,
          },
        },
      );
    }
  },
);

it(
  "use the declared direction when testing for an increase",
  /** Treat longer encodings as improvements when the protocol favors higher values. */
  function testStrictSizeIncrease() {
    const plan = {
      ...protocol,
      question: "Is the encoded row strictly longer?",
      metric: {
        ...protocol.metric,
        better: "higher",
      },
      seeds: [5, 0],
      stop: "first-counterexample",
    };

    const first = record({
      ...start(),
      protocol: plan,
    });

    const next = experimentRoute(first);

    expectSeedRequest(next, 0);

    const second = append(first, next, next.seed);

    expectExperimentVerdict(experimentRoute(second), {
      status: "accepted",
      artifact: {
        assessment: "refuted",
      },
    });
  },
);

it(
  "reject reordered evidence, reused operations and modified outcomes",
  /** Reject reordered seeds, repeated operation IDs, and altered trial outcomes. */
  function rejectTamperedTrialHistory() {
    const snapshot = collect();

    const [leftEntry, rightEntry] = snapshot.history;

    /** Require both trial records before constructing a tampered history. */
    function requiredTrial(value: typeof leftEntry) {
      if (!value) {
        throw Error("Expected paired trials");
      }

      return value;
    }

    const first = requiredTrial(leftEntry);

    const second = requiredTrial(rightEntry);

    const output = {
      ...second.output,
      operationId: first.output.operationId,
    };

    const artifact = {
      ...first.artifact,
      outcome: second.artifact.outcome,
    };

    /** Replay the experiment with replacement history, keeping all other snapshot details unchanged. */
    function replay(history: ExperimentSnapshot["history"]) {
      return experimentRoute({
        ...snapshot,
        history,
      });
    }

    /** Replay the second trial before the first. */
    function replayReversedTrials() {
      return replay([second, first]);
    }

    expectRouteError(Result.try(replayReversedTrials), "Unexpected trial seed");

    /** Replay both trials using the first trial's operation ID for each. */
    function replayReusedOperation() {
      return replay([
        first,
        {
          ...second,
          output,
        },
      ]);
    }

    expectRouteError(Result.try(replayReusedOperation), "Repeated operation");

    /** Replay only the first trial with the second trial's outcome. */
    function replaySubstitutedOutcome() {
      return replay([
        {
          ...first,
          artifact,
        },
      ]);
    }

    expectRouteError(Result.try(replaySubstitutedOutcome), "Changed study artifact");
  },
);

it(
  "block both progress and acceptance after losing evidence",
  /** Block further trials and final acceptance when report authorization disappears. */
  function blockTrialsWithoutEvidence() {
    for (const snapshot of [record(start()), collect()]) {
      expectMissingReportBlocked(
        experimentRoute({
          ...snapshot,
          verified: snapshot.verified.slice(1),
        }).status,
        "blocked",
      );
    }
  },
);

/** Losing access to the first report blocks both progress and acceptance. */
function expectMissingReportBlocked(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

it(
  "reject stale trials after changing any part of the frozen protocol or run",
  /** Reject recorded trials after changes to the protocol or run. */
  function rejectStaleTrialReceipts() {
    const snapshot = record(start());

    const changes = [
      {
        protocolVersion: 3,
      },
      {
        runId: "RUN-other",
      },
      {
        revision: "c".repeat(40),
      },
      {
        control: "Packed bits",
      },
      {
        seeds: [0, 5],
      },
      {
        stop: "first-counterexample",
      },
      {
        metric: {
          ...protocol.metric,
          better: "higher",
        },
      },
    ];

    for (const change of changes) {
      /** Replay the recorded trial after changing one protocol setting. */
      function replayWithChangedProtocol() {
        return experimentRoute({
          ...snapshot,
          protocol: {
            ...protocol,
            ...change,
          },
        });
      }

      expectRejection(Result.try(replayWithChangedProtocol), "Failure");
    }
  },
);

it(
  "reject duplicate seeds, absent controls, invalid versions and injected verdicts",
  /** Reject invalid seed lists, comparisons, versions, hypotheses, and caller-supplied assessments. */
  function rejectInvalidExperimentProtocols() {
    const changes = [
      {
        seeds: [1, 1],
      },
      {
        seeds: [],
      },
      {
        candidate: protocol.control,
      },
      {
        control: " ",
      },
      {
        schemaVersion: 2,
      },
      {
        hypothesis: "improves-on-average",
      },
      {
        protocolVersion: 0,
      },
      {
        assessment: "supported",
      },
    ];

    for (const change of changes) {
      /** Request the first trial after introducing one invalid protocol change. */
      function startWithInvalidProtocol() {
        return experimentRoute({
          ...start(),
          protocol: {
            ...protocol,
            ...change,
          },
        });
      }

      expectRejection(Result.try(startWithInvalidProtocol), "Failure");
    }
  },
);
