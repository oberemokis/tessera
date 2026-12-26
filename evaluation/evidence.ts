import { isDeepStrictEqual } from "node:util";
import { Predicate, Schema as S } from "effect";

/** Supply an identifier containing at least one non-whitespace character. */
const Id = S.String.check(S.isPattern(/\S/u));

/** Supply exactly 64 lowercase hexadecimal digits for the digest. */
const Digest = S.String.check(S.isPattern(/^[a-f0-9]{64}$/u));

/** Identify the candidate by project, revision, and input digest. */
const Candidate = S.Struct({
  /** Supply the nonblank identifier for the candidate's project. */
  project: Id,
  /** Identify the candidate's revision with a nonblank string. */
  revision: Id,
  /** Supply the candidate's input digest as 64 lowercase hexadecimal digits. */
  inputs: Digest,
});

/** Identify an artifact by its owner and digest. */
const Artifact = S.Struct({
  /** Supply the artifact owner's nonblank identifier. */
  ownerId: Id,
  /** Supply the artifact digest as 64 lowercase hexadecimal digits. */
  digest: Digest,
});

/** Describe a failure with its path, required status, and code. */
const Failure = S.Struct({
  /** Supply a failure path containing one or more nonblank identifiers. */
  path: S.NonEmptyArray(Id),
  /** Indicate whether the failure affects a required item. */
  required: S.Boolean,
  /** Supply a nonblank code identifying the failure. */
  code: Id,
});

/** Pair a metric identifier with a finite numeric reading. */
const Measurement = S.Struct({
  /** Name the measured metric with a nonblank identifier. */
  metric: Id,
  /** Supply a finite number as the measured value. */
  value: S.Finite,
});

/** Tool, trials and optional measurement required for one criterion. */
export const Criterion = S.Struct({
  /** Give the criterion a nonblank identifier unique within the evaluation. */
  id: Id,

  /** Supply the nonblank identifier of the tool this criterion requires. */
  tool: Id,

  /** List one or more distinct, nonblank trial identifiers. */
  trials: S.NonEmptyArray(Id).check(S.isUnique()),

  /** Supply the required metric identifier or null to require no measurement. */
  metric: S.NullOr(Id),
});

/** Describe a candidate trial's source, command, outcomes, failures, and any measurement or report. */
const Observation = S.Struct({
  /** Identify the observed candidate by project, revision, and input digest. */
  candidate: Candidate,

  /** Supply the nonblank identifier of the criterion under evaluation. */
  criterion: Id,

  /** Supply the nonblank tool identifier for this observation. */
  tool: Id,

  /** Supply the nonblank identifier for the observed trial. */
  trial: Id,

  /** Reuse a nonblank observation identifier only for identical records. */
  observation: Id,

  /** Specify whether the observation comes from fresh execution, a model, or a cache. */
  source: S.Literals([
    /** Fresh observations can affect verdicts when they match the candidate and plan. */
    "fresh",
    /** The evaluator retains model-generated observations but excludes them from verdicts. */
    "model",
    /** The evaluator retains cached observations but excludes them from verdicts. */
    "cache",
  ]),

  /** Supply the command as a list of one or more strings. */
  command: S.NonEmptyArray(S.String),

  /** Indicate whether the operation completed or failed independently of the check outcome. */
  operation: S.Literals([
    /** A completed operation lets the evaluator consider the reported check outcome. */
    "completed",
    /** A failed operation makes the observation inconclusive regardless of the check. */
    "failed",
  ]),

  /** Report a pass, failure, skip, or inconclusive outcome for the check. */
  check: S.Literals([
    /** A supported pass can provide the retained sample for its trial. */
    "passed",
    /** A failed check overrides other outcomes after operation completion and report verification. */
    "failed",
    /** A completed operation preserves a skipped check even without a verified report. */
    "skipped",
    /** An inconclusive check establishes neither a pass nor a failure. */
    "inconclusive",
  ]),

  /** Supply zero or more failures associated with this observation. */
  failures: S.Array(Failure),

  /** Supply a metric and finite value, or null for no measurement. */
  measurement: S.NullOr(Measurement),

  /** Identify the report by owner and digest, or supply null. */
  report: S.NullOr(Artifact),

  /**
   * Bind the observation to the nonblank identifier of the report owner's operation that it judges.
   * Without it, equal reports of two operations cannot be told apart. Only evaluateImports uses it.
   */
  operationId: S.optionalKey(Id),
});

/** Trusted plan, harness observations and current verified report identities. */
export const Evaluation = S.Struct({
  /** Specify the candidate that observations must match to influence verdicts. */
  candidate: Candidate,

  /** Supply at least one criterion and use distinct criterion identifiers. */
  criteria: S.NonEmptyArray(Criterion),

  /** List currently verified reports by owner identifier and digest. */
  verified: S.Array(Artifact),

  /** Supply zero or more trial observations from the evaluation harness. */
  records: S.Array(Observation),
});

/** Reject malformed or extended evaluation evidence before resolving references. */
const decode = S.decodeUnknownSync(Evaluation, {
  onExcessProperty: "error",
});

/** An observation captures a candidate trial's tool, command, source, outcomes, and evidence. */
type RecordEntry = typeof Observation.Type;

/** A criterion plan specifies its identifier, tool, required trials, and optional metric. */
type Plan = typeof Criterion.Type;

/** An evaluation request supplies the candidate, criteria, verified reports, and observations. */
type Request = typeof Evaluation.Type;

/** A check status indicates a pass, failure, skip, or inconclusive outcome. */
type Status = RecordEntry["check"];

/** Share the check status with other judgements, so that all of them report the same outcomes. */
export type CheckStatus = Status;

/** Sample IDs point to the retained observations, including their raw measurements. */
export type Verdict = {
  /** Read the identifier of the criterion this verdict assesses. */
  readonly criterion: string;

  /** Read the criterion's overall pass, failure, skip, or inconclusive outcome. */
  readonly status: Status;

  /** The verdict lists each trial's first supported passing observation ID in encounter order. */
  readonly samples: readonly string[];
};

/** Preserve first-seen order, merge identical repeats, and reject conflicting records sharing an observation ID. */
function replay(entries: Request["records"]) {
  const observations = new Map<string, RecordEntry>();

  for (const entry of entries) {
    const previous = observations.get(entry.observation);

    /** An earlier record shares this observation ID but differs in content. */
    function hasConflictingObservationId() {
      return previous && !isDeepStrictEqual(previous, entry);
    }

    if (hasConflictingObservationId()) {
      throw new Error("Conflicting observation identity");
    }

    observations.set(entry.observation, entry);
  }

  return [...observations.values()];
}

/** Match only fresh observations against the candidate, criterion, required tool, and planned trials. */
function matches(entry: RecordEntry, plan: Plan, candidate: Request["candidate"]) {
  return (
    entry.source === "fresh" &&
    isDeepStrictEqual(entry.candidate, candidate) &&
    entry.criterion === plan.id &&
    entry.tool === plan.tool &&
    plan.trials.includes(entry.trial)
  );
}

/** Name a verified report and, if it was imported, the operation that produced it. */
type VerifiedReport = {
  /** Read the identifier of the actor who owns the report. */
  readonly ownerId: string;

  /** Read the lowercase SHA-256 hex digest of the report. */
  readonly digest: string;

  /** Read the operation of an imported report. A list supplied by the harness names none. */
  readonly operationId?: string;
};

/** Check that the observation names this report by its owner and digest. */
function namesReport({ report }: RecordEntry, { ownerId, digest }: VerifiedReport) {
  return report !== null && report.ownerId === ownerId && report.digest === digest;
}

/** Check that the operations of an observation and a report agree, if both name one. */
function agreesOnOperation(entry: RecordEntry, report: VerifiedReport) {
  const eitherIsUnbound = entry.operationId === undefined || report.operationId === undefined;

  return eitherIsUnbound || entry.operationId === report.operationId;
}

/** Check that this report can support the observation. */
function supports(report: VerifiedReport, entry: RecordEntry) {
  return namesReport(entry, report) && agreesOnOperation(entry, report);
}

/** Keep the reported outcome when operation and evidence support it; otherwise return inconclusive. */
function supported(entry: RecordEntry, plan: Plan, verified: readonly VerifiedReport[]): Status {
  if (entry.operation !== "completed") {
    return "inconclusive";
  }

  if (entry.check === "skipped") {
    return "skipped";
  }

  /** Compare this verified report with the one that the observation names. */
  function matchesObservationReport(report: VerifiedReport) {
    return supports(report, entry);
  }

  /** Determine whether any verified report supports the observation. */
  function hasVerifiedReportMatch() {
    return verified.some(matchesObservationReport);
  }

  const available = hasVerifiedReportMatch();
  if (!available) {
    return "inconclusive";
  }

  // A failed assertion is still a failure even if another read was incomplete.
  if (entry.check === "failed") {
    return "failed";
  }

  /** Return whether this failure concerns a required item. */
  function isRequiredFailure(f: NonNullable<typeof entry.failures>[number]) {
    return f.required;
  }

  /** Check whether a required operation failed. */
  function failedRequiredCheck() {
    return entry.failures.some(isRequiredFailure);
  }

  if (failedRequiredCheck()) {
    return "inconclusive";
  }

  /** The plan requires a metric, but the observation reports another or none. */
  function lacksRequiredMetric() {
    return plan.metric !== null && entry.measurement?.metric !== plan.metric;
  }

  if (lacksRequiredMetric()) {
    return "inconclusive";
  }

  return entry.check;
}

/** Compute one criterion's verdict and retain each trial's first supported passing observation ID. */
function assess(
  plan: Plan,
  candidate: Request["candidate"],
  records: readonly RecordEntry[],
  verified: readonly VerifiedReport[],
): Verdict {
  const samples = new Map<string, string>();

  const outcomes = new Set<Status>();

  for (const entry of records) {
    if (!matches(entry, plan, candidate)) {
      continue;
    }

    const status = supported(entry, plan, verified);

    outcomes.add(status);

    /** The observation earns a supported pass and its trial lacks a retained sample. */
    function passesUnsampledTrial() {
      return status === "passed" && !samples.has(entry.trial);
    }

    if (passesUnsampledTrial()) {
      samples.set(entry.trial, entry.observation);
    }
  }

  return {
    criterion: plan.id,
    status: combine(outcomes, samples.size === plan.trials.length),
    samples: [...samples.values()],
  };
}

/** Prioritize failures, then passes covering every trial, then skips alone; otherwise return inconclusive. */
function combine(outcomes: Set<Status>, complete: boolean): Status {
  if (outcomes.has("failed")) {
    return "failed";
  }

  if (complete) {
    return "passed";
  }

  /** The outcomes include a skip and nothing else. */
  function hasOnlySkippedOutcomes() {
    return outcomes.size === 1 && outcomes.has("skipped");
  }

  if (hasOnlySkippedOutcomes()) {
    return "skipped";
  }

  return "inconclusive";
}

/** Freeze enumerable child values recursively before freezing and returning the original value. */
function snapshot<T>(value: T): Readonly<T> {
  if (Predicate.isObjectOrArray(value)) {
    for (const child of Object.values(value)) {
      snapshot(child);
    }
  }

  return Object.freeze(value);
}

/** Supply decoded evidence whose verified reports are decided separately for each criterion. */
type UnverifiedRequest = Omit<Request, "verified">;

/** Reject ambiguous histories, then let the caller derive one verdict for each criterion. */
function judge<V extends Verdict>(
  request: UnverifiedRequest,
  verdictFor: (plan: Plan, records: readonly RecordEntry[]) => V,
) {
  /** Extract the plan's criterion identifier for duplicate detection. */
  function extractCriterionId(plan: NonNullable<typeof request.criteria>[number]) {
    return plan.id;
  }

  /** Preserve criterion order and duplicates from the request. */
  function requestedCriteria() {
    return request.criteria.map(extractCriterionId);
  }

  const ids = new Set(requestedCriteria());

  if (ids.size !== request.criteria.length) {
    throw new Error("Duplicate criterion");
  }

  const records = replay(request.records);

  /** Derive this criterion's verdict from the retained observations. */
  function deriveCriterionVerdict(plan: NonNullable<typeof request.criteria>[number]) {
    return verdictFor(plan, records);
  }

  /** Compute verdicts for all criteria in plan order. */
  function assessPlannedCriteria() {
    return request.criteria.map(deriveCriterionVerdict);
  }

  const verdicts = assessPlannedCriteria();

  return snapshot({
    candidate: request.candidate,
    records,
    verdicts,
  });
}

/**
 * Decode trusted harness data, reject ambiguous histories and recompute each verdict. Imported
 * outputs must go through evaluateImports, because `verified` says nothing about the role, tool,
 * definition or operation of a report.
 * @param input Evaluation with the reports that the harness verified. Malformed input throws.
 * @returns The frozen candidate, distinct observations and one verdict for each criterion.
 */
export function evaluate(input: unknown) {
  const request = decode(input);

  /** Let every criterion rely on the one list that the trusted harness supplied. */
  function assessSupplied(plan: Plan, records: readonly RecordEntry[]) {
    return assess(plan, request.candidate, records, request.verified);
  }

  return judge(request, assessSupplied);
}

/** Describe one stored output and the check that produced it, as the import recorded them. */
export type ImportedOutput = {
  /** Supply the project that stores the output. It is not the project of the candidate. */
  readonly projectId: string;

  /** Supply the identifier of the actor who owns the stored bytes. */
  readonly ownerId: string;

  /** Supply the lowercase SHA-256 hex digest of the stored bytes. */
  readonly digest: string;

  /** Supply the identifier of the operation that produced the output. */
  readonly operationId: string;

  /** State the role of the output in its check. */
  readonly kind:
    /** The output is the check's own report. */
    | "report"
    /** The output accompanies a report and proves nothing by itself. */
    | "attachment";

  /** Supply the candidate that the check examined. */
  readonly candidate: Request["candidate"];

  /** Supply the identifier of the tool that ran the check. */
  readonly tool: string;

  /** Supply the digest of the check definition in force when the output was produced. */
  readonly definition: string;
};

/** Name one operation that the harness started itself. */
export type StartedOperation = {
  /** Supply the identifier of the actor who owns the operation and its outputs. */
  readonly ownerId: string;

  /** Supply the identifier of the operation, which is unique only for this owner. */
  readonly operationId: string;
};

/** Describe a criterion's present check and the operations in which the harness ran it. */
export type StartedCheck = {
  /** Supply the project that stores the check's outputs. An import of another one never counts. */
  readonly projectId: string;

  /** Supply the digest of the check definition that is in force now. */
  readonly definition: string;

  /**
   * List every operation in which the harness itself ran this check for the evaluated candidate,
   * also a run that failed or left no report.
   */
  readonly operations: readonly StartedOperation[];
};

/** Name the present check behind a verdict and the operations that the verdict judged. */
export type UsedCheck = {
  /** Read the project that stores the check's outputs. */
  readonly projectId: string;

  /** Read the digest of the check definition that was in force. */
  readonly definition: string;

  /** List the started operations whose own report an observation judged, in the check's order. */
  readonly operations: readonly StartedOperation[];
};

/** Extend a verdict with the check that its imports had to come from. */
export type ImportVerdict = Verdict & {
  /** Read what the verdict used of the present check. */
  readonly check:
    /** The criterion has a present check. Its judged operations can still be incomplete. */
    | UsedCheck
    /** The criterion has no present check, so no import counted. */
    | null;
};

/** Accept an evaluation without `verified`, so that no caller can vouch for its own reports. */
const UnverifiedEvaluation = S.Struct({
  /** Specify the candidate that observations must match to influence verdicts. */
  candidate: Evaluation.fields.candidate,

  /** Supply at least one criterion and use distinct criterion identifiers. */
  criteria: Evaluation.fields.criteria,

  /** Supply zero or more trial observations from the evaluation harness. */
  records: Evaluation.fields.records,
});

/** Reject malformed evidence and any undeclared field, including a supplied `verified`. */
const decodeUnverified = S.decodeUnknownSync(UnverifiedEvaluation, {
  onExcessProperty: "error",
});

/** Check that this operation of this owner produced the output. */
function isProducedBy(output: ImportedOutput, { ownerId, operationId }: StartedOperation) {
  // Operation identifiers are unique only for one owner, so another owner can use the same one.
  return ownerId === output.ownerId && operationId === output.operationId;
}

/** Check that the harness itself started the operation that produced this output. */
function isStarted(output: ImportedOutput, operations: readonly StartedOperation[]) {
  /** Attribute the output to one started operation. */
  function producedOutput(operation: StartedOperation) {
    return isProducedBy(output, operation);
  }

  return operations.some(producedOutput);
}

/** List the imported reports that this criterion's present check produced for the candidate. */
function currentReports(
  plan: Plan,
  candidate: Request["candidate"],
  { projectId, definition, operations }: StartedCheck,
  imports: readonly ImportedOutput[],
) {
  /** Match the import's project, role, tool, definition, candidate and operation to this check. */
  function isCurrentReport(output: ImportedOutput) {
    return (
      // Owner, operation and digest are unique only within one project.
      output.projectId === projectId &&
      output.kind === "report" &&
      output.tool === plan.tool &&
      output.definition === definition &&
      isDeepStrictEqual(output.candidate, candidate) &&
      // An agent can write a file that looks exactly like a passed report, so only the operations
      // that the harness started itself can prove a check.
      isStarted(output, operations)
    );
  }

  return imports.filter(isCurrentReport);
}

/** Check that the observation names the operation whose report it judges. */
function isBound(entry: RecordEntry) {
  return entry.operationId !== undefined;
}

/**
 * Leave out unbound observations once one is bound. Reports of two operations can have equal bytes,
 * so an unbound observation could otherwise judge an operation whose own check was skipped.
 */
function attributable(entries: readonly RecordEntry[]) {
  const bound = entries.filter(isBound);

  return bound.length > 0 ? bound : entries;
}

/** Check that an observation with this outcome judges the report that it names. */
function judgesReport(outcome: Status) {
  return outcome === "passed" || outcome === "failed";
}

/** Select the observations of this criterion that can judge an operation by its report. */
function judgingObservations(
  plan: Plan,
  candidate: Request["candidate"],
  records: readonly RecordEntry[],
  reports: readonly ImportedOutput[],
) {
  /** Skip an observation that the verdict ignores. */
  function countsForPlan(entry: RecordEntry) {
    return matches(entry, plan, candidate);
  }

  /** Skip an observation that neither passes nor fails by itself. */
  function passesOrFails(entry: RecordEntry) {
    return judgesReport(supported(entry, plan, reports));
  }

  return attributable(records.filter(countsForPlan)).filter(passesOrFails);
}

/** List the started operations whose own report one of these observations judges. */
function judgedOperations(
  operations: readonly StartedOperation[],
  reports: readonly ImportedOutput[],
  observations: readonly RecordEntry[],
) {
  /** Look for an observation that judges this report. */
  function isJudgedReport(report: ImportedOutput) {
    /** Compare the report with the one that this observation names. */
    function judgesThisReport(entry: RecordEntry) {
      return supports(report, entry);
    }

    return observations.some(judgesThisReport);
  }

  const judged = reports.filter(isJudgedReport);

  /** Look for a judged report that the operation itself left. */
  function hasJudgedReport(operation: StartedOperation) {
    /** Attribute one report to the operation. */
    function cameFromOperation(report: ImportedOutput) {
      return isProducedBy(report, operation);
    }

    return judged.some(cameFromOperation);
  }

  return operations.filter(hasJudgedReport);
}

/** Copy only the two names of an operation, because the caller's object can hold more. */
function operationName({ ownerId, operationId }: StartedOperation): StartedOperation {
  return {
    ownerId,
    operationId,
  };
}

/** Name the check behind a verdict together with the operations that the verdict judged. */
function describeUse(
  { projectId, definition }: StartedCheck,
  judged: readonly StartedOperation[],
): UsedCheck {
  return {
    projectId,
    definition,
    operations: judged.map(operationName),
  };
}

/** Lower a pass to inconclusive and keep its samples. Return any other verdict unchanged. */
function withoutPass(verdict: Verdict): Verdict {
  if (verdict.status !== "passed") {
    return verdict;
  }

  return {
    ...verdict,
    status: "inconclusive",
  };
}

/** Compute one criterion's verdict from the reports that its present check produced. */
function assessImports(
  plan: Plan,
  candidate: Request["candidate"],
  records: readonly RecordEntry[],
  check: StartedCheck | undefined,
  imports: readonly ImportedOutput[],
): ImportVerdict {
  // Without a present check, nothing shows that a stored report is still current.
  if (check === undefined) {
    return {
      ...assess(plan, candidate, records, []),
      check: null,
    };
  }

  const reports = currentReports(plan, candidate, check, imports);

  const verdict = assess(plan, candidate, records, reports);

  const observations = judgingObservations(plan, candidate, records, reports);

  const judged = judgedOperations(check.operations, reports, observations);

  const isComplete = judged.length === check.operations.length;

  // A report that is missing or that nobody judged can belong to a failed run, which a pass beside
  // it would hide.
  const supportedVerdict = isComplete ? verdict : withoutPass(verdict);

  return {
    ...supportedVerdict,
    check: describeUse(check, judged),
  };
}

/**
 * Recompute each verdict, counting an import only for the check that produced it. A criterion
 * passes only if an observation judges the current report of every started operation of its check,
 * and that observation must pass or fail by itself. A reported pass with a failed required item or
 * without the planned metric does neither. Otherwise a pass could hide a failed run whose report is
 * missing or was never judged. After a run that ended early or skipped the check, a passing retry
 * on the same candidate therefore stays inconclusive. An observation with an `operationId` judges
 * only that operation. Without any such observation of the criterion, one observation judges every
 * operation whose report has the same owner and bytes, so a skipped run can stay unnoticed.
 * The observations come from the trusted harness, and their status is not compared with the content
 * of the report. One import can support several trials of its criterion.
 * @param input Evaluation without `verified`. Malformed input throws, as it does in evaluate.
 * @param checks Present check for each criterion identifier. Without one, no report is current.
 * @param imports Outputs whose bytes are stored under their project, owner and digest.
 * @returns The frozen result of evaluate, in which each verdict also names the check it used.
 */
export function evaluateImports(
  input: unknown,
  checks: ReadonlyMap<string, StartedCheck>,
  imports: readonly ImportedOutput[],
) {
  const request = decodeUnverified(input);

  // One shared list would let a report of one criterion support another with the same bytes.
  /** Rely only on the reports of this criterion's own check. */
  function assessOwnReports(plan: Plan, records: readonly RecordEntry[]) {
    return assessImports(plan, request.candidate, records, checks.get(plan.id), imports);
  }

  return judge(request, assessOwnReports);
}
