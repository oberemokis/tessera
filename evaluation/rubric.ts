import { createHash } from "node:crypto";
import { Schema as S } from "effect";
import { Evaluation } from "./evidence.ts";

const { verified, records } = Evaluation.fields;
const artifact = verified.value;
const digest = artifact.fields.digest;
const text = S.String.check(S.isTrimmed(), S.isPattern(/\S/u), S.isMaxLength(4096));
const count = S.Int.check(S.isGreaterThanOrEqualTo(0));
const version = { id: text, version: S.Int.check(S.isGreaterThan(0)) };
const names = S.Array(text).check(S.isUnique(), S.isMaxLength(128));
const selection = S.Struct({ model: text, tools: names, skills: names });
const variant = S.Struct({ ...version, build: digest, producer: text, expected: selection });

const rule = { id: text, improvement: text };
const check = S.Struct({ ...rule, tool: text });
const axis = S.Struct({ ...rule, pass: text, fail: text }).check(
  S.makeFilter(({ pass, fail }) => pass !== fail),
);
const rubric = S.Struct({
  ...version,
  checks: S.NonEmptyArray(check).check(S.isMaxLength(64)),
  quality: S.NonEmptyArray(axis).check(S.isMaxLength(64)),
});

function uniqueRules({ checks, quality }: typeof rubric.Type) {
  const ids = [...checks, ...quality].map(({ id }) => id);

  return new Set(ids).size === ids.length && !ids.includes("selection");
}

const profile = S.Struct({
  schemaVersion: S.Literal(1),
  project: text,
  revision: text,
  fixture: S.Struct({ ...version, question: text, input: artifact }),
  rubric: rubric.check(S.makeFilter(uniqueRules)),
  baseline: variant,
  candidate: variant,
  trials: S.NonEmptyArray(text).check(S.isUnique(), S.isMaxLength(128)),
  judges: S.NonEmptyArray(text).check(S.isUnique(), S.isMinLength(2), S.isMaxLength(8)),
});

function independent({ baseline, candidate, judges }: typeof profile.Type) {
  if (baseline.id === candidate.id && baseline.version === candidate.version) return false;

  return !judges.includes(baseline.producer) && !judges.includes(candidate.producer);
}

/** Freeze the question, both stacks, independent identities and mandatory rules before collection. */
export const CaseProfile = profile.check(S.makeFilter(independent));
export type CaseProfile = typeof CaseProfile.Type;

const capture = S.Struct({
  target: digest,
  id: text,
  source: S.Literals(["fresh", "cache"]),
  selection,
  costMicros: count,
  latencyMs: count,
  interventions: count,
  result: S.Union([
    S.TaggedStruct("completed", { output: S.NullOr(artifact) }),
    S.TaggedStruct("failed", { reason: text }),
  ]),
});

const rating = S.Struct({
  criterion: text,
  grade: S.Literals(["passed", "failed", "inconclusive"]),
});
const judgment = S.Struct({
  reviewer: text,
  request: digest,
  ratings: S.Array(rating).check(S.isMaxLength(64)),
});
export type Judgment = typeof judgment.Type;

const run = S.Struct({
  side: S.Literals(["baseline", "candidate"]),
  trial: text,
  capture,
  records,
  judgments: S.Array(judgment).check(S.isMaxLength(8)),
});
export type CaseRun = typeof run.Type;

/** Private, harness-authenticated observations and current authorized reads for this project. */
export const CaseSnapshot = S.Struct({
  profile: CaseProfile,
  runs: S.Array(run).check(S.isMaxLength(256)),
  verified,
});
export type CaseSnapshot = typeof CaseSnapshot.Type;

const strict = { onExcessProperty: "error" } as const;
const decodeProfile = S.decodeUnknownSync(CaseProfile, strict);
const decodeCapture = S.decodeUnknownSync(capture, strict);
const decodeJudgment = S.decodeUnknownSync(judgment, strict);

/** Compact UTF-8 JSON in schema order is the private artifact format. */
export function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Bind even identical outputs to distinct planned executions. */
export function caseTarget(plan: CaseProfile, side: CaseRun["side"], trial: string) {
  if (!plan.trials.includes(trial)) throw Error("Unplanned trial");

  return fingerprint([decodeProfile(plan), side, trial]);
}

/** A check applies to the actual answer, selection and execution, not just the planned stack. */
export function checkTarget(plan: CaseProfile, observation: CaseRun["capture"]) {
  const { project, revision } = plan;

  return { project, revision, inputs: fingerprint(decodeCapture(observation)) };
}

/** The host authenticates the reviewer and stores the complete rating payload under that owner. */
export function judgmentReference(value: Judgment) {
  return { ownerId: value.reviewer, digest: fingerprint(decodeJudgment(value)) };
}
