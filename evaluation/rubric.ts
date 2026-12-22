import { jsonDigest } from "../digest.ts";
import { Schema as S } from "effect";
import { Evaluation } from "./evidence.ts";

/** Use the evaluation contract for verified references and recorded observations. */
const { verified, records } = Evaluation.fields;

/** Reuse the reference schema for a single verified artifact. */
const artifact = verified.value;

/** Validate all build and evidence digests against the artifact format. */
const digest = artifact.fields.digest;

/** Supply trimmed, nonblank text no longer than 4,096 characters. */
const text = S.String.check(S.isTrimmed(), S.isPattern(/\S/u), S.isMaxLength(4096));

/** Supply a whole number greater than or equal to zero. */
const count = S.Int.check(S.isGreaterThanOrEqualTo(0));

/** Pair a nonblank identifier with a positive integer version number. */
const version = {
  /** Supply a trimmed, nonblank identifier for the versioned item. */
  id: text,
  /** Supply a positive integer as the version number. */
  version: S.Int.check(S.isGreaterThan(0)),
};

/** List up to 128 distinct names without blanks or surrounding whitespace. */
const names = S.Array(text).check(S.isUnique(), S.isMaxLength(128));

/** Specify the model and lists of tool and skill names. */
const selection = S.Struct({
  /** Supply the model name as trimmed, nonblank text. */
  model: text,
  /** List up to 128 distinct tool names for this selection. */
  tools: names,
  /** List up to 128 distinct skill names for this selection. */
  skills: names,
});

/** Supply a versioned variant with its build digest, producer, and expected selection. */
const variant = S.Struct({
  /** Supply the variant's identifier and positive integer version. */
  ...version,
  /** Provide the digest that identifies the variant's build. */
  build: digest,
  /** Identify the variant's producer for comparison with judge identities. */
  producer: text,
  /** Specify which model, tools, and skills the variant should use. */
  expected: selection,
});

/** Checks and quality axes share an identity and actionable feedback. */
const rule = {
  /** Identify the rule in the evaluated profile. */
  id: text,
  /** Describe the correction to make when this rule fails. */
  improvement: text,
};

/** Define a tool check with an identifier, improvement guidance, and tool name. */
const check = S.Struct({
  /** Supply the check's identifier and guidance for improvement. */
  ...rule,
  /** Identify the tool that performs this rubric check. */
  tool: text,
});

/** Decode the required fields before comparing the two descriptions. */
const axisFields = S.Struct({
  /** Supply the quality criterion's identifier and improvement guidance. */
  ...rule,
  /** Describe what satisfies this quality criterion. */
  pass: text,
  /** Describe what constitutes failure for this quality criterion. */
  fail: text,
});

/** Require different descriptions for passing and failing the quality check. */
function hasDistinctPassFailDescriptions({ pass, fail }: typeof axisFields.Type) {
  return pass !== fail;
}

/** Define a quality criterion with improvement guidance and distinct pass and fail descriptions. */
const axis = axisFields.check(S.makeFilter(hasDistinctPassFailDescriptions));

/** Supply a versioned rubric requiring both tool checks and quality criteria. */
const rubric = S.Struct({
  /** Provide the rubric's identifier and positive integer version number. */
  ...version,

  /** List between 1 and 64 mandatory tool checks. */
  checks: S.NonEmptyArray(check).check(S.isMaxLength(64)),

  /** Provide between 1 and 64 quality criteria. */
  quality: S.NonEmptyArray(axis).check(S.isMaxLength(64)),
});

/** Require unique identifiers across checks and quality criteria, excluding the reserved name selection. */
function uniqueRules({ checks, quality }: typeof rubric.Type) {
  /** Collect identifiers from tool checks first, then quality criteria. */
  function collectRuleIds() {
    const rules = [...checks, ...quality];

    /** Return the identifier of one check or quality criterion. */
    function ruleId({ id }: NonNullable<typeof rules>[number]) {
      return id;
    }

    return rules.map(ruleId);
  }

  const ids = collectRuleIds();

  return new Set(ids).size === ids.length && !ids.includes("selection");
}

/** Supply the project revision, fixture, rubric, baseline, candidate, trials, and judges for comparison. */
const profile = S.Struct({
  /** Specify version 1 of the case profile format. */
  schemaVersion: S.Literal(1),

  /** Identify the project to which this evaluation belongs. */
  project: text,

  /** Identify the project revision for this evaluation. */
  revision: text,

  /** Supply a versioned fixture containing the question and its input artifact. */
  fixture: S.Struct({
    /** Provide the fixture's identifier and positive integer version. */
    ...version,
    /** Supply the question both variants must answer. */
    question: text,
    /** Provide the input artifact for the fixture's question. */
    input: artifact,
  }),

  /** Supply a rubric whose rule identifiers neither repeat nor use the reserved name selection. */
  rubric: rubric.check(S.makeFilter(uniqueRules)),

  /** Choose the reference variant for evaluating the candidate. */
  baseline: variant,

  /** Specify the variant to compare against the baseline. */
  candidate: variant,

  /** List 1 to 128 distinct trial identifiers for the comparison. */
  trials: S.NonEmptyArray(text).check(S.isUnique(), S.isMaxLength(128)),

  /** Name 2 to 8 distinct judges for the comparison. */
  judges: S.NonEmptyArray(text).check(S.isUnique(), S.isMinLength(2), S.isMaxLength(8)),
});

/** Require variants to differ in identifier or version and exclude both producers from judging. */
function independent({ baseline, candidate, judges }: typeof profile.Type) {
  /** The baseline and candidate share both their identifier and version number. */
  function variantsShareIdAndVersion() {
    return baseline.id === candidate.id && baseline.version === candidate.version;
  }

  if (variantsShareIdAndVersion()) {
    return false;
  }

  return !judges.includes(baseline.producer) && !judges.includes(candidate.producer);
}

/** Freeze the question, both stacks, independent identities and mandatory rules before collection. */
export const CaseProfile = profile.check(S.makeFilter(independent));

/** Receive a comparison plan with distinct versioned variants, independent judges, and mandatory rules. */
export type CaseProfile = typeof CaseProfile.Type;

/** Record an execution's target, identity, source, selection, cost, latency, interventions, and outcome. */
const capture = S.Struct({
  /** Supply the target digest for this profile, comparison side, and trial. */
  target: digest,

  /** Identify the captured execution with a trimmed, nonblank identifier. */
  id: text,

  /** Specify whether the observation comes from a new execution or the cache. */
  source: S.Literals([
    /** Indicate that a new execution produced this observation. */
    "fresh",
    /** Indicate that the cache supplied this observation. */
    "cache",
  ]),

  /** Record the model, tools, and skills the execution actually used. */
  selection,

  /** Report execution cost as a nonnegative integer in micro-units. */
  costMicros: count,

  /** Report execution latency as a nonnegative integer in milliseconds. */
  latencyMs: count,

  /** Report the number of interventions as a nonnegative integer. */
  interventions: count,

  /** Report completion with an artifact or null, or failure with a reason. */
  result: S.Union([
    /** Report completion whether or not the execution produced an output artifact. */
    S.TaggedStruct("completed", {
      /** Supply the output artifact or use null to indicate its absence. */
      output: S.NullOr(artifact),
    }),

    /** Report a failed execution and explain the failure. */
    S.TaggedStruct("failed", {
      /** Give a trimmed, nonblank explanation of the execution failure. */
      reason: text,
    }),
  ]),
});

/** Pair a criterion identifier with a passing, failing, or inconclusive grade. */
const rating = S.Struct({
  /** Identify the criterion the reviewer is grading. */
  criterion: text,

  /** Record a pass, a failure, or an inconclusive assessment for the criterion. */
  grade: S.Literals([
    /** The reviewer concludes that the run meets the criterion. */
    "passed",
    /** The reviewer concludes that the run fails the criterion. */
    "failed",
    /** The reviewer cannot determine whether the run meets the criterion. */
    "inconclusive",
  ]),
});

/** Supply a reviewer identity, a request digest, and up to 64 criterion ratings. */
const judgment = S.Struct({
  /** Identify the reviewer who issued this judgment. */
  reviewer: text,

  /** Supply the digest identifying the request this judgment addresses. */
  request: digest,

  /** Include up to 64 criterion ratings from this reviewer. */
  ratings: S.Array(rating).check(S.isMaxLength(64)),
});

/** Receive a judgment linking the reviewer and request digest to criterion ratings. */
export type Judgment = typeof judgment.Type;

/** Provide the comparison side, trial, captured execution, evaluation records, and reviewer judgments. */
const run = S.Struct({
  /** Specify whether this run evaluates the baseline or the candidate. */
  side: S.Literals([
    /** Record the reference variant's execution for this trial. */
    "baseline",
    /** Record the candidate variant's execution for this trial. */
    "candidate",
  ]),

  /** Identify the trial to which this run belongs. */
  trial: text,

  /** Supply the run's execution capture, including its selection, measurements, and outcome. */
  capture,

  /** Include the evaluation records for this trial and comparison side. */
  records,

  /** Provide up to eight reviewer judgments for this run. */
  judgments: S.Array(judgment).check(S.isMaxLength(8)),
});

/** Receive one variant's trial observation, including its execution capture, records, and judgments. */
export type CaseRun = typeof run.Type;

/** Private, harness-authenticated observations and current authorized reads for this project. */
export const CaseSnapshot = S.Struct({
  /** Supply the comparison plan that governs the snapshot's runs. */
  profile: CaseProfile,

  /** Include up to 256 runs across both comparison sides. */
  runs: S.Array(run).check(S.isMaxLength(256)),

  /** Supply verified artifacts the project currently has permission to read. */
  verified,
});

/** Receive a private snapshot with the case profile, authenticated runs, and authorized project artifacts. */
export type CaseSnapshot = typeof CaseSnapshot.Type;

const strict = {
  onExcessProperty: "error",
} as const;

/** Reject a case profile with missing requirements or undeclared fields. */
const decodeProfile = S.decodeUnknownSync(CaseProfile, strict);

/** Decode one strict capture before computing its evidence target. */
const decodeCapture = S.decodeUnknownSync(capture, strict);

/** Validate a judge's report before binding it to a capture. */
const decodeJudgment = S.decodeUnknownSync(judgment, strict);

/**
 * Bind an evaluation receipt to the exact serialized observation.
 * @param value Decoded case, capture or judgment in wire order.
 * @returns Lowercase SHA-256 hex of the UTF-8 JSON, preserving property order.
 */
export function fingerprint(value: unknown) {
  return jsonDigest(value);
}

/** Bind even identical outputs to distinct planned executions. */
export function caseTarget(plan: CaseProfile, side: CaseRun["side"], trial: string) {
  if (!plan.trials.includes(trial)) {
    throw Error("Unplanned trial");
  }

  return fingerprint([decodeProfile(plan), side, trial]);
}

/** A check applies to the actual answer, selection and execution, not just the planned stack. */
export function checkTarget(plan: CaseProfile, observation: CaseRun["capture"]) {
  const { project, revision } = plan;

  return {
    project,
    revision,
    inputs: fingerprint(decodeCapture(observation)),
  };
}

/** The host authenticates the reviewer and stores the complete rating payload under that owner. */
export function judgmentReference(value: Judgment) {
  return {
    ownerId: value.reviewer,
    digest: fingerprint(decodeJudgment(value)),
  };
}
