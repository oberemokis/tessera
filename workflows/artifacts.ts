import { isDeepStrictEqual } from "node:util";
import { StageId } from "../core/vocabulary.ts";
import { sha256 } from "../digest.ts";
import { Predicate, Schema as S } from "effect";
import { HarnessKey, Output } from "../core/harness.ts";
import { Criterion, Evaluation } from "../evaluation/evidence.ts";

/** Supply text containing at least one non-whitespace character. */
const text = S.String.check(S.isPattern(/\S/u));

/** Supply one or more distinct, nonblank names. */
const names = S.NonEmptyArray(text).check(S.isUnique());

const { projectId, runId } = HarnessKey.fields;
const { revision } = Output.fields;
const { records, verified } = Evaluation.fields;

/** A checkable workspace snapshot in the project that owns the run. */
export const EngineeringCandidate = S.Struct({
  /** Supply the candidate identity details that the evaluator requires. */
  ...Evaluation.fields.candidate.fields,

  /** Identify the project that owns the candidate's run. */
  project: projectId,

  /** Specify the workspace revision that the candidate represents. */
  revision,
});

/** Choose a preparation stage: research, requirements, specification, architecture, or planning. */
const preparation = S.Literals([
  /** Select research to collect observations and identify evidence gaps. */
  "research",

  /** Select requirements to define goals, exclusions, and acceptance criteria. */
  "requirements",

  /** Select specification to propose changes to named documents. */
  "specification",

  /** Select architecture to record design decisions and compatibility considerations. */
  "architecture",

  /** Select planning to assign dependencies and verification criteria to tasks. */
  "planning",
]);

/** Reject a command whose executable consists solely of whitespace. */
function hasNonblankExecutable([executable]: readonly [string, ...string[]]) {
  return /\S/u.test(executable);
}

/** Pair an evaluation criterion with a nonblank description and a test command. */
const check = S.Struct({
  /** Supply the criterion's identifier, tool, trials, and metric. */
  ...Criterion.fields,

  /** Describe the planned check using nonblank text. */
  description: text,

  /** Supply a nonblank executable name followed by zero or more string arguments. */
  command: S.NonEmptyArray(S.String).check(S.makeFilter(hasNonblankExecutable)),
});

/** Freeze the route and mandatory checks before asking a stage to produce anything. */
export const EngineeringPlan = S.Struct({
  /** Specify version 1 of the engineering plan format. */
  schemaVersion: S.Literal(1),

  /** Identify the project that owns the engineering plan. */
  projectId,

  /** Identify the run that follows this engineering plan. */
  runId,

  /** Specify the starting revision for the engineering run. */
  base: revision,

  /** List at least one preparation stage without repeating any stage. */
  preparation: S.NonEmptyArray(preparation).check(S.isUnique()),

  /** Specify whether the plan calls for a documentation stage. */
  documentation: S.Boolean,

  /** Specify whether the plan calls for a security review. */
  securityReview: S.Boolean,

  /** Set an integer rework limit from 0 through 8. */
  maxRework: S.Int.check(
    S.isBetween({
      minimum: 0,
      maximum: 8,
    }),
  ),

  /** Supply at least one mandatory check for the run. */
  checks: S.NonEmptyArray(check),
});

/** Supply a plan defining the run's stages, starting revision, rework limit, and checks. */
export type EngineeringPlan = typeof EngineeringPlan.Type;

/** Provide research observations with sources, remaining uncertainties, and evidence gaps. */
const research = S.TaggedStruct("research", {
  /** Supply at least one observation together with its source. */
  observations: S.NonEmptyArray(
    S.Struct({
      /** Identify the observation's source with nonblank text. */
      source: text,
      /** State the research observation in nonblank text. */
      observation: text,
    }),
  ),

  /** List zero or more nonblank descriptions of research uncertainties. */
  uncertainties: S.Array(text),

  /** List any missing evidence using nonblank descriptions. */
  missingEvidence: S.Array(text),
});

/** Supply the goals, exclusions, and acceptance criteria for the run. */
const requirements = S.TaggedStruct("requirements", {
  /** List one or more distinct, nonblank goals. */
  goals: names,

  /** Describe any excluded work using nonblank entries. */
  exclusions: S.Array(text),

  /** Supply at least one acceptance criterion with an identifier and description. */
  criteria: S.NonEmptyArray(
    S.Struct({
      /** Give the acceptance criterion a nonblank identifier. */
      id: text,
      /** Describe the acceptance criterion in nonblank text. */
      description: text,
    }),
  ),
});

/** Propose at least one change to a specification document. */
const specification = S.TaggedStruct("specification", {
  /** List at least one proposal naming a document and describing its change. */
  proposals: S.NonEmptyArray(
    S.Struct({
      /** Identify the document to change using nonblank text. */
      document: text,
      /** Describe the proposed document change in nonblank text. */
      change: text,
    }),
  ),
});

/** Supply the design, compatibility considerations, and architectural decisions. */
const architecture = S.TaggedStruct("architecture", {
  /** Describe the proposed design in nonblank text. */
  design: text,

  /** List one or more distinct, nonblank compatibility considerations. */
  compatibility: names,

  /** List one or more distinct, nonblank architectural decisions. */
  decisions: names,
});

/** Provide a task schedule with dependencies and verification criteria. */
const planning = S.TaggedStruct("planning", {
  /** Supply at least one task identifying its dependencies and verification criteria. */
  tasks: S.NonEmptyArray(
    S.Struct({
      /** Give the planned task a nonblank identifier. */
      id: text,

      /** List zero or more distinct, nonblank prerequisite task identifiers. */
      dependsOn: S.Array(text).check(S.isUnique()),

      /** List one or more distinct, nonblank criterion identifiers for this task. */
      verify: names,
    }),
  ),
});

/** Supply a development candidate and flag each change's security sensitivity. */
const development = S.TaggedStruct("development", {
  /** Identify the workspace snapshot that development produced. */
  candidate: EngineeringCandidate,

  /** List at least one change with its identifier and security sensitivity. */
  changes: S.NonEmptyArray(
    S.Struct({
      /** Give each development change a nonblank identifier. */
      id: text,
      /** Indicate whether the change is security-sensitive. */
      securitySensitive: S.Boolean,
    }),
  ),
});

/** Pair a workspace candidate with its documentation updates. */
const documentation = S.TaggedStruct("documentation", {
  /** Identify the candidate that the documentation updates describe. */
  candidate: EngineeringCandidate,

  /** List one or more distinct, nonblank documentation updates. */
  updates: names,
});

/** Supply the testing attempt's records for evaluation. */
const testing = S.TaggedStruct("testing", {
  /** Provide records linking test observations to candidates, criteria, and trials. */
  records,
});

/** Supply the candidate, review role, decision, owner identifier, and findings. */
const review = S.TaggedStruct("review", {
  /** Identify the workspace candidate that the reviewer examined. */
  candidate: EngineeringCandidate,

  /** Specify whether the reviewer assesses code or security. */
  role: S.Literals([
    /** Choose code review to examine the candidate's implementation. */
    "code",
    /** Choose security review to examine the candidate for security risks. */
    "security",
  ]),

  /** State whether the reviewer approves or rejects the candidate. */
  decision: S.Literals([
    /** Record the reviewer's approval without overriding blocking findings. */
    "approve",
    /** Record the reviewer's decision to reject the candidate. */
    "reject",
  ]),

  /** Supply a nonblank identifier for the review owner. */
  ownerId: text,

  /** List any findings with descriptions, supporting evidence, and whether they block approval. */
  findings: S.Array(
    S.Struct({
      /** Describe the review finding in nonblank text. */
      description: text,
      /** Supply nonblank evidence supporting the review finding. */
      evidence: text,
      /** Indicate whether this finding blocks approval of the candidate. */
      blocking: S.Boolean,
    }),
  ),
});

/** A stage payload is usable only with its successful harness output. */
export const StageArtifact = S.Union([
  /** Research reports sourced observations, uncertainties, and missing evidence. */
  research,

  /** Requirements define goals, exclusions, and acceptance criteria. */
  requirements,

  /** A specification proposes changes to identified documents. */
  specification,

  /** Architecture records the design, compatibility considerations, and decisions. */
  architecture,

  /** Planning lists tasks, their dependencies, and the criteria each task verifies. */
  planning,

  /** Development identifies the candidate and flags security-sensitive changes. */
  development,

  /** Documentation lists updates for a specific workspace candidate. */
  documentation,

  /** Testing supplies trial records for evaluating acceptance criteria. */
  testing,

  /** A review identifies the candidate, reviewer role, owner, decision, and findings. */
  review,
]);

/** Receive the work product of one of nine engineering stages. */
export type StageArtifact = typeof StageArtifact.Type;

/** The caller refreshes the workspace identity and verified reads on every replay. */
export const EngineeringSnapshot = S.Struct({
  /** Supply the engineering plan that governs this run. */
  plan: EngineeringPlan,

  /** Pair each stage artifact with its harness output in run history. */
  history: S.Array(
    S.Struct({
      /** Provide the harness output for this stage's execution. */
      output: Output,
      /** Provide the stage artifact accompanying this harness output. */
      artifact: StageArtifact,
    }),
  ),

  /** Supply the current workspace candidate or null if none exists. */
  current: S.NullOr(EngineeringCandidate),

  /** Supply verified references pairing each digest with its owner's identifier. */
  verified,
});

/** Supply the plan, stage history, current candidate or null, and verified references. */
export type EngineeringSnapshot = typeof EngineeringSnapshot.Type;

/**
 * Identify decoded JSON across storage round trips that reorder object keys.
 * @param value JSON data whose array order is significant.
 * @returns Lowercase SHA-256 hex of JSON with keys sorted recursively.
 */
export function fingerprint(value: unknown) {
  /** Sort object keys for hashing while preserving array order and primitive values. */
  function sortObjectKeys(_key: string, item: unknown) {
    if (!Predicate.isObject(item)) {
      return item;
    }

    /** Compare object keys lexicographically, returning zero for identical keys. */
    function compareObjectKeys([a]: readonly [string, unknown], [b]: readonly [string, unknown]) {
      return a < b ? -1 : a > b ? 1 : 0;
    }

    return Object.fromEntries(Object.entries(item).sort(compareObjectKeys));
  }

  /** Apply the same key ordering inside nested documents and objects in arrays. */
  function orderedJson() {
    return JSON.stringify(value, sortObjectKeys);
  }

  return sha256(orderedJson());
}

/** Decode one stage artifact without accepting undeclared properties. */
const decode = S.decodeUnknownSync(StageArtifact, {
  onExcessProperty: "error",
});

/**
 * Validate and identify a handoff without decoding its payload twice.
 * @param input - Untrusted stage artifact, including all nested properties.
 * @returns The strict artifact and the fingerprint of that same value. Invalid input throws.
 */
export function prepareStageArtifact(input: unknown) {
  const artifact = decode(input);

  return {
    artifact,
    reference: fingerprint(artifact),
  };
}

/** Reject undeclared fields before deriving the reference used in a verdict. */
export function artifactReference(input: unknown) {
  return prepareStageArtifact(input).reference;
}

/** Require a stage identifier for every replayed producer. */
const decodeStageId = S.decodeUnknownSync(StageId);

/**
 * Bind a producer to the ordered inputs chosen by its workflow.
 * @param parts - Protocol-specific identity fields in their original wire order.
 * @returns A validated stage ID that is stable across JSON object key order.
 */
export function stageProducer(parts: readonly unknown[]) {
  return decodeStageId(`STAGE-${fingerprint(parts)}`);
}

/**
 * Match an entire reference against the evidence the reader can still access.
 * @param refs - Current set of verified reports.
 * @param ref - A required owner and digest pair.
 * @returns True only when one entry matches the required reference exactly.
 */
export function includesReference(refs: typeof verified.Type, ref: typeof verified.value.Type) {
  /** A byte match from another owner cannot establish access to this report. */
  function matches(entry: typeof ref) {
    return isDeepStrictEqual(entry, ref);
  }

  return refs.some(matches);
}

/**
 * Track accepted operations within one replay, independently of other histories.
 * @returns A check for duplicate receipts and a separate step for recording validated ones.
 */
export function operationHistory() {
  const accepted = new Set<Output["operationId"]>();

  /**
   * Reject reuse before inspecting a receipt or its protected evidence.
   * @param id - Operation from the next receipt.
   * @returns Nothing for an unseen operation. Reuse throws without changing history.
   */
  function requireNew(id: Output["operationId"]) {
    if (accepted.has(id)) {
      throw Error("Repeated operation");
    }
  }

  /**
   * Remember a receipt after the workflow has validated the handoff.
   * @param id - The operation that passed the workflow checks.
   * @returns Nothing. A subsequent use of this operation will fail.
   */
  function record(id: Output["operationId"]) {
    accepted.add(id);
  }

  return {
    requireNew,
    record,
  };
}

/**
 * Check that a receipt belongs to the stage and revision that requested it.
 * @param output Submitted stage receipt.
 * @param expected Producer and input revision bound by the current request.
 * @returns True for a foreign producer or a stale revision, before artifact verification.
 */
export function staleOutput(
  output: Output,
  expected: Pick<
    Output,
    /** Stage identity derived from this request. */
    | "producer"
    /** Revision consumed by the stage. */
    | "revision"
  >,
) {
  return output.producer !== expected.producer || output.revision !== expected.revision;
}
