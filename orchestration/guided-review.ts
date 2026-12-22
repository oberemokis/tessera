import { sha256 } from "../digest.ts";
import { Schema as S } from "effect";
import { reviewed, type Run, type Work } from "../core/guided.ts";
import { evaluate } from "../evaluation/evidence.ts";
import type { Target } from "../runtime/runtime.ts";

/** Supply a string containing at least one non-whitespace character. */
const text = S.String.check(S.isPattern(/\S/u));

/** Provide one trial observation with candidate, criterion, tool, source, command, outcomes, and failures. */
const sample = S.Struct({
  /** Identify the candidate by project, revision, and input snapshot. */
  candidate: S.Struct({
    /** Supply a nonblank project identifier for the candidate. */
    project: text,
    /** Supply a nonblank revision identifier for the candidate under review. */
    revision: text,
    /** Supply a nonblank identifier for the candidate's input snapshot. */
    inputs: text,
  }),

  /** Identify the criterion under evaluation with nonblank text. */
  criterion: text,

  /** Supply a nonblank tool identifier for this observation. */
  tool: text,

  /** Identify the trial with a nonblank identifier. */
  trial: text,

  /** Provide nonblank text for the trial's observation. */
  observation: text,

  /** Specify whether fresh execution, a model, or a cache supplied the observation. */
  source: S.Literals([
    /** Identify an observation from a fresh execution. */
    "fresh",
    /** Indicate that a model supplied the observation. */
    "model",
    /** Indicate that the trial reused a cached observation. */
    "cache",
  ]),

  /** Supply one or more nonblank strings representing the command. */
  command: S.NonEmptyArray(text),

  /** Report operation completion or failure separately from the check outcome. */
  operation: S.Literals([
    /** Indicate that the operation completed without implying the check passed. */
    "completed",
    /** Report a failure of the operation itself. */
    "failed",
  ]),

  /** Report a pass, failure, skip, or inconclusive outcome for the check. */
  check: S.Literals([
    /** Report that the check passed for this trial. */
    "passed",
    /** Report that the check failed for this trial. */
    "failed",
    /** Indicate that the trial skipped this check. */
    "skipped",
    /** Indicate that the check established neither success nor failure. */
    "inconclusive",
  ]),

  /** List zero or more failures with their paths, requirement flags, and codes. */
  failures: S.Array(
    S.Struct({
      /** Locate the failure with one or more nonblank path segments. */
      path: S.NonEmptyArray(text),
      /** Specify whether the failing item counts as required. */
      required: S.Boolean,
      /** Identify the failure with a nonblank code. */
      code: text,
    }),
  ),
});

/** Reject any verification sample with undeclared data before deriving the verdict. */
const decode = S.decodeUnknownSync(S.Array(sample), {
  onExcessProperty: "error",
});

/** Supply verification work identifying the candidate revision and workspace lease. */
type Verification = Extract<
  Work,
  {
    /** Mark the guided task as candidate verification work. */
    _tag: "verify";
  }
>;

/** The trusted test harness receives only the frozen checks and this attempt's candidate. */
export function testPlan(run: Run, work: Verification, target: Target) {
  const candidate = {
    project: target.projectId,
    revision: work.revision,
    inputs: target.snapshot,
  };

  return {
    candidate,
    trial: target.operationId,
    checks: [...run.definition.snapshot.values["evaluation.checks"]],
    directory: work.lease.path,
  };
}

/** Pass if all pass, fail other conclusive combinations, and report inconclusive otherwise. */
function outcome(verdicts: ReturnType<typeof evaluate>["verdicts"]) {
  /** Return whether this criterion received a passing verdict. */
  function isPassingVerdict(entry: NonNullable<typeof verdicts>[number]) {
    return entry.status === "passed";
  }

  /** Require a passing verdict on every check. */
  function allChecksPassed() {
    return verdicts.every(isPassingVerdict);
  }

  if (allChecksPassed()) {
    return "passed";
  }

  /** Return whether this verdict reports a pass or failure. */
  function isDecisiveVerdict(entry: NonNullable<typeof verdicts>[number]) {
    return entry.status === "passed" || entry.status === "failed";
  }

  /** Reject an unresolved verdict on any check. */
  function allChecksDecisive() {
    return verdicts.every(isDecisiveVerdict);
  }

  if (allChecksDecisive()) {
    return "failed";
  }

  return "inconclusive";
}

/** Bind the review to the exact report bytes that the store must verify and pin. */
export function review(run: Run, work: Verification, target: Target, raw: unknown) {
  const { candidate, trial, checks } = testPlan(run, work, target);

  const entries = decode(raw);

  const bytes = Buffer.from(
    JSON.stringify({
      candidate,
      trial,
      checks,
      entries,
    }),
  );

  const digest = sha256(bytes);

  const report = {
    ownerId: run.definition.command.actorId,
    digest,
  };

  /** Use the check identifier for criterion and tool, with one trial and no metric. */
  function criterionForCheck(id: string) {
    return {
      id,
      tool: id,
      trials: [trial],
      metric: null,
    };
  }

  /** Create one evaluation criterion per planned check for the current trial. */
  function buildTrialCriteria() {
    return checks.map(criterionForCheck);
  }

  const criteria = buildTrialCriteria();

  /** Preserve the observation, attach the report reference, and set the measurement to null. */
  function attachReviewReport(entry: NonNullable<typeof entries>[number]) {
    return {
      ...entry,
      report,
      measurement: null,
    };
  }

  /** Turn decoded observations into evidence records linked to the same report. */
  function buildEvidenceRecords() {
    return entries.map(attachReviewReport);
  }

  const records = buildEvidenceRecords();

  const result = evaluate({
    candidate,
    criteria,
    records,
    verified: [report],
  });

  const limit = run.definition.snapshot.profile.orchestrator.maxAttempts;

  const progress = reviewed(work, limit, outcome(result.verdicts), digest);

  return {
    progress,
    bytes,
  };
}
