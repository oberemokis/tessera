import { isDeepStrictEqual } from "node:util";
import { evaluate } from "../evaluation/evidence.ts";
import {
  fingerprint,
  type EngineeringPlan,
  type EngineeringSnapshot,
  type StageArtifact,
} from "./artifacts.ts";

type Payload<T extends StageArtifact["_tag"]> = Extract<StageArtifact, { _tag: T }>;
type Verified = EngineeringSnapshot["verified"];

/** Optional preparation can move, but cannot remove or redefine the agreed criteria. */
export function validatePlan(plan: EngineeringPlan) {
  if (!plan.preparation.includes("requirements")) throw Error("Missing requirements");

  const ids = new Set(plan.checks.map((check) => check.id));
  if (ids.size !== plan.checks.length) throw Error("Duplicate criterion");
}

/** Cover each check with a task whose dependencies are already scheduled. */
function covers(plan: EngineeringPlan, planning: Payload<"planning">) {
  const criteria = new Set(plan.checks.map((check) => check.id));
  const scheduled = new Set<string>();
  const covered = new Set<string>();

  for (const task of planning.tasks) {
    if (scheduled.has(task.id) || !task.dependsOn.every((id) => scheduled.has(id))) return false;

    for (const id of task.verify) {
      if (!criteria.has(id)) return false;

      covered.add(id);
    }

    scheduled.add(task.id);
  }

  return covered.size === criteria.size;
}

/** Require exact requirements and an executable plan, not just well-shaped proposals. */
export function matchesPlan(plan: EngineeringPlan, artifact: StageArtifact) {
  if (artifact._tag === "planning") return covers(plan, artifact);
  if (artifact._tag !== "requirements") return true;

  const expected = plan.checks.map(({ id, description }) => ({ id, description }));

  return isDeepStrictEqual(expected, artifact.criteria);
}

function available(report: Verified[number] | null, verified: Verified) {
  return verified.some((ref) => isDeepStrictEqual(ref, report));
}

/** The reviewer's decision cannot override an unresolved blocking finding. */
export function approved(review: Payload<"review">, verified: Verified) {
  return (
    review.decision === "approve" &&
    !review.findings.some((finding) => finding.blocking) &&
    available({ ownerId: review.ownerId, digest: fingerprint(review) }, verified)
  );
}

/** Check the pinned command before allowing any sample to contribute to the verdict. */
export function assessTests(
  { plan, verified }: EngineeringSnapshot,
  { candidate }: Payload<"development">,
  attempt: Payload<"testing">,
  prior: Payload<"testing">["records"],
) {
  for (const entry of attempt.records) {
    const check = plan.checks.find((item) => item.id === entry.criterion);
    if (!check || !isDeepStrictEqual(entry.command, check.command)) return;
    if (entry.tool !== check.tool || !check.trials.includes(entry.trial)) return;
    if (!isDeepStrictEqual(candidate, entry.candidate) || entry.source !== "fresh") return;
    if (!available(entry.report, verified)) return;
  }

  const criteria = plan.checks.map(({ id, tool, trials, metric }) => ({
    id,
    tool,
    trials,
    metric,
  }));

  // Check IDs across attempts, but only this candidate's samples can satisfy a trial.
  const records = [...prior, ...attempt.records];

  return evaluate({ candidate, criteria, records, verified }).verdicts;
}
