import type {
  Candidate,
  ChangeInspection,
  ChangeOrigin,
  Run,
} from "../runtime/change-inspection.ts";

/** Explain why a run is not proven to belong to the change and to its present target. */
export type OriginProblem =
  /** The inspection lacks the origin of the change or a field of the run that shows its own. */
  | "runOriginUnknown"
  /** The run is older than the change, has another source, or another change has the same head. */
  | "otherChange"
  /** The run was created before the last change of the target or at the same time. */
  | "targetChanged";

/** Name the fields of a run that show where it comes from. */
type OriginField =
  /** Time at which the host created the run. */
  | "createdAt"
  /** Branch that the run was started for. */
  | "headBranch"
  /** Repository that holds this branch. */
  | "headRepositoryId";

/** Receive a run that has every one of these fields. */
type IdentifiedRun = Run & Required<Pick<Run, OriginField>>;

/** Detect a run with every field that shows where it comes from. */
function isIdentified(run: Run): run is IdentifiedRun {
  const { createdAt, headBranch, headRepositoryId } = run;

  return createdAt !== undefined && headBranch !== undefined && headRepositoryId !== undefined;
}

/** Detect a run from before the change or of another source, or a head that changes share. */
function canBelongElsewhere(
  { createdAt, headBranch, headRepositoryId }: IdentifiedRun,
  { sourceRepositoryId }: Candidate,
  origin: ChangeOrigin,
) {
  const isOlder = createdAt < origin.openedAt;

  const hasOtherSource =
    headBranch !== origin.headBranch || headRepositoryId !== sourceRepositoryId;

  return isOlder || hasOtherSource || origin.otherChanges.length > 0;
}

/** Detect a run that can have used an earlier target. A rerun keeps the creation of its run. */
function precedesTarget({ createdAt }: IdentifiedRun, { retargetedAt }: ChangeOrigin) {
  // The order of equal times is unknown, so such a run proves nothing.
  return retargetedAt !== null && createdAt <= retargetedAt;
}

/**
 * Judge whether a run belongs to the inspected change and to its present target. Return the first
 * problem, or nothing for a proven run. A revision belongs to no change, so its runs have no
 * problem. Ask only for a run that is not known to have tested the listed commit.
 */
export function judgeRunOrigin(
  { files, candidate, origin }: ChangeInspection,
  run: Run,
): OriginProblem | undefined {
  // Only a change has a list of files.
  if (files === undefined) {
    return undefined;
  }

  if (origin === undefined) {
    return "runOriginUnknown";
  }

  if (!isIdentified(run)) {
    return "runOriginUnknown";
  }

  if (canBelongElsewhere(run, candidate, origin)) {
    return "otherChange";
  }

  return precedesTarget(run, origin) ? "targetChanged" : undefined;
}
