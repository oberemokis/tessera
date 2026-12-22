import { isDeepStrictEqual } from "node:util";
import { Schema as S } from "effect";
import type { Output } from "../core/harness.ts";
import type { Verdict } from "../evaluation/evidence.ts";
import {
  EngineeringSnapshot,
  fingerprint,
  operationHistory,
  stageProducer,
  staleOutput,
  type EngineeringPlan,
  type StageArtifact,
} from "./artifacts.ts";
import { approved, assessTests, matchesPlan, validatePlan } from "./engineering-checks.ts";

/** A development artifact supplies a candidate and its changes. */
type Development = Extract<
  StageArtifact,
  {
    /** The development tag identifies a candidate submission with its changes. */
    _tag: "development";
  }
>;

/** A testing artifact supplies test records for assessing a candidate. */
type Testing = Extract<
  StageArtifact,
  {
    /** The testing tag identifies an artifact containing test records. */
    _tag: "testing";
  }
>;

/** A failed attempt pairs failed criteria with their test records. */
type FailedAttempt = {
  /** The list preserves failed criteria in verdict order. */
  criteria: readonly string[];
  /** Each failed attempt retains the testing artifact's complete record list. */
  records: Testing["records"];
};

/** A review role specifies code review or security review. */
type Role = Extract<
  StageArtifact,
  {
    /** The review tag identifies artifacts that specify a review role. */
    _tag: "review";
  }
>["role"];

/** A step names a non-review stage or a specific review role. */
type Step =
  /** Non-review steps use stage names such as development, documentation, or testing. */
  | Exclude<StageArtifact["_tag"], "review">
  /** Review steps distinguish code review from security review. */
  | Role;

/** Each handoff pairs a stage output with its artifact. */
type Handoff = EngineeringSnapshot["history"][number];

/** The route tracks pending steps, development attempts, test failures, and verdicts. */
type Route = {
  /** The ordered list places the next pending step first. */
  steps: readonly Step[];

  /** The route retains development attempts in submission order. */
  attempts: readonly Development[];

  /** The route records failed criteria and test records for each rework cycle. */
  failures: readonly FailedAttempt[];

  /** The route retains test verdicts for inclusion in the acceptance artifact. */
  verdicts: readonly Verdict[];
};

/** The blocking reason identifies why the engineering workflow cannot advance. */
type Reason =
  /** A preparation artifact does not match the engineering plan. */
  | "Plan"
  /** The workflow lacks a matching candidate or encounters duplicate change identifiers. */
  | "Candidate"
  /** Documentation references a change outside the latest development attempt. */
  | "Documentation"
  /** The workflow lacks sufficient test or acceptance evidence. */
  | "Evidence"
  /** The review does not satisfy the approval requirements. */
  | "Review"
  /** A candidate or ordered list of failed criteria repeats an earlier one. */
  | "Repeated"
  /** The workflow has exhausted the plan's allowed rework attempts. */
  | "Limit";

/** Return a blocked status with the supplied reason. */
function blocked(reason: Reason) {
  return {
    status: "blocked",
    reason,
  } as const;
}

/** A stage returns an updated route or a reason for blocking. */
type Progress =
  /** An updated route supplies the state for continued replay. */
  | Route
  /** A blocked outcome identifies why stage replay cannot continue. */
  | ReturnType<typeof blocked>;

/** Reject malformed engineering snapshots before selecting the next stage. */
const decode = S.decodeUnknownSync(EngineeringSnapshot, {
  onExcessProperty: "error",
});

/** Derive the producer from plan, step, and input; prefer candidate revision over base. */
function binding(
  plan: EngineeringPlan,
  route: Route,
  input:
    /** The preceding stage output links this producer to earlier work. */
    | Output
    /** A null input indicates that no preceding stage output exists. */
    | null,
) {
  const step = route.steps[0] ?? "acceptance";

  const candidate = route.attempts.at(-1)?.candidate ?? null;

  const revision = candidate?.revision ?? plan.base;

  // Each producer commits to the plan and the preceding checked operation, transitively.
  const producer = stageProducer([plan, step, input]);

  return {
    producer,
    revision,
    input,
    candidate,
  };
}

/** Keep the review role distinct from the shared review stage. */
function reviewRequest(role: Role): {
  /** Request a review handoff. */
  readonly stage: "review";
  /** Select the independent reviewer. */
  readonly role: Role;
  /** Reviewers do not receive a development retry list. */
  readonly failed?: never;
} {
  return {
    stage: "review",
    role,
  } as const;
}

/** Carry prior failed criteria only when the selected stage needs them. */
function stageRequest(
  stage: Exclude<Step, Role>,
  failed: readonly string[],
): {
  /** Select the next non-review stage. */
  readonly stage: Exclude<Step, Role>;
  /** Carry the criteria to repair on a retry. */
  readonly failed: readonly string[];
  /** Only review requests select a review role. */
  readonly role?: never;
} {
  return {
    stage,
    failed,
  } as const;
}

/** A stage can be dispatched before any acceptance evidence exists. */
type ReadyStage = Readonly<ReturnType<typeof binding>> &
  ReturnType<typeof request> & {
    /** The next stage is ready for its assigned worker. */
    readonly status: "ready";
    /** Only accepted candidates carry an acceptance artifact. */
    readonly artifact?: never;
    /** Only a completed artifact has a reference. */
    readonly reference?: never;
  };

/** Link the next step to its plan, candidate and previous handoff. */
function readyForStage(
  target: ReturnType<typeof binding>,
  next: ReturnType<typeof request>,
): ReadyStage {
  return {
    status: "ready",
    ...target,
    ...next,
  } as const;
}

/** Fingerprint the same artifact that is returned to the caller. */
function acceptedCandidate(
  producer: ReturnType<typeof binding>["producer"],
  candidate: NonNullable<EngineeringSnapshot["current"]>,
  criteria: Route["verdicts"],
  inputs: Handoff["output"][],
) {
  const artifact = {
    _tag: "acceptance",
    schemaVersion: 1,
    producer,
    revision: candidate.revision,
    candidate,
    criteria,
    inputs,
  } as const;

  return {
    status: "accepted",
    artifact,
    reference: fingerprint(artifact),
  } as const;
}

/** Request a stage or review, sending the latest failed criteria only to development. */
function request(step: Step, route: Route) {
  /** The step specifies either code review or security review. */
  function isReviewStep(step: Step): step is Role {
    return step === "code" || step === "security";
  }

  if (isReviewStep(step)) {
    return reviewRequest(step);
  }

  const failed = step === "development" ? route.failures.at(-1)?.criteria : undefined;

  return stageRequest(step, failed ?? []);
}

/** Throw if the stage, producer, revision, or artifact fingerprint differs from expectations. */
function checkHandoff(
  plan: EngineeringPlan,
  route: Route,
  input:
    /** The previous output helps determine the expected stage producer. */
    | Output
    /** A null input identifies the first handoff in the route. */
    | null,
  { output, artifact }: Handoff,
) {
  const step = artifact._tag === "review" ? artifact.role : artifact._tag;
  if (route.steps[0] !== step) {
    throw Error("Unexpected engineering stage");
  }

  const expected = binding(plan, route, input);

  if (staleOutput(output, expected)) {
    throw Error("Stale stage output");
  }

  if (output.reference !== fingerprint(artifact)) {
    throw Error("Changed stage artifact");
  }
}

/** Identify a development change by the reference that documentation can cite. */
function changeId(item: Development["changes"][number]) {
  return item.id;
}

/**
 * Index the change IDs supplied by one development attempt.
 * @param candidate - The development handoff under review.
 * @returns The distinct IDs used for duplicate detection and documentation coverage.
 */
function candidateChanges(candidate: Development) {
  return new Set(candidate.changes.map(changeId));
}

/** Record development or block project mismatches, repeated candidates, and duplicate change identifiers. */
function develop(plan: EngineeringPlan, route: Route, artifact: Development): Progress {
  if (artifact.candidate.project !== plan.projectId) {
    return blocked("Candidate");
  }

  /** Return whether the earlier candidate exactly matches the submitted candidate. */
  function matchesPriorCandidate(prior: NonNullable<typeof route.attempts>[number]) {
    return isDeepStrictEqual(prior.candidate, artifact.candidate);
  }

  /** Check for the candidate in the existing attempt history. */
  function hasPriorCandidate() {
    return route.attempts.some(matchesPriorCandidate);
  }

  if (hasPriorCandidate()) {
    return blocked("Repeated");
  }

  const changes = candidateChanges(artifact);
  if (changes.size !== artifact.changes.length) {
    return blocked("Candidate");
  }

  return {
    ...route,
    attempts: [...route.attempts, artifact],
    steps: plan.documentation ? ["documentation", "testing"] : ["testing"],
  };
}

/** Require code review, adding security review for plan requirements or any sensitive change. */
function reviews(plan: EngineeringPlan, attempts: Route["attempts"]): Step[] {
  // A correction must not downgrade the review required by a previous snapshot.

  /** Return whether this development attempt includes any security-sensitive change. */
  function containsSensitiveChange(attempt: NonNullable<typeof attempts>[number]) {
    /** Return the change's security sensitivity flag. */
    function isSecuritySensitive(item: NonNullable<typeof attempt.changes>[number]) {
      return item.securitySensitive;
    }

    return attempt.changes.some(isSecuritySensitive);
  }

  /** Determine whether any development attempt contains a security-sensitive change. */
  function detectSensitiveChanges() {
    return attempts.some(containsSensitiveChange);
  }

  const sensitive = detectSensitiveChanges();

  /** The plan requires security review or any attempt includes a security-sensitive change. */
  function requiresSecurityReview() {
    return plan.securityReview || sensitive;
  }

  return requiresSecurityReview() ? ["code", "security"] : ["code"];
}

/** Block repeated failure lists or exhausted rework; otherwise schedule another development attempt. */
function correct(plan: EngineeringPlan, route: Route, failed: FailedAttempt): Progress {
  /** Return whether both attempts failed the same criteria in the same order. */
  function repeatsFailedCriteria(prior: FailedAttempt) {
    return isDeepStrictEqual(prior.criteria, failed.criteria);
  }

  /** Detect a previously rejected set of failed criteria. */
  function repeatsPriorFailure() {
    return route.failures.some(repeatsFailedCriteria);
  }

  if (repeatsPriorFailure()) {
    return blocked("Repeated");
  }

  if (route.failures.length >= plan.maxRework) {
    return blocked("Limit");
  }

  return {
    ...route,
    failures: [...route.failures, failed],
    steps: ["development"],
  };
}

/** Block missing candidates or inadequate evidence; send failures to rework and passes to review. */
function testCandidate(snapshot: EngineeringSnapshot, route: Route, artifact: Testing): Progress {
  const change = route.attempts.at(-1);
  if (!change) {
    return blocked("Candidate");
  }

  /** Return the test records from this failed attempt. */
  function failedAttemptRecords(attempt: FailedAttempt) {
    return attempt.records;
  }

  /** Combine test records from all earlier failed attempts in order. */
  function collectPriorTestRecords() {
    return route.failures.flatMap(failedAttemptRecords);
  }

  const prior = collectPriorTestRecords();

  const verdicts = assessTests(snapshot, change, artifact, prior);

  /** Return whether the verdict marks the criterion inconclusive or skipped. */
  function isInconclusiveOrSkipped(v: Verdict) {
    return v.status === "inconclusive" || v.status === "skipped";
  }

  /** Treat skipped and inconclusive checks as unresolved. */
  function hasUnresolvedVerdict(entries: readonly Verdict[]) {
    return entries.some(isInconclusiveOrSkipped);
  }

  if (!verdicts) {
    return blocked("Evidence");
  }

  if (hasUnresolvedVerdict(verdicts)) {
    return blocked("Evidence");
  }

  /** Return whether this verdict reports a failed criterion. */
  function isFailedVerdict(v: Verdict) {
    return v.status === "failed";
  }

  /** Return the criterion that this verdict marks as failed. */
  function failedCriterion(v: Verdict) {
    return v.criterion;
  }

  /** Collect failed criteria in verdict order for potential rework. */
  function collectFailedCriteria(assessed: readonly Verdict[]) {
    return assessed.filter(isFailedVerdict).map(failedCriterion);
  }

  const failed = collectFailedCriteria(verdicts);
  if (failed.length) {
    return correct(snapshot.plan, route, {
      criteria: failed,
      records: artifact.records,
    });
  }

  return {
    ...route,
    verdicts,
    steps: reviews(snapshot.plan, route.attempts),
  };
}

/** Documentation may cite only changes introduced by the candidate under review. */
function documentsCandidateChanges(
  change: ReturnType<Route["attempts"]["at"]>,
  updates: readonly string[],
) {
  const included = change ? candidateChanges(change) : new Set<string>();

  /** Return whether the update references a change in the latest development attempt. */
  function matchesCandidateChange(id: string) {
    return included.has(id);
  }

  return updates.every(matchesCandidateChange);
}

/** Documentation and reviews must refer to the latest development attempt. */
type CandidateStage =
  /** A documentation update cites the changes it covers. */
  | Extract<
      StageArtifact,
      {
        /** Select the documentation handoff. */
        _tag: "documentation";
      }
    >
  /** A review includes an approval decision and a protected report. */
  | Extract<
      StageArtifact,
      {
        /** Select a code or security review. */
        _tag: "review";
      }
    >;

/**
 * Consume one completed step without changing the attempts, failures or verdicts.
 * @param route - The route whose first pending step just passed validation.
 * @returns The remaining steps with the same assessment history.
 */
function finishStep(route: Route): Route {
  return {
    ...route,
    steps: route.steps.slice(1),
  };
}

/** Reject stale candidate references before checking documentation coverage or review approval. */
function finishCandidateStage(
  route: Route,
  artifact: CandidateStage,
  verified: EngineeringSnapshot["verified"],
): Progress {
  const change = route.attempts.at(-1);

  if (!isDeepStrictEqual(artifact.candidate, change?.candidate)) {
    return blocked("Candidate");
  }

  if (artifact._tag === "documentation") {
    if (!documentsCandidateChanges(change, artifact.updates)) {
      return blocked("Documentation");
    }

    return finishStep(route);
  }

  if (!approved(artifact, verified)) {
    return blocked("Review");
  }

  return finishStep(route);
}

/** Route one checked handoff to the stage that controls the next step. */
function advance(snapshot: EngineeringSnapshot, route: Route, artifact: StageArtifact): Progress {
  const { plan, verified } = snapshot;

  switch (artifact._tag) {
    case "development":
      return develop(plan, route, artifact);
    case "testing":
      return testCandidate(snapshot, route, artifact);
    case "documentation":
    case "review":
      return finishCandidateStage(route, artifact, verified);
    default:
      if (!matchesPlan(plan, artifact)) {
        return blocked("Plan");
      }

      return finishStep(route);
  }
}

/** Request the next step or issue acceptance, blocking candidate mismatches or insufficient evidence. */
function decision(
  snapshot: EngineeringSnapshot,
  route: Route,
  input:
    /** The latest output links the next request or acceptance to prior work. */
    | Output
    /** A null input means no stage output precedes this decision. */
    | null,
) {
  const { plan, current, history } = snapshot;

  const target = binding(plan, route, input);

  if (!isDeepStrictEqual(current, target.candidate)) {
    return blocked("Candidate");
  }

  const [step] = route.steps;
  if (step) {
    return readyForStage(target, request(step, route));
  }

  if (!current) {
    return blocked("Evidence");
  }

  if (route.verdicts.length !== plan.checks.length) {
    return blocked("Evidence");
  }

  /** Return the stage output from this history entry. */
  function handoffOutput({ output }: NonNullable<typeof history>[number]) {
    return output;
  }

  /** Collect every stage output in history order as acceptance inputs. */
  function collectAcceptanceInputs() {
    return history.map(handoffOutput);
  }

  return acceptedCandidate(target.producer, current, route.verdicts, collectAcceptanceInputs());
}

/** Begin with the plan's preparation stages and a first development attempt. */
function initialRoute(plan: EngineeringPlan): Route {
  return {
    steps: [...plan.preparation, "development"],
    attempts: [],
    failures: [],
    verdicts: [],
  };
}

/** Replay handoffs in order, committing an operation ID only after its stage can advance. */
function replayEngineering(snapshot: EngineeringSnapshot) {
  const { plan, history } = snapshot;

  let route = initialRoute(plan);

  let previous:
    /** The previous output links consecutive operations during engineering replay. */
    | Output
    /** Replay starts without an output from an earlier operation. */
    | null = null;

  const operations = operationHistory();

  for (const handoff of history) {
    const { output, artifact } = handoff;

    // A duplicate must fail before receipt checks, even when its payload is stale.
    operations.requireNew(output.operationId);

    checkHandoff(plan, route, previous, handoff);

    const next = advance(snapshot, route, artifact);
    if ("status" in next) {
      return next;
    }

    operations.record(output.operationId);

    previous = output;

    route = next;
  }

  return decision(snapshot, route, previous);
}

/**
 * Replay authorized stage receipts against fresh reads, without dispatching work.
 * Malformed, stale or out-of-order receipts throw. Only acceptance identifies a verified candidate.
 */
export function engineeringRoute(input: unknown) {
  const snapshot = decode(input);

  validatePlan(snapshot.plan);

  return replayEngineering(snapshot);
}
