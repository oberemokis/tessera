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

/** Compare distinct runs against one fixed plan. The gain threshold uses the metric's unit. */
export const StatisticsProfile = S.Struct({
  schemaVersion: S.Literal(1),
  benchmark: BenchmarkProfile,
  baseline: Variant,
  candidate: Variant,
  method: S.Literal("paired-median"),
  better: S.Literals(["lower", "higher"]),
  minimumGain: S.Finite.check(S.isGreaterThan(0)),
}).check(S.makeFilter(({ baseline, candidate }) => baseline.runId !== candidate.runId));

const snapshot = S.Struct({
  profile: StatisticsProfile,
  baseline: BenchmarkResult,
  candidate: BenchmarkResult,
  verified: Evaluation.fields.verified,
});
const decode = S.decodeUnknownSync(snapshot, { onExcessProperty: "error" });

type Comparison = Omit<typeof snapshot.Type, "verified">;
type Side = "baseline" | "candidate";

function issuesFor(comparison: Comparison, side: Side) {
  const { profile } = comparison;
  const { artifact } = comparison[side];
  const issues = benchmarkIssues(artifact);

  if (!isDeepStrictEqual(artifact.variant, profile[side])) issues.push("variant");
  if (!isDeepStrictEqual(artifact.profile, profile.benchmark)) issues.push("profile");

  return issues.map((issue) => `${side}:${issue}`);
}

function assumptions(comparison: Comparison) {
  const issues = [...issuesFor(comparison, "baseline"), ...issuesFor(comparison, "candidate")];
  const { metric, repetitions, exclusions } = comparison.profile.benchmark;

  if (metric.scale === "ordinal") issues.push("scale");
  if (repetitions.length - exclusions.length < 3) issues.push("insufficient-pairs");

  return issues;
}

function pairedGains({ profile, baseline, candidate }: Comparison) {
  const excluded = new Set(profile.benchmark.exclusions.map(({ id }) => id));
  const gains: number[] = [];

  for (const [index, left] of baseline.artifact.repetitions.entries()) {
    if (excluded.has(left.id)) continue;

    const right = candidate.artifact.repetitions[index];
    if (left.outcome._tag !== "measured" || right?.outcome._tag !== "measured")
      throw Error("Unchecked pair");

    const difference =
      profile.better === "lower"
        ? left.outcome.value - right.outcome.value
        : right.outcome.value - left.outcome.value;
    if (!Number.isFinite(difference)) return null;

    gains.push(difference);
  }

  return gains.sort((a, b) => a - b);
}

function median(ordered: readonly number[]) {
  const middle = Math.floor(ordered.length / 2);
  const right = ordered[middle];
  const left = ordered[middle - 1];
  if (right === undefined || left === undefined) throw Error("Insufficient samples");
  if (ordered.length % 2) return right;

  // Avoid overflow when both central observations are near the finite limit.
  const sum = left + right;

  return Number.isFinite(sum) ? sum / 2 : left / 2 + right / 2;
}

function target(low: number, high: number, minimum: number) {
  if (low >= minimum) return "met";
  if (high < minimum) return "missed";

  return "unstable";
}

function estimate(ordered: readonly number[], minimum: number) {
  const first = ordered[0];
  const last = ordered.at(-1);
  if (first === undefined || last === undefined) throw Error("Missing gains");

  // Removing the largest or smallest gain bounds every leave-one-pair-out median.
  const low = median(ordered.slice(0, -1));
  const high = median(ordered.slice(1));

  return {
    count: ordered.length,
    medianGain: median(ordered),
    range: [first, last],
    uncertainty: { method: "leave-one-pair-out", low, high },
    target: target(low, high, minimum),
  } as const;
}

function inconclusive(comparison: Comparison, issues: string[]) {
  return { status: "inconclusive", artifact: { ...comparison, issues } } as const;
}

/** Revalidate private evidence and pair by planned trial and input before computing differences. */
export function statistics(input: unknown) {
  const { verified, ...comparison } = decode(input);
  if (!readable(comparison.baseline, verified) || !readable(comparison.candidate, verified))
    return { status: "blocked", reason: "Evidence" } as const;

  const issues = assumptions(comparison);
  if (issues.length) return inconclusive(comparison, issues);

  const gains = pairedGains(comparison);
  if (!gains) return inconclusive(comparison, ["nonfinite-gain"]);

  const artifact = {
    ...comparison,
    estimate: estimate(gains, comparison.profile.minimumGain),
    limitations: [
      "Describes only the declared pairs under the recorded conditions.",
      "Leave-one-out sensitivity is not a population confidence interval.",
    ],
  } as const;

  return { status: "compared", artifact } as const;
}
