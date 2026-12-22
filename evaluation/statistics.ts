import { isDeepStrictEqual } from "node:util";
import { Schema as S } from "effect";
import {
  benchmarkIssues,
  BenchmarkProfile,
  BenchmarkResult,
  readable,
  Variant,
} from "./benchmark.ts";
import { Evaluation } from "./evidence.ts";

/** Decode the required fields before comparing run identifiers. */
const StatisticsProfileFields = S.Struct({
  /** Use version 1 of the statistics profile. */
  schemaVersion: S.Literal(1),

  /** Supply the fixed benchmark plan shared by both runs. */
  benchmark: BenchmarkProfile,

  /** Supply the variant that establishes the baseline for measuring gains. */
  baseline: Variant,

  /** Supply the candidate variant to compare against the baseline. */
  candidate: Variant,

  /** Measure improvement using the median of paired gains. */
  method: S.Literal("paired-median"),

  /** Specify whether lower or higher metric values indicate improvement. */
  better: S.Literals([
    /** Treat lower candidate values as improvements over the baseline. */
    "lower",
    /** Treat higher candidate values as improvements over the baseline. */
    "higher",
  ]),

  /** Supply a finite, positive gain threshold in the metric's units. */
  minimumGain: S.Finite.check(S.isGreaterThan(0)),
});

/** A comparison between two observations of the same run is invalid. */
function comparesDistinctRuns({ baseline, candidate }: typeof StatisticsProfileFields.Type) {
  return baseline.runId !== candidate.runId;
}

/** Compare distinct runs against one fixed plan. The gain threshold uses the metric's unit. */
export const StatisticsProfile = StatisticsProfileFields.check(S.makeFilter(comparesDistinctRuns));

/** Supply the statistics profile, both benchmark results, and evaluation verification data. */
const snapshot = S.Struct({
  /** Supply the benchmark plan, run variants, comparison method, direction, and gain threshold. */
  profile: StatisticsProfile,

  /** Supply the benchmark result for the baseline run. */
  baseline: BenchmarkResult,

  /** Supply the benchmark result for the candidate run. */
  candidate: BenchmarkResult,

  /** Supply verification data to assess whether both benchmark results are readable. */
  verified: Evaluation.fields.verified,
});

/** Require a complete, strictly shaped statistics snapshot before comparing runs. */
const decode = S.decodeUnknownSync(snapshot, {
  onExcessProperty: "error",
});

/** Provide the statistics profile and both benchmark results without verification data. */
type Comparison = Omit<typeof snapshot.Type, "verified">;

/** Choose the baseline for reference or the candidate for evaluation. */
type Side =
  /** Select the baseline run as the comparison reference. */
  | "baseline"
  /** Select the candidate run to evaluate against the baseline. */
  | "candidate";

/** Collect benchmark issues and variant or plan mismatches for one comparison side. */
function issuesFor(comparison: Comparison, side: Side) {
  const { profile } = comparison;
  const { artifact } = comparison[side];

  const issues = benchmarkIssues(artifact);

  if (!isDeepStrictEqual(artifact.variant, profile[side])) {
    issues.push("variant");
  }

  if (!isDeepStrictEqual(artifact.profile, profile.benchmark)) {
    issues.push("profile");
  }

  /** Prefix each issue with its comparison side followed by a colon. */
  function prefixIssueWithSide(issue: string) {
    return `${side}:${issue}`;
  }

  return issues.map(prefixIssueWithSide);
}

/** Flag run issues, ordinal metrics, and fewer than three planned pairs after exclusions. */
function assumptions(comparison: Comparison) {
  const issues = [...issuesFor(comparison, "baseline"), ...issuesFor(comparison, "candidate")];

  const { metric, repetitions, exclusions } = comparison.profile.benchmark;

  if (metric.scale === "ordinal") {
    issues.push("scale");
  }

  if (repetitions.length - exclusions.length < 3) {
    issues.push("insufficient-pairs");
  }

  return issues;
}

/** Sort included pairs' gains, throwing for missing measurements and returning null for nonfinite differences. */
function pairedGains({ profile, baseline, candidate }: Comparison) {
  /** Extract the repetition identifier from each benchmark exclusion. */
  function excludedRepetitionId({ id }: NonNullable<typeof profile.benchmark.exclusions>[number]) {
    return id;
  }

  /** Read trial identifiers removed from the comparison. */
  function excludedRepetitions() {
    return profile.benchmark.exclusions.map(excludedRepetitionId);
  }

  const excluded = new Set(excludedRepetitions());

  const gains: number[] = [];

  for (const [index, left] of baseline.artifact.repetitions.entries()) {
    if (excluded.has(left.id)) {
      continue;
    }

    const right = candidate.artifact.repetitions[index];

    /** Use only measured outcomes when comparing an included pair. */
    function measuredValue(value: typeof right) {
      if (value?.outcome._tag !== "measured") {
        throw Error("Unchecked pair");
      }

      return value.outcome.value;
    }

    const baselineValue = measuredValue(left);

    const candidateValue = measuredValue(right);

    const difference =
      profile.better === "lower" ? baselineValue - candidateValue : candidateValue - baselineValue;
    if (!Number.isFinite(difference)) {
      return null;
    }

    gains.push(difference);
  }

  /** Order gains from smallest to largest. */
  function compareGainsAscending(a: number, b: number) {
    return a - b;
  }

  return gains.sort(compareGainsAscending);
}

/**
 * Find the middle observation or the midpoint of the central pair.
 * @param ordered At least two finite observations in ascending order.
 * @returns The sample median; throws if either central input is missing.
 */
function median(ordered: readonly number[]) {
  const middle = Math.floor(ordered.length / 2);

  const upper = ordered[middle];
  const lower = ordered[middle - 1];

  /** Reject a missing neighbor even for an odd number of samples. */
  function medianSample(value: typeof upper) {
    if (value === undefined) {
      throw Error("Insufficient samples");
    }

    return value;
  }

  const right = medianSample(upper);

  const left = medianSample(lower);
  if (ordered.length % 2) {
    return right;
  }

  // Avoid overflow when both central observations are near the finite limit.
  const sum = left + right;

  return Number.isFinite(sum) ? sum / 2 : left / 2 + right / 2;
}

/** Classify the target as met, missed, or unstable across single-pair omissions. */
function target(low: number, high: number, minimum: number) {
  if (low >= minimum) {
    return "met";
  }

  if (high < minimum) {
    return "missed";
  }

  return "unstable";
}

/** Reject fewer than three gains; report count, median, range, leave-one-out bounds, and target status. */
function estimate(ordered: readonly number[], minimum: number) {
  const lowest = ordered[0];

  const highest = ordered.at(-1);

  /** Require both ends of the ordered gain range. */
  function gainEndpoint(value: typeof lowest) {
    if (value === undefined) {
      throw Error("Missing gains");
    }

    return value;
  }

  const first = gainEndpoint(lowest);

  const last = gainEndpoint(highest);

  // Removing the largest or smallest gain bounds every leave-one-pair-out median.
  const low = median(ordered.slice(0, -1));

  const high = median(ordered.slice(1));

  return {
    count: ordered.length,
    medianGain: median(ordered),
    range: [first, last],
    uncertainty: {
      method: "leave-one-pair-out",
      low,
      high,
    },
    target: target(low, high, minimum),
  } as const;
}

/** Return an inconclusive outcome preserving the comparison and its reported issues. */
function inconclusive(comparison: Comparison, issues: string[]) {
  return {
    status: "inconclusive",
    artifact: {
      ...comparison,
      issues,
    },
  } as const;
}

/** Withhold both measurements when either evidence chain is unreadable. */
function blockedEvidence(): {
  /** Withhold the comparison. */
  readonly status: "blocked";
  /** At least one evidence chain failed verification. */
  readonly reason: "Evidence";
  /** No comparison artifact can be disclosed. */
  readonly artifact?: never;
} {
  return {
    status: "blocked",
    reason: "Evidence",
  } as const;
}

/** Attach the estimate and its interpretation limits to the exact comparison. */
function comparisonArtifact(comparison: Comparison, gains: readonly number[]) {
  return {
    ...comparison,
    estimate: estimate(gains, comparison.profile.minimumGain),
    limitations: [
      "Describes only the declared pairs under the recorded conditions.",
      "Leave-one-out sensitivity is not a population confidence interval.",
    ],
  } as const;
}

/** Report the estimate together with the limits of the paired comparison. */
function compared(
  comparison: Comparison,
  gains: readonly number[],
): {
  /** The observed pairs support an estimate. */
  readonly status: "compared";
  /** Include the measurements and their statistical limits. */
  readonly artifact: ReturnType<typeof comparisonArtifact>;
  /** A usable comparison is not blocked. */
  readonly reason?: never;
} {
  return {
    status: "compared",
    artifact: comparisonArtifact(comparison, gains),
  };
}

/** Revalidate private evidence and pair by planned trial and input before computing differences. */
export function statistics(input: unknown) {
  const { verified, ...comparison } = decode(input);

  /** At least one benchmark result fails the readability check against verified evidence. */
  function hasUnreadableBenchmarkEvidence() {
    return !readable(comparison.baseline, verified) || !readable(comparison.candidate, verified);
  }

  if (hasUnreadableBenchmarkEvidence()) {
    return blockedEvidence();
  }

  const issues = assumptions(comparison);
  if (issues.length) {
    return inconclusive(comparison, issues);
  }

  const gains = pairedGains(comparison);
  if (!gains) {
    return inconclusive(comparison, ["nonfinite-gain"]);
  }

  return compared(comparison, gains);
}
