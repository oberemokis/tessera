import { jsonDigest } from "../digest.ts";
import { isDeepStrictEqual } from "node:util";
import { Schema as S } from "effect";
import { Evaluation } from "./evidence.ts";

/** Supply trimmed, nonblank text containing at most 4096 UTF-16 code units. */
const text = S.String.check(S.isTrimmed(), S.isPattern(/\S/u), S.isMaxLength(4096));

const { verified } = Evaluation.fields;

/** Use the verified artifact's digest format for benchmark inputs and results. */
const digest = verified.value.fields.digest;

/** Specify the benchmark hardware, runtime, and positive integer concurrency level. */
const environment = S.Struct({
  /** Describe the hardware that runs the benchmark. */
  hardware: text,

  /** Identify the runtime that executes the benchmark. */
  runtime: text,

  /** Specify benchmark concurrency as a positive integer. */
  concurrency: S.Int.check(S.isGreaterThan(0)),
});

/** Supply the metric's name, unit, and measurement scale. */
const metric = S.Struct({
  /** Name the quantity the benchmark measures. */
  name: text,

  /** Specify the unit for recorded benchmark measurements. */
  unit: text,

  /** Choose an ordinal, interval, or ratio scale for the metric. */
  scale: S.Literals([
    /** Use an ordinal scale to rank observations without assuming equal spacing. */
    "ordinal",
    /** Use an interval scale to compare differences between measurements. */
    "interval",
    /** Use a ratio scale for measurements with a meaningful zero. */
    "ratio",
  ]),
});

/** Supply a trial identifier and the digest of its input. */
const trial = S.Struct({
  /** Identify the trial within the benchmark plan. */
  id: text,
  /** Supply the digest that identifies the trial's input. */
  input: digest,
});

/** Identify a measured trial to exclude and explain why. */
const exclusion = S.Struct({
  /** Name the measured trial to exclude from analysis. */
  id: text,
  /** Explain why the benchmark excludes this measured trial. */
  reason: text,
});

/** Allow at most 4,096 entries in each trial, sample or exclusion list. */
const bounded = S.isMaxLength(4096);

/** Specify the project, workload, dataset, environment, metric, ordered trials, and exclusions. */
const plan = S.Struct({
  /** Use version 1 of the benchmark plan format. */
  schemaVersion: S.Literal(1),

  /** Name the project that the benchmark evaluates. */
  project: text,

  /** Identify the benchmark workload by its content digest. */
  workload: digest,

  /** Supply the content digest of the benchmark dataset. */
  dataset: digest,

  /** Specify the hardware, runtime, and concurrency for this benchmark. */
  environment,

  /** Define what the benchmark measures, including its unit and scale. */
  metric,

  /** List up to 4096 warm-up trials in execution order. */
  warmup: S.Array(trial).check(bounded),

  /** List 1 to 4096 measured trials in execution order. */
  repetitions: S.Array(trial).check(S.isMinLength(1), bounded),

  /** List up to 4096 trial exclusions with their reasons. */
  exclusions: S.Array(exclusion).check(bounded),
});

/** Identify the measured trial named by an exclusion, independent of its reason. */
function excludedTrialId({ id }: typeof exclusion.Type) {
  return id;
}

/** Use the same exclusion set when checking the plan and ignoring captured outcomes. */
function excludedTrials(exclusions: (typeof plan.Type)["exclusions"]) {
  return new Set(exclusions.map(excludedTrialId));
}

/** Require unique trial IDs and distinct repetition exclusions that leave at least one repetition. */
function unambiguous({ warmup, repetitions, exclusions }: typeof plan.Type) {
  /** Return the identifier of this planned measurement trial. */
  function repetitionId({ id }: NonNullable<typeof repetitions>[number]) {
    return id;
  }

  /** Preserve every repetition ID so duplicates remain visible. */
  function repetitionIds() {
    return repetitions.map(repetitionId);
  }

  const ids = new Set(repetitionIds());

  const excluded = excludedTrials(exclusions);

  /** Exclusion IDs repeat, or their distinct count matches or exceeds the distinct repetition count. */
  function hasDuplicateOrExcessExclusions() {
    return excluded.size !== exclusions.length || excluded.size >= ids.size;
  }

  if (hasDuplicateOrExcessExclusions()) {
    return false;
  }

  /** Return whether this exclusion names a planned repetition. */
  function namesMeasuredTrial({ id }: NonNullable<typeof exclusions>[number]) {
    return ids.has(id);
  }

  /** Require each exclusion to match a measured trial. */
  function allExclusionsMeasured() {
    return exclusions.every(namesMeasuredTrial);
  }

  if (!allExclusionsMeasured()) {
    return false;
  }

  for (const { id } of warmup) {
    ids.add(id);
  }

  return ids.size === warmup.length + repetitions.length;
}

/** Ordered inputs for each phase. Exclusions name measured trials, never warm-up rows. */
export const BenchmarkProfile = plan.check(S.makeFilter(unambiguous));

/** Supply a benchmark plan with unique trial IDs and at least one unexcluded repetition. */
export type BenchmarkProfile = typeof BenchmarkProfile.Type;

/** A build is content-addressed; a run identifies one collection of its measurements. */
export const Variant = S.Struct({
  /** Identify one collection of measurements for this build. */
  runId: text,
  /** Identify the measured build by its content digest. */
  build: digest,
});

/** Report a successful trial with a finite numeric measurement. */
const measured = S.TaggedStruct("measured", {
  /** Supply a finite number as the observed metric value. */
  value: S.Finite,
});

/** Report a failed trial and explain the failure. */
const failed = S.TaggedStruct("failed", {
  /** Give a nonblank reason for the trial failure. */
  reason: text,
});

/** Pair a trial ID and input digest with its observed outcome. */
const sample = S.Struct({
  /** Supply the sampled trial's identifier and input digest. */
  ...trial.fields,
  /** Report either a finite measurement or a reason for failure. */
  outcome: S.Union([
    /** Provide the finite value from a successful measurement. */
    measured,
    /** Explain why the trial failed to produce a measurement. */
    failed,
  ]),
});

/** Supply the profile, run ID, build digest, and samples from both phases. */
const artifact = S.Struct({
  /** Provide the benchmark plan that defines the expected trials. */
  profile: BenchmarkProfile,

  /** Supply the run ID and the measured build's digest. */
  variant: Variant,

  /** Provide up to 4096 observed warm-up samples in order. */
  warmup: S.Array(sample).check(bounded),

  /** Supply up to 4096 samples from the repetition phase. */
  repetitions: S.Array(sample).check(bounded),
});

/** A raw result and its private store reference survive even an inconclusive comparison. */
export const BenchmarkResult = S.Struct({
  /** Identify the privately stored capture by owner and digest. */
  reference: verified.value,
  /** Supply the raw benchmark capture alongside its private storage reference. */
  artifact,
});

/** Provide a benchmark profile, run identity, build digest, and both sample sequences. */
type Capture = typeof artifact.Type;

/** Reject a capture without its owner or with unrecognized fields. */
const decode = S.decodeUnknownSync(
  S.Struct({
    /** Identify the owner of the submitted benchmark capture. */
    ownerId: text,
    /** Submit the raw benchmark capture without undeclared properties. */
    artifact,
  }),
  {
    onExcessProperty: "error",
  },
);

/** Return the hexadecimal SHA-256 digest of the capture's compact JSON representation. */
function identity(raw: Capture) {
  // Strict decoding restores schema field order before hashing the compact JSON.
  return jsonDigest(raw);
}

/** Recheck both the captured bytes and the current authorized read before analysis. */
export function readable(result: typeof BenchmarkResult.Type, reads: typeof verified.Type) {
  /** Return whether this authorized read exactly matches the benchmark's storage reference. */
  function matchesBenchmarkReference(ref: NonNullable<typeof reads>[number]) {
    return isDeepStrictEqual(ref, result.reference);
  }

  /** Check for a reading backed by the requested reference. */
  function hasBenchmarkReading() {
    return reads.some(matchesBenchmarkReference);
  }

  if (!hasBenchmarkReading()) {
    return false;
  }

  return result.reference.digest === identity(result.artifact);
}

/** Report the first included measurement that violates the metric's scale. */
function measurementIssue(
  outcome: Capture["warmup"][number]["outcome"],
  metric: Capture["profile"]["metric"],
) {
  if (outcome._tag === "failed") {
    return "failed";
  }

  /** The metric uses a ratio scale and the measurement is negative. */
  const hasNegativeRatioMeasurement = () => metric.scale === "ratio" && outcome.value < 0;

  if (hasNegativeRatioMeasurement()) {
    return "scale";
  }

  return null;
}

/** Return the phase's first issue or null, ignoring outcomes of excluded trials. */
function phaseIssue(
  raw: Capture,
  phase:
    /** Select the warm-up phase to validate its samples against the plan. */
    | "warmup"
    /** Select the repetition phase to validate measured trials against the plan. */
    | "repetitions",
) {
  const expected = raw.profile[phase];
  const rows = raw[phase];
  if (expected.length !== rows.length) {
    return "count";
  }

  const exclusions = excludedTrials(raw.profile.exclusions);

  for (const [index, { id, input, outcome }] of rows.entries()) {
    const trial = expected[index];

    /** The sample's ID or input digest differs from the plan at this position. */
    function mismatchesTrialIdOrInput() {
      return trial?.id !== id || trial.input !== input;
    }

    if (mismatchesTrialIdOrInput()) {
      return "input";
    }

    if (exclusions.has(id)) {
      continue;
    }

    const issue = measurementIssue(outcome, raw.profile.metric);
    if (issue) {
      return issue;
    }
  }

  return null;
}

/** Recompute completeness from the original observations, never a stored verdict. */
export function benchmarkIssues(raw: Capture) {
  const issues: string[] = [];

  for (const phase of ["warmup", "repetitions"] as const) {
    const issue = phaseIssue(raw, phase);

    if (issue) {
      issues.push(`${phase}:${issue}`);
    }
  }

  return issues;
}

/** Bind the raw trials to their owner before checking completeness. */
function measuredResult(ownerId: string, artifact: Capture) {
  const reference = {
    ownerId,
    digest: identity(artifact),
  };

  return {
    reference,
    artifact,
  } as const;
}

/** A capture always carries the validated result, even if its measurements are inconclusive. */
type BenchmarkReport = {
  /** Indicate whether every measurement can be used. */
  readonly status:
    /** All phases satisfied the capture requirements. */
    | "complete"
    /** At least one phase failed validation. */
    | "inconclusive";
  /** List each reason the measurements cannot support a comparison. */
  readonly issues: string[];
  /** Retain the captured artifact and its owner-bound reference. */
  readonly result: ReturnType<typeof measuredResult>;
};

/** Preserve the capture alongside every reason it cannot support a comparison. */
function inconclusiveCapture(result: ReturnType<typeof measuredResult>, issues: string[]) {
  return {
    status: "inconclusive",
    issues,
    result,
  } as const;
}

/** Report a complete capture with the successful validation's empty issue list. */
function completeCapture(result: ReturnType<typeof measuredResult>, issues: string[]) {
  return {
    status: "complete",
    issues,
    result,
  } as const;
}

/** Check one trusted capture without requiring another build or a statistical comparison. */
export function benchmark(input: unknown): BenchmarkReport {
  const { ownerId, artifact } = decode(input);

  const result = measuredResult(ownerId, artifact);

  const issues = benchmarkIssues(artifact);

  return issues.length ? inconclusiveCapture(result, issues) : completeCapture(result, issues);
}
