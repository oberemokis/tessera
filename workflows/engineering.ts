import { isDeepStrictEqual } from "node:util";
import { Schema as S } from "effect";
import type { Output } from "../core/harness.ts";
import { StageId } from "../core/vocabulary.ts";
import type { Verdict } from "../evaluation/evidence.ts";
import {
  EngineeringSnapshot,
  fingerprint,
  type EngineeringPlan,
  type StageArtifact,
} from "./artifacts.ts";
import { approved, assessTests, matchesPlan, validatePlan } from "./engineering-checks.ts";

type Development = Extract<StageArtifact, { _tag: "development" }>;
type Testing = Extract<StageArtifact, { _tag: "testing" }>;
type FailedAttempt = { criteria: readonly string[]; records: Testing["records"] };
type Role = Extract<StageArtifact, { _tag: "review" }>["role"];
type Step = Exclude<StageArtifact["_tag"], "review"> | Role;
type Handoff = EngineeringSnapshot["history"][number];

type Route = {
  steps: readonly Step[];
  attempts: readonly Development[];
  failures: readonly FailedAttempt[];
  verdicts: readonly Verdict[];
};

type Reason = "Plan" | "Candidate" | "Documentation" | "Evidence" | "Review" | "Repeated" | "Limit";

function blocked(reason: Reason) {
  return { status: "blocked", reason } as const;
}

type Progress = Route | ReturnType<typeof blocked>;

const decode = S.decodeUnknownSync(EngineeringSnapshot, { onExcessProperty: "error" });
const stageId = S.decodeUnknownSync(StageId);

function binding(plan: EngineeringPlan, route: Route, input: Output | null) {
  const step = route.steps[0] ?? "acceptance";
  const candidate = route.attempts.at(-1)?.candidate ?? null;
  const revision = candidate?.revision ?? plan.base;

  // Each producer commits to the plan and the preceding checked operation, transitively.
  const producer = stageId(`STAGE-${fingerprint([plan, step, input])}`);

  return { producer, revision, input, candidate };
}

function request(step: Step, route: Route) {
  if (step === "code" || step === "security") return { stage: "review", role: step } as const;

  const failed = step === "development" ? route.failures.at(-1)?.criteria : undefined;

  return { stage: step, failed: failed ?? [] } as const;
}

function checkHandoff(
  plan: EngineeringPlan,
  route: Route,
  input: Output | null,
  { output, artifact }: Handoff,
) {
  const step = artifact._tag === "review" ? artifact.role : artifact._tag;
  if (route.steps[0] !== step) throw Error("Unexpected engineering stage");

  const expected = binding(plan, route, input);
  if (output.producer !== expected.producer || output.revision !== expected.revision)
    throw Error("Stale stage output");

  if (output.reference !== fingerprint(artifact)) throw Error("Changed stage artifact");
}

function develop(plan: EngineeringPlan, route: Route, artifact: Development): Progress {
  if (artifact.candidate.project !== plan.projectId) return blocked("Candidate");
  if (route.attempts.some((prior) => isDeepStrictEqual(prior.candidate, artifact.candidate)))
    return blocked("Repeated");

  const changes = new Set(artifact.changes.map((item) => item.id));
  if (changes.size !== artifact.changes.length) return blocked("Candidate");

  return {
    ...route,
    attempts: [...route.attempts, artifact],
    steps: plan.documentation ? ["documentation", "testing"] : ["testing"],
  };
}

function reviews(plan: EngineeringPlan, attempts: Route["attempts"]): Step[] {
  // A correction must not downgrade the review required by a previous snapshot.
  const sensitive = attempts.some((attempt) =>
    attempt.changes.some((item) => item.securitySensitive),
  );

  return plan.securityReview || sensitive ? ["code", "security"] : ["code"];
}

function correct(plan: EngineeringPlan, route: Route, failed: FailedAttempt): Progress {
  if (route.failures.some((prior) => isDeepStrictEqual(prior.criteria, failed.criteria)))
    return blocked("Repeated");
  if (route.failures.length >= plan.maxRework) return blocked("Limit");

  return { ...route, failures: [...route.failures, failed], steps: ["development"] };
}

function testCandidate(snapshot: EngineeringSnapshot, route: Route, artifact: Testing): Progress {
  const change = route.attempts.at(-1);
  if (!change) return blocked("Candidate");

  const prior = route.failures.flatMap((attempt) => attempt.records);
  const verdicts = assessTests(snapshot, change, artifact, prior);
  if (!verdicts || verdicts.some((v) => v.status === "inconclusive" || v.status === "skipped"))
    return blocked("Evidence");

  const failed = verdicts.filter((v) => v.status === "failed").map((v) => v.criterion);
  if (failed.length) {
    return correct(snapshot.plan, route, { criteria: failed, records: artifact.records });
  }

  return { ...route, verdicts, steps: reviews(snapshot.plan, route.attempts) };
}

function advance(snapshot: EngineeringSnapshot, route: Route, artifact: StageArtifact): Progress {
  const { plan, verified } = snapshot;
  const change = route.attempts.at(-1);

  switch (artifact._tag) {
    case "development":
      return develop(plan, route, artifact);
    case "testing":
      return testCandidate(snapshot, route, artifact);
    case "documentation": {
      if (!isDeepStrictEqual(artifact.candidate, change?.candidate)) return blocked("Candidate");

      const included = new Set(change?.changes.map((item) => item.id));
      if (!artifact.updates.every((id) => included.has(id))) return blocked("Documentation");

      break;
    }
    case "review":
      if (!isDeepStrictEqual(artifact.candidate, change?.candidate)) return blocked("Candidate");
      if (!approved(artifact, verified)) return blocked("Review");

      break;
    default:
      if (!matchesPlan(plan, artifact)) return blocked("Plan");
  }

  return { ...route, steps: route.steps.slice(1) };
}

function decision(snapshot: EngineeringSnapshot, route: Route, input: Output | null) {
  const { plan, current, history } = snapshot;
  const target = binding(plan, route, input);

  if (!isDeepStrictEqual(current, target.candidate)) return blocked("Candidate");

  const [step] = route.steps;
  if (step) return { status: "ready", ...target, ...request(step, route) } as const;

  if (!current || route.verdicts.length !== plan.checks.length) return blocked("Evidence");

  const artifact = {
    _tag: "acceptance",
    schemaVersion: 1,
    producer: target.producer,
    revision: current.revision,
    candidate: current,
    criteria: route.verdicts,
    inputs: history.map(({ output }) => output),
  } as const;

  return { status: "accepted", artifact, reference: fingerprint(artifact) } as const;
}

/**
 * Replay authorized stage receipts against fresh reads, without dispatching work.
 * Malformed, stale or out-of-order receipts throw. Only acceptance identifies a verified candidate.
 */
export function engineeringRoute(input: unknown) {
  const snapshot = decode(input);
  const { plan, history } = snapshot;

  validatePlan(plan);

  let route: Route = {
    steps: [...plan.preparation, "development"],
    attempts: [],
    failures: [],
    verdicts: [],
  };
  let previous: Output | null = null;
  const operations = new Set<string>();

  for (const handoff of history) {
    const { output, artifact } = handoff;
    if (operations.has(output.operationId)) throw Error("Repeated operation");

    checkHandoff(plan, route, previous, handoff);

    const next = advance(snapshot, route, artifact);
    if ("status" in next) return next;

    operations.add(output.operationId);
    previous = output;
    route = next;
  }

  return decision(snapshot, route, previous);
}
