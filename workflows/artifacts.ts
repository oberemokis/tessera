import { createHash } from "node:crypto";
import { Schema as S } from "effect";
import { HarnessKey, Output } from "../core/harness.ts";
import { Criterion, Evaluation } from "../evaluation/evidence.ts";

const text = S.String.check(S.isPattern(/\S/u));
const names = S.NonEmptyArray(text).check(S.isUnique());
const { projectId, runId } = HarnessKey.fields;
const { revision } = Output.fields;
const { records, verified } = Evaluation.fields;

/** A checkable workspace snapshot in the project that owns the run. */
export const EngineeringCandidate = S.Struct({
  ...Evaluation.fields.candidate.fields,
  project: projectId,
  revision,
});

const preparation = S.Literals([
  "research",
  "requirements",
  "specification",
  "architecture",
  "planning",
]);

const check = S.Struct({
  ...Criterion.fields,
  description: text,
  command: S.NonEmptyArray(S.String).check(S.makeFilter(([executable]) => /\S/u.test(executable))),
});

/** Freeze the route and mandatory checks before asking a stage to produce anything. */
export const EngineeringPlan = S.Struct({
  schemaVersion: S.Literal(1),
  projectId,
  runId,
  base: revision,
  preparation: S.NonEmptyArray(preparation).check(S.isUnique()),
  documentation: S.Boolean,
  securityReview: S.Boolean,
  maxRework: S.Int.check(S.isBetween({ minimum: 0, maximum: 8 })),
  checks: S.NonEmptyArray(check),
});
export type EngineeringPlan = typeof EngineeringPlan.Type;

const research = S.TaggedStruct("research", {
  observations: S.NonEmptyArray(S.Struct({ source: text, observation: text })),
  uncertainties: S.Array(text),
  missingEvidence: S.Array(text),
});

const requirements = S.TaggedStruct("requirements", {
  goals: names,
  exclusions: S.Array(text),
  criteria: S.NonEmptyArray(S.Struct({ id: text, description: text })),
});

const specification = S.TaggedStruct("specification", {
  proposals: S.NonEmptyArray(S.Struct({ document: text, change: text })),
});

const architecture = S.TaggedStruct("architecture", {
  design: text,
  compatibility: names,
  decisions: names,
});

const planning = S.TaggedStruct("planning", {
  tasks: S.NonEmptyArray(
    S.Struct({
      id: text,
      dependsOn: S.Array(text).check(S.isUnique()),
      verify: names,
    }),
  ),
});

const development = S.TaggedStruct("development", {
  candidate: EngineeringCandidate,
  changes: S.NonEmptyArray(S.Struct({ id: text, securitySensitive: S.Boolean })),
});

const documentation = S.TaggedStruct("documentation", {
  candidate: EngineeringCandidate,
  updates: names,
});
const testing = S.TaggedStruct("testing", { records });

const review = S.TaggedStruct("review", {
  candidate: EngineeringCandidate,
  role: S.Literals(["code", "security"]),
  decision: S.Literals(["approve", "reject"]),
  ownerId: text,
  findings: S.Array(S.Struct({ description: text, evidence: text, blocking: S.Boolean })),
});

/** A stage payload is usable only with its successful harness output. */
export const StageArtifact = S.Union([
  research,
  requirements,
  specification,
  architecture,
  planning,
  development,
  documentation,
  testing,
  review,
]);
export type StageArtifact = typeof StageArtifact.Type;

/** The caller refreshes the workspace identity and verified reads on every replay. */
export const EngineeringSnapshot = S.Struct({
  plan: EngineeringPlan,
  history: S.Array(S.Struct({ output: Output, artifact: StageArtifact })),
  current: S.NullOr(EngineeringCandidate),
  verified,
});
export type EngineeringSnapshot = typeof EngineeringSnapshot.Type;

/** Hash decoded JSON independently of object key order after storage. */
export function fingerprint(value: unknown) {
  const json = JSON.stringify(value, (_, item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;

    return Object.fromEntries(
      Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  });

  return createHash("sha256").update(json).digest("hex");
}

const decode = S.decodeUnknownSync(StageArtifact, { onExcessProperty: "error" });

/** Reference for a checked verdict. Reject malformed or extended artifacts before hashing. */
export function artifactReference(input: unknown) {
  return fingerprint(decode(input));
}
