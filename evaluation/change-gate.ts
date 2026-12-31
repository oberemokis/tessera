import { Schema as S } from "effect";
import type {
  ChangedFile,
  ChangeInspection,
  Check,
  Citation,
  CommitStatus,
  Job,
  Run,
} from "../runtime/change-inspection.ts";
import { isComplete } from "../runtime/coverage.ts";
import type { CheckStatus } from "./evidence.ts";
import { filesAt, text, workProblem, type Cited } from "./inspection-parts.ts";
import { judgeJob, RequiredJob, type JobFinding } from "./pipeline-gate.ts";
import { judgeRunOrigin, type OriginProblem } from "./run-origin.ts";
import { compareWorkflowFile } from "./workflow-identity.ts";

/** Supply a complete commit identifier in lowercase, as SHA-1 or SHA-256. */
export const Revision = S.String.check(S.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u));

/** Name the workflow that must have produced a check. */
const RequiredWorkflow = S.Struct({
  /** Supply the path of the workflow file within the repository. */
  path: text,

  /** Name the only event whose runs count. */
  event: text,
});

/** Require a check run by its name and its producer. */
const RequiredCheckRun = S.Struct({
  /** Select a requirement that a check run satisfies. */
  kind: S.Literal("check"),

  /** Identify the app that must have reported the check. The same name elsewhere never counts. */
  appId: text,

  /** Supply the exact name of the check. */
  name: text,

  /**
   * Optionally require a workflow and its event. Without it only a check that no workflow run
   * produced counts, so omit it only for an app that runs no workflow.
   */
  workflow: S.optionalKey(RequiredWorkflow),
});

/** Require a commit status by its context and its creator. */
const RequiredStatus = S.Struct({
  /** Select a requirement that a commit status satisfies. */
  kind: S.Literal("status"),

  /** Supply the exact context of the status. */
  context: text,

  /** Identify the account that must have created the status. */
  creatorId: text,

  /**
   * Optionally promise that one producer alone holds the credential of this account. No host can
   * confirm that, so declare it only for an account that the project controls. Without it a counted
   * status carries the caveat `producerUnproven`.
   */
  exclusiveCreator: S.optionalKey(S.Literal(true)),
});

/** Name one check that the candidate needs, together with its only accepted producer. */
export const RequiredCheck = S.Union([
  /** Require a check run. */
  RequiredCheckRun,

  /** Require a commit status. */
  RequiredStatus,

  /** Require a job of a pipeline. */
  RequiredJob,
]);

/** Receive one required check. */
export type RequiredCheck = typeof RequiredCheck.Type;

/** Select the revision that the checks must have run for. */
const GateCandidate = S.Union([
  /** Judge the newest commit of the change. A result for a merge of it never counts. */
  S.Struct({
    /** Select the head of the change or the requested revision. */
    kind: S.Literal("head"),
  }),

  /** Judge the merge that the host prepared of the target tip and the head. */
  S.Struct({
    /** Select the prepared merge. */
    kind: S.Literal("merge"),
  }),

  /** Judge one commit of a merge queue. */
  S.Struct({
    /** Select a merge group. */
    kind: S.Literal("mergeGroup"),

    /** Supply the exact commit of the group. */
    sha: Revision,
  }),
]);

/** Declare what a project requires before a candidate passes. It comes from trusted settings. */
export const GatePolicy = S.Struct({
  /** Select the revision that every required check must name. */
  candidate: GateCandidate,

  /** List the required checks. An empty list is refused, because it would pass without evidence. */
  checks: S.NonEmptyArray(RequiredCheck),
});

/** Receive the declared requirements of a project. */
export type GatePolicy = typeof GatePolicy.Type;

/** Explain one finding that keeps the candidate from passing. */
export type GateReason = {
  /** Receive a stable category of the finding. */
  readonly code:
    /**
     * No result exists for the required check, or a completed run or pipeline ended without it. A
     * successful trigger job that started no pipeline counts as such an end too. Without a check the
     * policy requires nothing, so nothing could prove the candidate.
     */
    | "missing"
    /** The result or the pipeline that must contain it belongs to another revision. */
    | "wrongRevision"
    /**
     * Another app or account reported a result under the required name, or the pipeline belongs to
     * another project than the required one.
     */
    | "wrongProducer"
    /** The check has not completed, or a run or pipeline that has not completed still lacks it. */
    | "pending"
    /** The check completed without a success or a failure, for example because it was skipped. */
    | "notSucceeded"
    /** The check failed. For a job this also counts if its pipeline may pass without it. */
    | "failed"
    /**
     * The inspection lacks a part that could contain another result, or the identifiers of
     * pipelines or jobs do not tell which one is the newest.
     */
    | "incompleteCoverage"
    /** The inspection does not name the selected revision. */
    | "candidateUnresolved"
    /**
     * Another workflow file or event produced the check, a workflow run did although the
     * requirement declares none, or the check of a declared workflow names no run. For a job
     * something else than the declared source started the pipeline.
     */
    | "wrongWorkflow"
    /**
     * The change edits, adds, renames or deletes the required workflow file or the file that defines
     * the first pipeline of a required job. The first pipeline is the one that `source` and
     * `projectId` select. The file that defines a started pipeline is not watched.
     */
    | "workflowChanged"
    /**
     * Two commits of the candidate contain different versions of the required workflow file. The
     * finding cites a counted check, because either version could have produced it.
     */
    | "workflowDiffers"
    /** The check succeeded, but its job completed with another conclusion. The job is cited. */
    | "contradictory"
    /**
     * The run of a counted check may have tested another commit, and nothing proves that it belongs
     * to the change (`runOriginUnknown`), it can belong to another change (`otherChange`) or to an
     * earlier target of this one (`targetChanged`). The run is cited.
     */
    | OriginProblem;

  /** Receive the required check, unless the finding concerns the whole candidate. */
  readonly check?: RequiredCheck;

  /** Receive the source of the finding. It is absent when nothing was found. */
  readonly citation?: Citation;
};

/** Name a known limit of the evidence that does not change the status. */
export type GateCaveat =
  /**
   * A counted check comes from a run that is not known to have tested the listed commit, or that
   * does not say so. Such a run usually tests a merge of the head with its target, and the host does
   * not report which one. For a change a run that says so also needs a proven origin, or the result
   * has a finding. An earlier tip of the same target stays possible. A counted job has this limit if
   * a trigger job led to a pipeline of another project, whose commit does not show what was tested.
   */
  | "testedCommitUnknown"
  /**
   * A counted check belongs to a declared workflow, but the inspection does not prove that the
   * workflow file is the same at the head, the target tip and the prepared merge. A file was not
   * read, no commit contains it, the target tip is unknown, or the versions differ, which is a
   * finding too. Every counted job has this limit, because included files and project settings can
   * change it and are not read. A branch that began before the target changed the pipeline file also
   * runs its older copy, and no finding says so.
   */
  | "workflowUnverified"
  /**
   * A counted status names its account, but not the producer behind it. The policy does not promise
   * that one producer alone holds the credential, or the host shows that several share the account.
   */
  | "producerUnproven";

/** Receive the judgement of one candidate. */
export type GateResult = {
  /** Receive the outcome in the terms of every other check. Only `passed` permits to continue. */
  readonly status: CheckStatus;

  /** Receive the judged commit, or null when the inspection does not name the selected one. */
  readonly sha:
    /** The checks were compared with this commit. */
    | string
    /** The selected revision is unknown. */
    | null;

  /** List every finding that prevents a pass. The list is empty for a passed candidate. */
  readonly reasons: readonly GateReason[];

  /** List the known limits of the evidence, each code once. A passed candidate can have some. */
  readonly caveats: readonly GateCaveat[];
};

/** Receive a declared workflow. */
type RequiredWorkflow = typeof RequiredWorkflow.Type;

/** Receive a required check run. */
type RequiredCheckRun = typeof RequiredCheckRun.Type;

/** Receive a required commit status. */
type RequiredStatus = typeof RequiredStatus.Type;

/** Pair the category of a miss with the results that explain it. */
type NearMiss = {
  /** Receive the category to report if such a result exists. */
  readonly code: GateReason["code"];

  /** List the newest results of this kind. Several can share one time. */
  readonly results: readonly Cited[];
};

/** Receive what one required check contributes to the result. */
type Judgement = {
  /** List the findings against the required check. */
  readonly reasons: readonly GateReason[];

  /** List the known limits of the counted evidence. */
  readonly caveats: readonly GateCaveat[];
};

/** Report a result that keeps the required check from passing. */
function citedReason(
  code: GateReason["code"],
  check: RequiredCheck,
  { citation }: Cited,
): GateReason {
  return {
    code,
    check,
    citation,
  };
}

/** Report that no result exists for the required check. */
function missingReason(check: RequiredCheck): GateReason {
  return {
    code: "missing",
    check,
  };
}

/** Judge nothing, because an unread item could contain another result. */
function incompleteJudgement(check: RequiredCheck): Judgement {
  return {
    reasons: [
      {
        code: "incompleteCoverage",
        check,
      },
    ],
    caveats: [],
  };
}

/** Explain a miss by the first kind of result that exists, or report that nothing was found. */
function explainMiss(check: RequiredCheck, misses: readonly NearMiss[]): GateReason {
  for (const { code, results } of misses) {
    const [newest] = results;

    if (newest) {
      return citedReason(code, check, newest);
    }
  }

  return missingReason(check);
}

/** Keep every item of the newest time, because the order of equal times is unknown. */
function newestItems<T>(items: readonly T[], timeOf: (item: T) => number): readonly T[] {
  let newest = -Infinity;

  for (const item of items) {
    newest = Math.max(newest, timeOf(item));
  }

  /** Detect an item of the newest time. */
  function isNewest(item: T) {
    return timeOf(item) === newest;
  }

  return items.filter(isNewest);
}

/** Read the start of a check. An unknown one ranks last among the known ones. */
function startOf({ startedAt }: Check) {
  return startedAt ?? -1;
}

/** Keep the checks that started last. */
function newestChecks(checks: readonly Check[]) {
  return newestItems(checks, startOf);
}

/** Read the creation time of a status. */
function creationOf({ createdAt }: CommitStatus) {
  return createdAt;
}

/** Keep the statuses that were created last. */
function newestStatuses(statuses: readonly CommitStatus[]) {
  return newestItems(statuses, creationOf);
}

/** Require the whole list of files for a declared workflow, whose file could be among them. */
function isWorkflowCovered({ files }: ChangeInspection, { workflow }: RequiredCheckRun) {
  // A revision without a change has no list of files, so none can be missing.
  return workflow === undefined || files === undefined || isComplete(files);
}

/**
 * Require every part that could contain another result for the check. The runs and the jobs matter
 * without a declared workflow too, because only they show that a run produced a check.
 */
function isCheckCovered(inspection: ChangeInspection, required: RequiredCheckRun) {
  const { checks, runs, jobs } = inspection;

  return [checks, runs, jobs].every(isComplete) && isWorkflowCovered(inspection, required);
}

/** Receive the workflow file and the event of a check or a run. */
type WorkflowSource = Pick<
  Check,
  /** Receive the path of the workflow file. It is absent for a check without a run. */
  | "workflowPath"
  /** Receive the event that started the run. It is absent for a check without a run. */
  | "event"
>;

/** Compare the workflow file and the event exactly. */
function comesFrom({ workflowPath, event }: WorkflowSource, workflow: RequiredWorkflow) {
  return workflowPath === workflow.path && event === workflow.event;
}

/** Detect a check that no workflow run produced. */
function hasNoRun({ runId }: Check) {
  return runId === undefined;
}

/** Compare the declared workflow. Without one only a check that no run produced is accepted. */
function hasRequiredWorkflow(check: Check, { workflow }: RequiredCheckRun) {
  return workflow ? comesFrom(check, workflow) : hasNoRun(check);
}

/** Detect a check with the required name that the app reported for the commit, in any workflow. */
function isReportedFor(check: Check, sha: string, { name, appId }: RequiredCheckRun) {
  return check.name === name && check.appId === appId && check.sha === sha;
}

/** Select the checks that the requirement describes, whatever their conclusion is. */
function matchingChecks({ checks }: ChangeInspection, sha: string, required: RequiredCheckRun) {
  /** Compare every declared property exactly. */
  function isMatching(check: Check) {
    return isReportedFor(check, sha, required) && hasRequiredWorkflow(check, required);
  }

  return checks.items.filter(isMatching);
}

/** Detect a check that a workflow run must have produced, although no such run is listed. */
function lacksExpectedRun(check: Check) {
  return check.expectsRun && hasNoRun(check);
}

/**
 * Detect a check for the requirement whose run was not listed, whatever its conclusion is. Its
 * workflow and its attempt are unknown, so it could be the result that counts.
 */
function hasUnlistedRun({ checks }: ChangeInspection, sha: string, required: RequiredCheckRun) {
  /** Compare the check without its workflow, which only the run could name. */
  function isUnlisted(check: Check) {
    return isReportedFor(check, sha, required) && lacksExpectedRun(check);
  }

  return checks.items.some(isUnlisted);
}

/**
 * Explain why no check matches, starting with the closest kind of result. Each kind drops one
 * property from the comparison, and that property must differ, because nothing matched.
 */
function explainMissingCheck(
  { checks }: ChangeInspection,
  sha: string,
  required: RequiredCheckRun,
): GateReason {
  /** Detect a check that differs only in its workflow or event, or in having a run at all. */
  function hasOtherWorkflow(check: Check) {
    return isReportedFor(check, sha, required);
  }

  /** Detect a check that another app reported for the commit. */
  function hasOtherApp({ name, sha: tested }: Check) {
    return name === required.name && tested === sha;
  }

  /** Detect a check that the app reported for another commit. */
  function hasOtherCommit({ name, appId }: Check) {
    return name === required.name && appId === required.appId;
  }

  return explainMiss(required, [
    {
      code: "wrongWorkflow",
      results: newestChecks(checks.items.filter(hasOtherWorkflow)),
    },
    {
      code: "wrongProducer",
      results: newestChecks(checks.items.filter(hasOtherApp)),
    },
    {
      code: "wrongRevision",
      results: newestChecks(checks.items.filter(hasOtherCommit)),
    },
  ]);
}

/** Look up each listed run by its identifier. */
type ListedRuns = ReadonlyMap<string, Run>;

/** Take each listed run once, with its newest attempt. */
function newestRuns({ runs }: ChangeInspection): ListedRuns {
  const newest = new Map<string, Run>();

  for (const run of runs.items) {
    const { id } = run.citation;

    const known = newest.get(id);

    // The schema permits a repeated run, and its newest attempt must win in either order.
    const isNewer = !known || run.attempt > known.attempt;

    if (isNewer) {
      newest.set(id, run);
    }
  }

  return newest;
}

/** Detect a check without an attempt or with a later one than its listed run. */
function isBeyondRun({ attempt }: Check, run: Run) {
  // If the list of runs is behind, an older success would otherwise hide the later check.
  return attempt === undefined || attempt > run.attempt;
}

/**
 * Detect a check whose attempt the list of runs does not know, whatever its conclusion is. An older
 * attempt than the listed one is known history.
 */
function hasUnknownAttempt(matching: readonly Check[], runs: ListedRuns) {
  /** Detect a check whose run is not listed or does not reach its attempt. */
  function isUnknown(check: Check) {
    if (check.runId === undefined) {
      return false;
    }

    const run = runs.get(check.runId);

    return !run || isBeyondRun(check, run);
  }

  return matching.some(isUnknown);
}

/** Collect the newest checks without a run. Only their time can tell which of them still counts. */
function newestWithoutRun(matching: readonly Check[]) {
  return new Set(newestChecks(matching.filter(hasNoRun)));
}

/** Select the checks of the newest attempt of each run and the newest checks without a run. */
function countedChecks(matching: readonly Check[], runs: ListedRuns) {
  const newest = newestWithoutRun(matching);

  /** Detect a check that no later one replaced. */
  function isCounted(check: Check) {
    if (check.runId !== undefined) {
      return check.attempt === runs.get(check.runId)?.attempt;
    }

    // A check without a start could be the newest one, so it counts too.
    return check.startedAt === null || newest.has(check);
  }

  return matching.filter(isCounted);
}

/** Read the run of a check. */
function runOf({ runId }: Check) {
  return runId;
}

/** Collect the runs of some checks. */
function runsOf(checks: readonly Check[]) {
  return new Set(checks.map(runOf));
}

/** Select the checks that one run produced in any attempt. */
function checksOfRun(checks: readonly Check[], id: string) {
  /** Detect a check of the run. */
  function isOfRun({ runId }: Check) {
    return runId === id;
  }

  return checks.filter(isOfRun);
}

/** Hold the checks that match one requirement and the runs that can supply them. */
type Evidence = {
  /** List the matching checks of every attempt. */
  readonly matching: readonly Check[];

  /** Look up the listed runs. */
  readonly runs: ListedRuns;
};

/** Look up the problem of each run whose origin is not proven by the identifier of the run. */
type OriginProblems = ReadonlyMap<string, OriginProblem>;

/** Detect a check whose run states that it may have tested another commit than the listed one. */
function mayTestOtherCommit({ testedListedCommit }: Check) {
  return testedListedCommit === false;
}

/**
 * Detect a run that the listed commit does not tie to the change, so that its origin matters. Its
 * checks tell that. All matching checks share one workflow and event, so they also speak for a run
 * without a check.
 */
function needsOrigin(matching: readonly Check[], id: string) {
  const own = checksOfRun(matching, id);

  const witnesses = own.length > 0 ? own : matching;

  return witnesses.some(mayTestOtherCommit);
}

/** Judge the origin of every run that needs one. */
function findOriginProblems(
  inspection: ChangeInspection,
  { matching, runs }: Evidence,
): OriginProblems {
  const problems = new Map<string, OriginProblem>();

  for (const [id, run] of runs) {
    const problem = needsOrigin(matching, id) ? judgeRunOrigin(inspection, run) : undefined;

    if (problem) {
      problems.set(id, problem);
    }
  }

  return problems;
}

/** Detect a run of another change or target. A run of unknown origin could be the right one. */
function isForeign(problem: OriginProblem | undefined) {
  return problem === "otherChange" || problem === "targetChanged";
}

/**
 * Drop the foreign runs with their checks if another run without a problem supplies the check in
 * any attempt. Otherwise keep them, because they explain why the candidate does not pass.
 */
function dropForeignRuns(evidence: Evidence, problems: OriginProblems): Evidence {
  const { matching, runs } = evidence;

  /** Detect a check of a run whose origin has no problem. */
  function hasSoundRun({ runId }: Check) {
    return runId !== undefined && !problems.has(runId);
  }

  if (!matching.some(hasSoundRun)) {
    return evidence;
  }

  /** Detect a check that no foreign run produced. */
  function isOwnCheck({ runId }: Check) {
    return runId === undefined || !isForeign(problems.get(runId));
  }

  /** Detect a listed run that is not foreign. */
  function isOwnRun([id]: readonly [string, Run]) {
    return !isForeign(problems.get(id));
  }

  return {
    matching: matching.filter(isOwnCheck),
    runs: new Map([...runs].filter(isOwnRun)),
  };
}

/**
 * Name the commits that can list a run of the judged one. A provider can list the run of a merge
 * under the head.
 */
function listingCommits({ candidate }: ChangeInspection, sha: string): ReadonlySet<string> {
  return new Set([sha, candidate.head]);
}

/**
 * Select the runs that must supply the required check. These are the runs that already did in any
 * attempt, and the runs of the declared workflow for these commits. Without a declared workflow no
 * run is concerned.
 */
function concernedRuns(
  { workflow }: RequiredCheckRun,
  commits: ReadonlySet<string>,
  matching: readonly Check[],
  runs: ListedRuns,
): readonly Run[] {
  if (!workflow) {
    return [];
  }

  const suppliers = runsOf(matching);

  const concerned: Run[] = [];

  for (const run of runs.values()) {
    const isDeclared = commits.has(run.sha) && comesFrom(run, workflow);

    const isConcerned = isDeclared || suppliers.has(run.citation.id);

    if (isConcerned) {
      concerned.push(run);
    }
  }

  return concerned;
}

/** Count the matching checks of one run for each of its attempts. */
function countByAttempt(matching: readonly Check[], id: string): ReadonlyMap<number, number> {
  const counts = new Map<number, number>();

  for (const { attempt } of checksOfRun(matching, id)) {
    if (attempt !== undefined) {
      counts.set(attempt, (counts.get(attempt) ?? 0) + 1);
    }
  }

  return counts;
}

/** Find the largest count of an earlier attempt. At least one check is always expected. */
function expectedCount(counts: ReadonlyMap<number, number>, newest: number) {
  let expected = 1;

  for (const [attempt, count] of counts) {
    if (attempt < newest) {
      expected = Math.max(expected, count);
    }
  }

  return expected;
}

/**
 * Detect a run whose newest attempt has no matching check or fewer than an earlier attempt. Several
 * jobs can share one name, so a single check does not prove that all of them were repeated.
 */
function lacksChecks({ citation, attempt }: Run, matching: readonly Check[]) {
  const counts = countByAttempt(matching, citation.id);

  return (counts.get(attempt) ?? 0) < expectedCount(counts, attempt);
}

/** Report every concerned run that lacks the check. A run that has not completed can supply it. */
function reportRuns(
  required: RequiredCheckRun,
  concerned: readonly Run[],
  matching: readonly Check[],
): readonly GateReason[] {
  const reasons: GateReason[] = [];

  for (const run of concerned) {
    if (lacksChecks(run, matching)) {
      const code = run.status === "completed" ? "missing" : "pending";

      reasons.push(citedReason(code, required, run));
    }
  }

  return reasons;
}

/** Report the run of every counted check whose origin is not proven, in the order of the runs. */
function reportOrigins(
  required: RequiredCheckRun,
  counted: readonly Check[],
  runs: ListedRuns,
  problems: OriginProblems,
): readonly GateReason[] {
  const suppliers = runsOf(counted);

  const reasons: GateReason[] = [];

  for (const [id, run] of runs) {
    const code = suppliers.has(id) ? problems.get(id) : undefined;

    if (code) {
      reasons.push(citedReason(code, required, run));
    }
  }

  return reasons;
}

/** Find the job behind a successful check that completed without a success. */
function contradictingJob({ jobs }: ChangeInspection, check: Check) {
  /** Detect such a job. A check and its job share their identifier. */
  function isContradicting({ citation, status, conclusion }: Job) {
    const isUnsuccessful = status === "completed" && conclusion !== "success";

    return isUnsuccessful && citation.id === check.citation.id;
  }

  return jobs.items.find(isContradicting);
}

/** Explain why the record refutes a successful check, or return nothing when it does not. */
function explainSuccess(
  inspection: ChangeInspection,
  required: RequiredCheckRun,
  check: Check,
): GateReason | undefined {
  const lacksRun = required.workflow !== undefined && hasNoRun(check);

  // Without a run nothing confirms the workflow that the check names.
  if (lacksRun) {
    return citedReason("wrongWorkflow", required, check);
  }

  const job = contradictingJob(inspection, check);

  return job ? citedReason("contradictory", required, job) : undefined;
}

/** Explain why a counted check proves no success, or return nothing when it does. */
function explainCheck(
  inspection: ChangeInspection,
  required: RequiredCheckRun,
  check: Check,
): GateReason | undefined {
  const code = workProblem(check);

  return code ? citedReason(code, required, check) : explainSuccess(inspection, required, check);
}

/** Report every counted check that did not succeed or whose success the record refutes. */
function reportChecks(
  inspection: ChangeInspection,
  required: RequiredCheckRun,
  counted: readonly Check[],
): readonly GateReason[] {
  const reasons: GateReason[] = [];

  for (const check of counted) {
    const reason = explainCheck(inspection, required, check);

    if (reason) {
      reasons.push(reason);
    }
  }

  return reasons;
}

/** Report every change of the required workflow file, because its checks then judge themselves. */
function reportWorkflowEdits(
  inspection: ChangeInspection,
  required: RequiredCheckRun,
): readonly GateReason[] {
  const { workflow } = required;

  if (!workflow) {
    return [];
  }

  /** Report one change of the file. */
  function reportEdit(file: ChangedFile) {
    return citedReason("workflowChanged", required, file);
  }

  return filesAt(inspection, workflow.path).map(reportEdit);
}

/**
 * Compare the file of the declared workflow between the commits of the candidate. Return nothing
 * without a declared workflow or a counted check, because no file concerns the result then.
 */
function compareRequiredWorkflow(
  inspection: ChangeInspection,
  { workflow }: RequiredCheckRun,
  counted: readonly Check[],
) {
  if (!workflow) {
    return undefined;
  }

  return counted.length > 0 ? compareWorkflowFile(inspection, workflow.path) : undefined;
}

/** Report different versions of the declared workflow file once, with the newest counted check. */
function reportWorkflowDifference(
  inspection: ChangeInspection,
  required: RequiredCheckRun,
  counted: readonly Check[],
): readonly GateReason[] {
  const [newest] = newestChecks(counted);

  if (!newest) {
    return [];
  }

  const comparison = compareRequiredWorkflow(inspection, required, counted);

  return comparison === "different" ? [citedReason("workflowDiffers", required, newest)] : [];
}

/** Detect a declared workflow whose file is not proven to be the same at every commit. */
function isUnverified(
  inspection: ChangeInspection,
  required: RequiredCheckRun,
  counted: readonly Check[],
) {
  const comparison = compareRequiredWorkflow(inspection, required, counted);

  return comparison !== undefined && comparison !== "equal";
}

/** Detect a check whose run is not known to have tested the listed commit. */
function isUncertain(check: Check) {
  // Only a check without a run may leave the statement out.
  const isTested = check.testedListedCommit ?? hasNoRun(check);

  return !isTested;
}

/** List the known limits of the counted checks. */
function listCaveats(
  inspection: ChangeInspection,
  required: RequiredCheckRun,
  counted: readonly Check[],
): readonly GateCaveat[] {
  const caveats: GateCaveat[] = [];

  if (counted.some(isUncertain)) {
    caveats.push("testedCommitUnknown");
  }

  if (isUnverified(inspection, required, counted)) {
    caveats.push("workflowUnverified");
  }

  return caveats;
}

/** Judge the matching checks and their runs once the foreign runs beside a sound one are gone. */
function judgeEvidence(
  inspection: ChangeInspection,
  sha: string,
  required: RequiredCheckRun,
  found: Evidence,
): Judgement {
  const problems = findOriginProblems(inspection, found);

  const { matching, runs } = dropForeignRuns(found, problems);

  const concerned = concernedRuns(required, listingCommits(inspection, sha), matching, runs);

  const counted = countedChecks(matching, runs);

  return {
    reasons: [
      ...reportRuns(required, concerned, matching),
      ...reportOrigins(required, counted, runs, problems),
      ...reportChecks(inspection, required, counted),
      ...reportWorkflowEdits(inspection, required),
      ...reportWorkflowDifference(inspection, required, counted),
    ],
    caveats: listCaveats(inspection, required, counted),
  };
}

/**
 * Judge one required check run for the commit. A matching check always leads to a counted check or
 * to a finding, unless its run is foreign and a sound run supplies the check, so a pass never lacks
 * evidence. A check of a run needs a listed run whose newest attempt is not older than the check,
 * or the coverage is incomplete. That attempt either contains a counted check or is reported. The
 * coverage is also incomplete if a check of the required name, app and commit expects a run that is
 * not listed, whatever its conclusion is and whether or not a workflow is declared. Without runs
 * the newest check counts.
 */
function judgeCheckRun(
  inspection: ChangeInspection,
  sha: string,
  required: RequiredCheckRun,
): Judgement {
  if (!isCheckCovered(inspection, required)) {
    return incompleteJudgement(required);
  }

  if (hasUnlistedRun(inspection, sha, required)) {
    return incompleteJudgement(required);
  }

  const matching = matchingChecks(inspection, sha, required);

  const runs = newestRuns(inspection);

  if (hasUnknownAttempt(matching, runs)) {
    return incompleteJudgement(required);
  }

  if (matching.length === 0) {
    return {
      reasons: [
        explainMissingCheck(inspection, sha, required),
        ...reportWorkflowEdits(inspection, required),
      ],
      caveats: [],
    };
  }

  return judgeEvidence(inspection, sha, required, {
    matching,
    runs,
  });
}

/** Select the statuses that the requirement describes, whatever their state is. */
function matchingStatuses({ statuses }: ChangeInspection, sha: string, required: RequiredStatus) {
  /** Compare every declared property exactly. */
  function isMatching(status: CommitStatus) {
    return (
      status.context === required.context &&
      status.creatorId === required.creatorId &&
      status.sha === sha
    );
  }

  return statuses.items.filter(isMatching);
}

/** Explain why no status matches, starting with the closest kind of result. */
function explainMissingStatus(
  { statuses }: ChangeInspection,
  sha: string,
  required: RequiredStatus,
): GateReason {
  /** Detect a status that another account created for the commit. */
  function hasOtherCreator({ context, sha: tested }: CommitStatus) {
    return context === required.context && tested === sha;
  }

  /** Detect a status that the account created for another commit. */
  function hasOtherCommit({ context, creatorId }: CommitStatus) {
    return context === required.context && creatorId === required.creatorId;
  }

  return explainMiss(required, [
    {
      code: "wrongProducer",
      results: newestStatuses(statuses.items.filter(hasOtherCreator)),
    },
    {
      code: "wrongRevision",
      results: newestStatuses(statuses.items.filter(hasOtherCommit)),
    },
  ]);
}

/** Classify each state of a commit status. A success needs no explanation. */
const stateProblems = {
  success: undefined,
  pending: "pending",
  failure: "failed",
  error: "notSucceeded",
} as const;

/** Report every counted status that is not a success. */
function reportStatuses(
  required: RequiredStatus,
  counted: readonly CommitStatus[],
): readonly GateReason[] {
  const reasons: GateReason[] = [];

  for (const status of counted) {
    const code = stateProblems[status.state];

    if (code) {
      reasons.push(citedReason(code, required, status));
    }
  }

  return reasons;
}

/** Detect a status whose account several producers are known to share. */
function hasSharedCreator({ sharedCreator }: CommitStatus) {
  return sharedCreator === true;
}

/** List the known limits of the counted statuses. */
function listStatusCaveats(
  { exclusiveCreator }: RequiredStatus,
  counted: readonly CommitStatus[],
): readonly GateCaveat[] {
  // What the host shows outranks the promise of the policy.
  const isProven = exclusiveCreator === true && !counted.some(hasSharedCreator);

  return isProven ? [] : ["producerUnproven"];
}

/** Judge one required commit status for the commit. */
function judgeStatus(
  inspection: ChangeInspection,
  sha: string,
  required: RequiredStatus,
): Judgement {
  if (!isComplete(inspection.statuses)) {
    return incompleteJudgement(required);
  }

  const counted = newestStatuses(matchingStatuses(inspection, sha, required));

  if (counted.length === 0) {
    return {
      reasons: [explainMissingStatus(inspection, sha, required)],
      caveats: [],
    };
  }

  return {
    reasons: reportStatuses(required, counted),
    caveats: listStatusCaveats(required, counted),
  };
}

/** Report every finding against a required job together with the requirement. */
function reportFindings(
  required: RequiredJob,
  findings: readonly JobFinding[],
): readonly GateReason[] {
  /** Add the required check to one finding. */
  function toReason(finding: JobFinding): GateReason {
    return {
      ...finding,
      check: required,
    };
  }

  return findings.map(toReason);
}

/** Judge one required job of a pipeline for the commit. */
function judgePipelineJob(
  inspection: ChangeInspection,
  sha: string,
  required: RequiredJob,
): Judgement {
  const { findings, caveats } = judgeJob(inspection, sha, required);

  return {
    reasons: reportFindings(required, findings),
    caveats,
  };
}

/** Judge every required check in the order of the policy. */
function judgeRequirements(
  inspection: ChangeInspection,
  sha: string,
  { checks }: GatePolicy,
): readonly Judgement[] {
  /** Judge one requirement by its kind. */
  function judge(required: RequiredCheck) {
    if (required.kind === "job") {
      return judgePipelineJob(inspection, sha, required);
    }

    return required.kind === "check"
      ? judgeCheckRun(inspection, sha, required)
      : judgeStatus(inspection, sha, required);
  }

  return checks.map(judge);
}

/** Detect a change without a known target branch. A revision has no files and never names one. */
function lacksTargetBranch({ files, candidate }: ChangeInspection) {
  return files !== undefined && candidate.targetBranch === null;
}

/**
 * Select the judged commit, or return null when the inspection does not name it or does not know
 * the target branch of the change.
 */
function selectCommit(inspection: ChangeInspection, { candidate: selected }: GatePolicy) {
  // The branch moved during the collection, so the evidence belongs to no single target.
  if (lacksTargetBranch(inspection)) {
    return null;
  }

  const { candidate } = inspection;

  if (selected.kind === "head") {
    return candidate.head;
  }

  if (selected.kind === "merge") {
    return candidate.mergeSha;
  }

  // The evidence of an inspection belongs to its head, so another group has none here.
  return selected.sha === candidate.head ? selected.sha : null;
}

/** Report an unknown commit without judging any check. */
function unresolvedCandidate(): GateResult {
  return {
    status: "inconclusive",
    sha: null,
    reasons: [
      {
        code: "candidateUnresolved",
      },
    ],
    caveats: [],
  };
}

/** Read the findings of one judgement. */
function reasonsOf({ reasons }: Judgement) {
  return reasons;
}

/** Join the findings in the order of the policy. A policy without checks lacks all evidence. */
function joinReasons(judgements: readonly Judgement[]): readonly GateReason[] {
  // The schema refuses an empty policy, but a caller can skip the decoding.
  if (judgements.length === 0) {
    return [
      {
        code: "missing",
      },
    ];
  }

  return judgements.flatMap(reasonsOf);
}

/** Detect a finding that is a failure and not merely a lack of evidence. */
function isFailure({ code }: GateReason) {
  return code === "failed";
}

/** Combine the findings. A failure outranks every other finding. */
function combineReasons(reasons: readonly GateReason[]): CheckStatus {
  if (reasons.some(isFailure)) {
    return "failed";
  }

  return reasons.length > 0 ? "inconclusive" : "passed";
}

/** Fix the order in which a result lists the known limits. */
const caveatOrder: readonly GateCaveat[] = [
  "testedCommitUnknown",
  "workflowUnverified",
  "producerUnproven",
];

/** Read the known limits of one judgement. */
function caveatsOf({ caveats }: Judgement) {
  return caveats;
}

/** Join the known limits of all judgements. */
function joinCaveats(judgements: readonly Judgement[]): ReadonlySet<GateCaveat> {
  return new Set(judgements.flatMap(caveatsOf));
}

/** List each limit of the counted evidence once and in the fixed order. */
function collectCaveats(judgements: readonly Judgement[]): readonly GateCaveat[] {
  const found = joinCaveats(judgements);

  /** Detect a limit that at least one judgement has. */
  function isFound(caveat: GateCaveat) {
    return found.has(caveat);
  }

  return caveatOrder.filter(isFound);
}

/**
 * Judge whether the inspected evidence satisfies the policy, without any request of its own. It
 * reads the candidate, the files, the checks, the commit statuses, the runs, the jobs, the
 * pipelines, the workflow files and the origin of the change, but never the text of a job log, a
 * review or a comment. It passes only if every required check succeeded for the exact revision and
 * from the declared producer. Missing, incomplete or contradictory evidence returns `inconclusive`
 * with its reason, never a pass, and so does a policy without checks. A change whose target branch
 * is unknown returns `candidateUnresolved` before any requirement is judged.
 *
 * A required check run needs complete checks, runs and jobs. With a declared workflow it also needs
 * complete files, unless the inspection has none. A check that a workflow run produced counts only
 * if the requirement declares that workflow, and one whose expected run is not listed leaves the
 * coverage incomplete. Every listed run of the workflow must contain the check in its newest
 * attempt, as often as in any earlier one.
 *
 * A counted check of a declared workflow carries `workflowUnverified` unless the workflow file is
 * proven to be the same at the head, the target tip and the prepared merge. Different versions are
 * the finding `workflowDiffers`.
 *
 * For a change, a run that may have tested another commit counts only if it provably belongs to this
 * change and to its present target. Its origin is a finding otherwise. A run of another change or an
 * earlier target is ignored with its checks if a run without such a finding supplies the check. A
 * run of unknown origin is never ignored. Such a check always carries `testedCommitUnknown`.
 *
 * A required job needs complete pipelines and, unless the inspection has none, complete files. Its
 * first pipeline is the newest one of the judged commit, the declared project and source. Only this
 * one counts, and in it only the newest attempt of the job. The requirement can lead through trigger
 * jobs to a started pipeline, which then must contain the job. A change of the file that defines the
 * first pipeline is a finding, but the file of a started pipeline is not watched. The change is seen
 * only against the common ancestor, never against the present target branch. A branch that began
 * before the target changed the file can therefore run an older definition without a finding. A
 * counted job always carries `workflowUnverified`, and also `testedCommitUnknown` once a trigger job
 * led to another project.
 *
 * A counted status carries `producerUnproven` unless the policy promises an exclusive account and
 * the host does not show that producers share it. No caveat changes the status.
 */
export function judgeChange(inspection: ChangeInspection, policy: GatePolicy): GateResult {
  const sha = selectCommit(inspection, policy);

  if (sha === null) {
    return unresolvedCandidate();
  }

  const judgements = judgeRequirements(inspection, sha, policy);

  const reasons = joinReasons(judgements);

  return {
    status: combineReasons(reasons),
    sha,
    reasons,
    caveats: collectCaveats(judgements),
  };
}
