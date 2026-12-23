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

/** Keep the reported outcome when operation and evidence support it; otherwise return inconclusive. */
function supported(entry: RecordEntry, plan: Plan, verified: Request["verified"]): Status {
  if (entry.operation !== "completed") {
    return "inconclusive";
  }

  if (entry.check === "skipped") {
    return "skipped";
  }

  /** Compare this verified artifact's owner and digest with the observation's report. */
  function matchesObservationReport(ref: NonNullable<typeof verified>[number]) {
    return isDeepStrictEqual(ref, entry.report);
  }

  /** Determine whether any verified artifact matches the observation's report by owner and digest. */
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
  verified: Request["verified"],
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

/** Supply the reports that count for one criterion and state whether they cover every known run. */
type CountedReports = {
  /** List the reports that can support an observation of this criterion. */
  readonly verified: Request["verified"];

  /**
   * State whether every started operation known to the caller has a report in the list that an
   * observation of this criterion names, and that observation passes or fails by itself. A missing
   * report and one that nobody judged both make this false.
   */
  readonly complete: boolean;
};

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

/** Reject ambiguous histories and recompute each verdict from the reports that count for it. */
function judge(
  request: UnverifiedRequest,
  reportsFor: (plan: Plan, records: readonly RecordEntry[]) => CountedReports,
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

  /** Compute this criterion's verdict using the request and retained observations. */
  function deriveCriterionVerdict(plan: NonNullable<typeof request.criteria>[number]) {
    const { verified, complete } = reportsFor(plan, records);

    const verdict = assess(plan, request.candidate, records, verified);

    // A report that is missing or that nobody judged can belong to a failed run, which a pass
    // beside it would hide.
    return complete ? verdict : withoutPass(verdict);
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
  function suppliedReports(): CountedReports {
    return {
      verified: request.verified,
      // This input names no started operations, so no report can be known to be missing.
      complete: true,
    };
  }

  return judge(request, suppliedReports);
}

/** Describe one stored output and the check that produced it, as the import recorded them. */
export type ImportedOutput = {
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
  /** Supply the digest of the check definition that is in force now. */
  readonly definition: string;

  /**
   * List every operation in which the harness itself ran this check for the evaluated candidate,
   * also a run that failed or left no report.
   */
  readonly operations: readonly StartedOperation[];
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

/** Reduce an import to the owner and digest that an observation names as its report. */
function reportIdentity({ ownerId, digest }: ImportedOutput) {
  return {
    ownerId,
    digest,
  };
}

/** List the reports by the owner and digest that observations name. */
function reportIdentities(reports: readonly ImportedOutput[]): Request["verified"] {
  return reports.map(reportIdentity);
}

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

/** Check that this operation left at least one of the reports. */
function hasReport(operation: StartedOperation, reports: readonly ImportedOutput[]) {
  /** Attribute one report to the operation. */
  function cameFromOperation(report: ImportedOutput) {
    return isProducedBy(report, operation);
  }

  return reports.some(cameFromOperation);
}

/**
 * Check that every started operation left one of these named reports. An operation fails the check
 * if its own report is missing, even if another has equal bytes, or if no observation judges it.
 */
function everyOperationReported(
  operations: readonly StartedOperation[],
  reports: readonly ImportedOutput[],
) {
  /** Look for a report of one started operation. */
  function leftReport(operation: StartedOperation) {
    return hasReport(operation, reports);
  }

  return operations.every(leftReport);
}

/** List the imported reports that this criterion's present check produced for the candidate. */
function currentReports(
  plan: Plan,
  candidate: Request["candidate"],
  { definition, operations }: StartedCheck,
  imports: readonly ImportedOutput[],
) {
  /** Match the import's role, tool, definition, candidate and operation to this check. */
  function isCurrentReport(output: ImportedOutput) {
    return (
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

/** Check that the observation names this report by its owner and digest. */
function namesReport(entry: RecordEntry, report: ImportedOutput) {
  return isDeepStrictEqual(entry.report, reportIdentity(report));
}

/** Check that an observation with this outcome judges the report that it names. */
function judgesReport(outcome: Status) {
  return outcome === "passed" || outcome === "failed";
}

/**
 * Select the reports that an observation of this criterion names, if that observation passes or
 * fails by itself. Two operations of one owner can share an observation if their reports have equal
 * bytes, which is harmless because equal reports state the same result.
 */
function namedReports(
  plan: Plan,
  candidate: Request["candidate"],
  records: readonly RecordEntry[],
  reports: readonly ImportedOutput[],
) {
  const verified = reportIdentities(reports);

  /** Look for an observation that names and judges this report. */
  function isNamed(report: ImportedOutput) {
    /** Skip an observation that the verdict ignores or that neither passes nor fails. */
    function countsAndJudgesReport(entry: RecordEntry) {
      return (
        matches(entry, plan, candidate) &&
        namesReport(entry, report) &&
        judgesReport(supported(entry, plan, verified))
      );
    }

    return records.some(countsAndJudgesReport);
  }

  return reports.filter(isNamed);
}

/**
 * Select a criterion's current reports and decide whether they are complete. They are not if the
 * report of a started run is missing, or if no observation of this criterion that passes or fails
 * by itself names it.
 */
function countedReports(
  plan: Plan,
  candidate: Request["candidate"],
  records: readonly RecordEntry[],
  check: StartedCheck | undefined,
  imports: readonly ImportedOutput[],
): CountedReports {
  // Without a present check, nothing shows that a stored report is still current.
  if (check === undefined) {
    return {
      verified: [],
      complete: false,
    };
  }

  const reports = currentReports(plan, candidate, check, imports);

  const named = namedReports(plan, candidate, records, reports);

  return {
    verified: reportIdentities(reports),
    complete: everyOperationReported(check.operations, named),
  };
}

/**
 * Recompute each verdict, counting an import only for the check that produced it. A criterion
 * passes only if every started operation of its check has a current report that an observation of
 * this criterion names, and that observation must pass or fail by itself. A reported pass with a
 * failed required item or without the planned metric does neither. Otherwise a pass could hide a
 * failed run whose report is missing or was never judged. After a run that ended early or skipped
 * the check, a passing retry on the same candidate therefore stays inconclusive, unless both
 * reports have equal bytes. The observations come from the trusted harness, and their status is
 * not compared with the content of the report. One import can support several trials of its
 * criterion.
 * @param input Evaluation without `verified`. Malformed input throws, as it does in evaluate.
 * @param checks Present check for each criterion identifier. Without one, no report is current.
 * @param imports Outputs whose bytes are stored under their owner and digest.
 * @returns The same frozen result as evaluate.
 */
export function evaluateImports(
  input: unknown,
  checks: ReadonlyMap<string, StartedCheck>,
  imports: readonly ImportedOutput[],
): ReturnType<typeof evaluate> {
  const request = decodeUnverified(input);

  // One shared list would let a report of one criterion support another with the same bytes.
  /** Select this criterion's own reports and note whether one is missing or was never judged. */
  function importedReports(plan: Plan, records: readonly RecordEntry[]) {
    return countedReports(plan, request.candidate, records, checks.get(plan.id), imports);
  }

  return judge(request, importedReports);
}
