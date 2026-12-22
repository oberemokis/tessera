import { Schema as S } from "effect";
import { Output } from "../core/harness.ts";
import { fingerprint, operationHistory } from "./artifacts.ts";
import {
  available,
  blocked,
  checkOutput,
  evidence,
  request,
  Study,
  text,
  verified,
} from "./study.ts";

/** Supply an integer seed from 0 through 4,294,967,295 inclusive. */
const seed = S.Int.check(
  S.isBetween({
    minimum: 0,
    maximum: 0xffffffff,
  }),
);

/** A metric specifies its name, measurement unit, and preferred direction. */
const metric = S.Struct({
  /** The name identifies what the experiment measures. */
  name: text,
  /** Supply the measurement unit for both candidate and control. */
  unit: text,
  /** The direction specifies whether lower or higher values indicate improvement. */
  better: S.Literals([
    /** The candidate must measure strictly below the control to improve. */
    "lower",
    /** The candidate must measure strictly above the control to improve. */
    "higher",
  ]),
});

/** Decode the required fields before comparing the trial inputs. */
const ExperimentProtocolFields = S.Struct({
  /** Supply the common study details alongside the experiment settings. */
  ...Study.fields,

  /** The hypothesis requires the candidate to beat the control on every seed. */
  hypothesis: S.Literal("strict-improvement-per-seed"),

  /** Supply text identifying the inputs for the experiment. */
  inputs: text,

  /** The control identifies the baseline for comparison with the candidate. */
  control: text,

  /** The candidate identifies the alternative and must differ from the control. */
  candidate: text,

  /** The protocol specifies the metric, measurement unit, and preferred direction. */
  metric,

  /** Supply 1 to 128 distinct seeds in trial order. */
  seeds: S.NonEmptyArray(seed).check(S.isUnique(), S.isMaxLength(128)),

  /** Choose between completing every seed and stopping at the first counterexample. */
  stop: S.Literals([
    /** The fixed plan requires trials for every seed, even after counterexamples. */
    "fixed",
    /** Stop when the candidate first ties or loses to the control. */
    "first-counterexample",
  ]),
});

/** Require a candidate text distinct from the control. */
function candidateDiffersFromControl({ control, candidate }: typeof ExperimentProtocolFields.Type) {
  return control !== candidate;
}

/** Version 1 tests strict improvement on every row of the ordered, finite seed plan. */
export const ExperimentProtocol = ExperimentProtocolFields.check(
  S.makeFilter(candidateDiffersFromControl),
);

/** A measured outcome pairs finite control and candidate values. */
const measured = S.TaggedStruct("measured", {
  /** Supply a finite numeric measurement for the control. */
  control: S.Finite,
  /** Supply a finite numeric measurement for the candidate. */
  candidate: S.Finite,
});

/** A failed outcome explains why the trial lacks a valid measurement pair. */
const failed = S.TaggedStruct("failed", {
  /** Supply text explaining why the trial failed. */
  reason: text,
});

/** Retain diagnostic reports even when the tool could not produce a valid pair. */
export const Trial = S.Struct({
  /** Each trial uses version 1 of the trial format. */
  schemaVersion: S.Literal(1),

  /** The seed identifies the planned trial that produced this report. */
  seed,

  /** Every trial supplies report evidence, including trials that fail. */
  report: evidence,

  /** Each outcome supplies paired measurements or a reason for failure. */
  outcome: S.Union([
    /** A measured trial reports finite values for both alternatives. */
    measured,
    /** A failed trial reports a reason instead of paired measurements. */
    failed,
  ]),

  /** Supply text describing uncertainty in the trial outcome. */
  uncertainty: text,
});

/** A trial records its seed, report, outcome, and uncertainty. */
export type Trial = typeof Trial.Type;

/** The trusted caller supplies the task goal, ordered receipts and currently readable evidence. */
export const ExperimentSnapshot = S.Struct({
  /** The protocol defines the comparison, seed order, and stopping rule. */
  protocol: ExperimentProtocol,

  /** The goal determines whether refuting the hypothesis warrants rejection. */
  goal: S.Literals([
    /** Investigation accepts either support or refutation of the hypothesis. */
    "investigate",
    /** Improvement accepts a supported hypothesis and rejects a refuted one. */
    "improve",
  ]),

  /** Supply up to 128 output and trial pairs in execution order. */
  history: S.Array(
    S.Struct({
      /** The output identifies the operation that produced the trial artifact. */
      output: Output,
      /** The trial artifact records the seed, report, outcome, and uncertainty. */
      artifact: Trial,
    }),
  ).check(S.isMaxLength(128)),

  /** Supply currently readable evidence for verifying trial reports. */
  verified,
});

/** A snapshot combines the protocol, goal, ordered trial history, and verified evidence. */
export type ExperimentSnapshot = typeof ExperimentSnapshot.Type;

/** The protocol supplies the experiment's comparison rules and ordered seed plan. */
type Protocol = ExperimentSnapshot["protocol"];

/** Each sample pairs an operation output with its trial artifact. */
type Sample = ExperimentSnapshot["history"][number];

/** Validate the entire experiment snapshot before using the trial results. */
export const decodeExperimentSnapshot = S.decodeUnknownSync(ExperimentSnapshot, {
  onExcessProperty: "error",
});

/** Identify measured ties or losses as counterexamples, ignoring failed trials. */
function counterexample({ metric }: Protocol, { artifact: { outcome } }: Sample) {
  if (outcome._tag === "failed") {
    return false;
  }

  const { control, candidate } = outcome;

  return metric.better === "lower" ? candidate >= control : candidate <= control;
}

/** Throw for seed mismatches, repeated operations, or invalid outputs; return false for unavailable reports. */
function checkHistory({ protocol, history, verified }: ExperimentSnapshot) {
  const operations = operationHistory();

  let previous:
    /** The previous output links each trial request to its predecessor. */
    | Output
    /** A null previous output marks the first trial request. */
    | null = null;

  for (const [index, { output, artifact }] of history.entries()) {
    if (artifact.seed !== protocol.seeds[index]) {
      throw Error("Unexpected trial seed");
    }

    operations.requireNew(output.operationId);

    checkOutput(request(protocol, "trial", previous), output, artifact);

    if (!available(verified, artifact.report)) {
      return false;
    }

    operations.record(output.operationId);

    previous = output;
  }

  return true;
}

/** Prioritize refutation; otherwise report inconclusive for failed trials or supported without them. */
function assessment(history: ExperimentSnapshot["history"], refuted: boolean) {
  // One measured counterexample disproves a universal claim, even with other missing pairs.
  if (refuted) {
    return "refuted";
  }

  /** Return whether the trial reports failure rather than paired measurements. */
  function isFailedTrial({ artifact }: NonNullable<typeof history>[number]) {
    return artifact.outcome._tag === "failed";
  }

  /** Detect a failure in the recorded trial history. */
  function hasFailedTrial() {
    return history.some(isFailedTrial);
  }

  if (hasFailedTrial()) {
    return "inconclusive";
  }

  return "supported";
}

/** Preserve inconclusive assessments, reject refuted improvement claims, and accept other outcomes. */
function verdict(goal: ExperimentSnapshot["goal"], result: ReturnType<typeof assessment>) {
  if (result === "inconclusive") {
    return "inconclusive";
  }

  /** The goal requires improvement and the assessment refutes the hypothesis. */
  function isRefutedImprovement() {
    return goal === "improve" && result === "refuted";
  }

  if (isRefutedImprovement()) {
    return "rejected";
  }

  return "accepted";
}

/** Return the goal-specific verdict, completed experiment artifact, and its fingerprint. */
function finish({ goal, protocol, history }: ExperimentSnapshot, refuted: boolean) {
  const result = assessment(history, refuted);

  const artifact = {
    _tag: "experiment",
    schemaVersion: 1,
    protocol,
    history,
    assessment: result,
    goal,
  } as const;

  return {
    status: verdict(goal, result),
    artifact,
    reference: fingerprint(artifact),
  } as const;
}

/** Bind the next planned seed to its protocol and the preceding receipt. */
function pendingTrial(target: ReturnType<typeof request>, protocol: Protocol, seed: number) {
  return {
    ...target,
    protocol,
    seed,
  };
}

/** Replay without dispatch. Reject stale, reordered or post-stop samples instead of trimming them. */
export function experimentRoute(input: unknown) {
  const snapshot = decodeExperimentSnapshot(input);
  if (!checkHistory(snapshot)) {
    return blocked;
  }

  const { history, protocol } = snapshot;

  /** Return whether the measured candidate ties or loses to the control. */
  function isMeasuredCounterexample(sample: NonNullable<typeof history>[number]) {
    return counterexample(protocol, sample);
  }

  /** Return the first counterexample's zero-based index or minus one if absent. */
  function findFirstCounterexample() {
    return history.findIndex(isMeasuredCounterexample);
  }

  const first = findFirstCounterexample();

  /** The protocol calls for stopping at the first counterexample, and one exists. */
  function hasReachedFirstCounterexampleStop() {
    return protocol.stop === "first-counterexample" && first >= 0;
  }

  if (hasReachedFirstCounterexampleStop()) {
    if (history.length !== first + 1) {
      throw Error("Trial after stop");
    }

    return finish(snapshot, true);
  }

  const seed = protocol.seeds[history.length];
  if (seed === undefined) {
    return finish(snapshot, first >= 0);
  }

  const previous = history.at(-1)?.output ?? null;

  return pendingTrial(request(protocol, "trial", previous), protocol, seed);
}
