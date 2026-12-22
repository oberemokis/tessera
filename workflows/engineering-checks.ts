import { isDeepStrictEqual } from "node:util";
import { evaluate } from "../evaluation/evidence.ts";
import {
  fingerprint,
  includesReference,
  type EngineeringPlan,
  type EngineeringSnapshot,
  type StageArtifact,
} from "./artifacts.ts";

/** Receive the artifact matching the selected engineering stage. */
type Payload<T extends StageArtifact["_tag"]> = Extract<
  StageArtifact,
  {
    /** Supply the stage tag that selects the artifact type. */
    _tag: T;
  }
>;

/** Receive the snapshot's verified references pairing owner identifiers with digests. */
type Verified = EngineeringSnapshot["verified"];

/** Link planned checks to tasks by criterion ID, independently of their descriptions. */
function criterionId(check: EngineeringPlan["checks"][number]) {
  return check.id;
}

/**
 * Index planned criteria without conflating descriptions and identities.
 * @param plan - The checks defined by the engineering plan.
 * @returns The distinct check IDs used for duplicate detection and coverage.
 */
function plannedCriteria(plan: EngineeringPlan) {
  return new Set(plan.checks.map(criterionId));
}

/** Reject plans with no requirements stage or with repeated criterion IDs. */
export function validatePlan(plan: EngineeringPlan) {
  if (!plan.preparation.includes("requirements")) {
    throw Error("Missing requirements");
  }

  const ids = plannedCriteria(plan);
  if (ids.size !== plan.checks.length) {
    throw Error("Duplicate criterion");
  }
}

/** Cover each check with a task whose dependencies are already scheduled. */
function covers(plan: EngineeringPlan, planning: Payload<"planning">) {
  const criteria = plannedCriteria(plan);

  const scheduled = new Set<string>();

  const covered = new Set<string>();

  for (const task of planning.tasks) {
    /** Return whether an earlier task has the dependency's identifier. */
    function isDependencyScheduled(id: string) {
      return scheduled.has(id);
    }

    /** The task reuses a scheduled identifier or depends on an unscheduled task. */
    function repeatsTaskOrMissesDependency() {
      return scheduled.has(task.id) || !task.dependsOn.every(isDependencyScheduled);
    }

    if (repeatsTaskOrMissesDependency()) {
      return false;
    }

    for (const id of task.verify) {
      if (!criteria.has(id)) {
        return false;
      }

      covered.add(id);
    }

    scheduled.add(task.id);
  }

  return covered.size === criteria.size;
}

/** Match requirement descriptions in plan order and check task coverage and dependency order. */
export function matchesPlan(plan: EngineeringPlan, artifact: StageArtifact) {
  if (artifact._tag === "planning") {
    return covers(plan, artifact);
  }

  if (artifact._tag !== "requirements") {
    return true;
  }

  /** Return only the planned check's criterion identifier and description. */
  function expectedRequirementCriterion({
    id,
    description,
  }: NonNullable<typeof plan.checks>[number]) {
    return {
      id,
      description,
    };
  }

  /** Collect criterion identifiers and descriptions in the order of the plan's checks. */
  function collectExpectedCriteria() {
    return plan.checks.map(expectedRequirementCriterion);
  }

  const expected = collectExpectedCriteria();

  return isDeepStrictEqual(expected, artifact.criteria);
}

/** Return whether the report exactly matches a verified reference. */
function available(
  report:
    /** Supply the report's digest and its owner's identifier. */
    | Verified[number]
    /** Supply null to indicate that no report reference exists. */
    | null,
  verified: Verified,
) {
  if (report === null) {
    return false;
  }

  return includesReference(verified, report);
}

/** The reviewer's decision cannot override an unresolved blocking finding. */
export function approved(review: Payload<"review">, verified: Verified) {
  /** Return whether the finding blocks the candidate's approval. */
  function blocksApproval(finding: NonNullable<typeof review.findings>[number]) {
    return finding.blocking;
  }

  return (
    review.decision === "approve" &&
    !review.findings.some(blocksApproval) &&
    available(
      {
        ownerId: review.ownerId,
        digest: fingerprint(review),
      },
      verified,
    )
  );
}

/** One observation submitted with the latest testing handoff. */
type TestRecord = Payload<"testing">["records"][number];

/** Require the exact command, tool and trial approved for the recorded criterion. */
function matchesPlannedTrial(plan: EngineeringPlan, entry: TestRecord) {
  /** Match the identifier only; command and trial checks follow the lookup. */
  function matchesCriterion(check: EngineeringPlan["checks"][number]) {
    return check.id === entry.criterion;
  }

  /** Select the first plan entry for this observation, if present. */
  function findCheck() {
    return plan.checks.find(matchesCriterion);
  }

  const check = findCheck();

  if (!check) {
    return false;
  }

  if (!isDeepStrictEqual(entry.command, check.command)) {
    return false;
  }

  return entry.tool === check.tool && check.trials.includes(entry.trial);
}

/** Only a fresh observation of this exact development candidate may support the handoff. */
function isCurrentObservation(candidate: Payload<"development">["candidate"], entry: TestRecord) {
  return isDeepStrictEqual(candidate, entry.candidate) && entry.source === "fresh";
}

/** Pass the evaluator only the trial requirements and measurement policy. */
function evaluationCriterion({ id, tool, trials, metric }: EngineeringPlan["checks"][number]) {
  return {
    id,
    tool,
    trials,
    metric,
  };
}

/** Keep verdicts in the order of the planned checks. */
function evaluationCriteria(plan: EngineeringPlan) {
  return plan.checks.map(evaluationCriterion);
}

/**
 * Return no assessment for unknown checks, unplanned commands, tools or trials,
 * stale candidates, reused samples or missing reports. Otherwise evaluate the
 * candidate against the plan, retaining prior records for conflict detection.
 */
export function assessTests(
  { plan, verified }: EngineeringSnapshot,
  { candidate }: Payload<"development">,
  attempt: Payload<"testing">,
  prior: Payload<"testing">["records"],
) {
  for (const entry of attempt.records) {
    if (!matchesPlannedTrial(plan, entry)) {
      return;
    }

    if (!isCurrentObservation(candidate, entry)) {
      return;
    }

    if (!available(entry.report, verified)) {
      return;
    }
  }

  const criteria = evaluationCriteria(plan);

  // Check IDs across attempts, but only this candidate's samples can satisfy a trial.
  const records = [...prior, ...attempt.records];

  return evaluate({
    candidate,
    criteria,
    records,
    verified,
  }).verdicts;
}
