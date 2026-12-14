import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Schema as S } from "effect";
import { Evaluation } from "./evidence.ts";

const text = S.String.check(S.isTrimmed(), S.isPattern(/\S/u), S.isMaxLength(4096));
const { verified } = Evaluation.fields;
const digest = verified.value.fields.digest;

const environment = S.Struct({
  hardware: text,
  runtime: text,
  concurrency: S.Int.check(S.isGreaterThan(0)),
});
const metric = S.Struct({
  name: text,
  unit: text,
  scale: S.Literals(["ordinal", "interval", "ratio"]),
});
const trial = S.Struct({ id: text, input: digest });
const exclusion = S.Struct({ id: text, reason: text });
const bounded = S.isMaxLength(4096);

const plan = S.Struct({
  schemaVersion: S.Literal(1),
  project: text,
  workload: digest,
  dataset: digest,
  environment,
  metric,
  warmup: S.Array(trial).check(bounded),
  repetitions: S.Array(trial).check(S.isMinLength(1), bounded),
  exclusions: S.Array(exclusion).check(bounded),
});

function unambiguous({ warmup, repetitions, exclusions }: typeof plan.Type) {
  const ids = new Set(repetitions.map(({ id }) => id));
  const excluded = new Set(exclusions.map(({ id }) => id));

  if (excluded.size !== exclusions.length || excluded.size >= ids.size) return false;
  if (!exclusions.every(({ id }) => ids.has(id))) return false;

  for (const { id } of warmup) ids.add(id);

  return ids.size === warmup.length + repetitions.length;
}

/** Ordered inputs for each phase. Exclusions name measured trials, never warm-up rows. */
export const BenchmarkProfile = plan.check(S.makeFilter(unambiguous));
export type BenchmarkProfile = typeof BenchmarkProfile.Type;

/** A build is content-addressed; a run identifies one collection of its measurements. */
export const Variant = S.Struct({ runId: text, build: digest });

const measured = S.TaggedStruct("measured", { value: S.Finite });
const failed = S.TaggedStruct("failed", { reason: text });
const sample = S.Struct({ ...trial.fields, outcome: S.Union([measured, failed]) });

const artifact = S.Struct({
  profile: BenchmarkProfile,
  variant: Variant,
  warmup: S.Array(sample).check(bounded),
  repetitions: S.Array(sample).check(bounded),
});

/** A raw result and its private store reference survive even an inconclusive comparison. */
export const BenchmarkResult = S.Struct({ reference: verified.value, artifact });
type Capture = typeof artifact.Type;

const decode = S.decodeUnknownSync(S.Struct({ ownerId: text, artifact }), {
  onExcessProperty: "error",
});

function identity(raw: Capture) {
  // Strict decoding restores schema field order before hashing the compact JSON.
  return createHash("sha256").update(JSON.stringify(raw)).digest("hex");
}

/** Recheck both the captured bytes and the current authorized read before analysis. */
export function readable(result: typeof BenchmarkResult.Type, reads: typeof verified.Type) {
  if (!reads.some((ref) => isDeepStrictEqual(ref, result.reference))) return false;

  return result.reference.digest === identity(result.artifact);
}

function phaseIssue(raw: Capture, phase: "warmup" | "repetitions") {
  const expected = raw.profile[phase];
  const rows = raw[phase];
  if (expected.length !== rows.length) return "count";

  const exclusions = new Set(raw.profile.exclusions.map(({ id }) => id));

  for (const [index, { id, input, outcome }] of rows.entries()) {
    const trial = expected[index];
    if (trial?.id !== id || trial.input !== input) return "input";

    if (exclusions.has(id)) continue;
    if (outcome._tag === "failed") return "failed";
    if (raw.profile.metric.scale === "ratio" && outcome.value < 0) return "scale";
  }

  return null;
}

/** Recompute completeness from the original observations, never a stored verdict. */
export function benchmarkIssues(raw: Capture) {
  const issues: string[] = [];

  for (const phase of ["warmup", "repetitions"] as const) {
    const issue = phaseIssue(raw, phase);
    if (issue) issues.push(`${phase}:${issue}`);
  }

  return issues;
}

/** Check one trusted capture without requiring another build or a statistical comparison. */
export function benchmark(input: unknown) {
  const { ownerId, artifact } = decode(input);
  const reference = { ownerId, digest: identity(artifact) };
  const issues = benchmarkIssues(artifact);

  return {
    status: issues.length ? "inconclusive" : "complete",
    issues,
    result: { reference, artifact },
  } as const;
}
