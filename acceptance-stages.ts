import { Effect, Schema as S } from "effect";
import {
  type Accounts,
  type Finding,
  type Rejected,
  type Steps,
  stoppedAt,
} from "./acceptance-contract.ts";
import { type CandidateContext, holdsCandidate } from "./acceptance-delivery.ts";
import {
  type CheckPlan,
  describeReport,
  operatorEvidence,
  readText,
  recordsOf,
  requireReadable,
  storeText,
  type TestRecord,
  withoutReport,
} from "./acceptance-evidence.ts";
import { fitsStorage, requireOutput, runLeaf, storingWork } from "./acceptance-execution.ts";
import { mayAdvance } from "./acceptance-work.ts";
import type { Output } from "./core/harness.ts";
import type { Reference } from "./state/postgres-artifacts.ts";
import {
  type EngineeringPlan,
  type EngineeringSnapshot,
  StageArtifact,
} from "./workflows/artifacts.ts";
import { engineeringRoute } from "./workflows/engineering.ts";

/** List the stages that follow the commit, in the order that the engineering plan requires. */
const stageOrder = ["requirements", "development", "testing", "review"] as const;

/** Name one of these stages. */
type StageName = (typeof stageOrder)[number];

/** Carry what every stage needs. */
type StageContext = CandidateContext & {
  /** Supply the reviewer. */
  readonly steps: Steps;
};

/** Keep what a finished stage left. Its artifact is read again from the store for every decision. */
type FinishedStage = {
  /** Name the stage. */
  readonly stage: StageName;

  /** Supply the checked output of its harness. */
  readonly output: Output;

  /** List the evidence that the stage stored before its artifact. */
  readonly support: readonly Reference[];

  /** Name the stored artifact. */
  readonly reference: Reference;
};

/** Hand over what a stage produced, before it is checked and stored. */
type Proposal = {
  /** Supply the proposed artifact. */
  readonly artifact: unknown;

  /** List the evidence that the artifact rests on and that is stored already. */
  readonly support: readonly Reference[];
};

/** Supply the history that the engineering route replays. */
type History = EngineeringSnapshot["history"];

/** Receive the answer of the engineering route. */
type Verdict = ReturnType<typeof engineeringRoute>;

const strict = {
  onExcessProperty: "error",
} as const;

const decodeArtifact = S.decodeUnknownEffect(StageArtifact, strict);

const decodeStoredArtifact = S.decodeUnknownEffect(S.fromJsonString(StageArtifact), strict);

const decodeObservations = S.decodeUnknownEffect(S.Array(S.Record(S.String, S.Unknown)));

/** List what one stage stored, in the order in which it stored it. */
function storedBy({ support, reference }: FinishedStage) {
  return [...support, reference];
}

/** List the stored evidence in the order in which the route created it. */
function referencesOf(
  { installation, frozen }: StageContext,
  finished: readonly FinishedStage[],
): Reference[] {
  const { work, inputs } = frozen;

  const report = {
    ownerId: installation.accounts.operatorId,
    digest: work.report,
  };

  return [work.stored.reference, report, inputs, ...finished.flatMap(storedBy)];
}

/** Pair the output of a finished stage with the artifact that the store holds now. */
const readHandoff = Effect.fn(function* (accounts: Accounts, { output, reference }: FinishedStage) {
  const text = yield* readText(accounts, reference);

  return {
    output,
    artifact: yield* decodeStoredArtifact(text),
  };
});

/** Recognize the stage that submits the candidate. */
function submitsCandidate({ artifact }: History[number]) {
  return artifact._tag === "development";
}

/** Name the candidate that the checkout holds now. The route expects none before its submission. */
const readCurrent = Effect.fn(function* (context: StageContext, history: History) {
  if (!history.some(submitsCandidate)) {
    return null;
  }

  return (yield* holdsCandidate(context)) ? context.frozen.candidate : null;
});

/** Read all evidence and compare the checkout again, because the route must not rely on memory. */
const readSnapshot = Effect.fn(function* (
  context: StageContext,
  finished: readonly FinishedStage[],
) {
  const { installation, frozen } = context;
  const { accounts } = installation;

  /** Read what one stage handed over. */
  function readStage(stage: FinishedStage) {
    return readHandoff(accounts, stage);
  }

  const verified = referencesOf(context, finished);

  yield* requireReadable(accounts, verified);

  const history = yield* Effect.forEach(finished, readStage);

  return {
    plan: frozen.work.stored.plan,
    history,
    current: yield* readCurrent(context, history),
    verified,
  } satisfies EngineeringSnapshot;
});

/** Recognize a checkout that no longer holds the submitted candidate. */
function lostCandidate({ history, current }: EngineeringSnapshot) {
  return current === null && history.some(submitsCandidate);
}

/** Ask the engineering route, which throws for a history that it cannot replay. */
const askRoute = Effect.fn(function* (snapshot: EngineeringSnapshot, judged: StageName) {
  /** Replay the history. */
  function replay() {
    return engineeringRoute(snapshot);
  }

  /** Report the refusal as a stop of the judged stage. */
  function asRefusal(cause: unknown) {
    return stoppedAt(judged, "NotAccepted", cause);
  }

  return yield* Effect.try({
    try: replay,
    catch: asRefusal,
  });
});

/** Turn one planned check into a criterion of the issue. */
function criterionOf({ id, description }: EngineeringPlan["checks"][number]) {
  return {
    id,
    description,
  };
}

/** Turn all planned checks into the criteria of the issue, in the order of the plan. */
function criteriaOf({ checks }: EngineeringPlan) {
  return checks.map(criterionOf);
}

/** Describe the goal and the criteria of the issue. */
function describeRequirements({ installation, frozen }: StageContext) {
  return {
    _tag: "requirements",
    goals: [`Resolve the issue ${installation.issue}.`],
    exclusions: [],
    criteria: criteriaOf(frozen.work.stored.plan),
  };
}

/** Submit the commit as one change. */
function describeDevelopment({ frozen: { candidate } }: StageContext) {
  return {
    _tag: "development",
    candidate,
    changes: [
      {
        id: `CHANGE-${candidate.revision}`,

        // This host program asserts it for its own project. Another host has to decide it per change.
        securitySensitive: false,
      },
    ],
  };
}

/** Stop the testing stage if the checkout does not hold the candidate. */
const requireCandidate = Effect.fn(function* (context: StageContext) {
  const isHeld = yield* holdsCandidate(context);

  if (!isHeld) {
    return yield* stoppedAt("testing", "WorkChanged");
  }
});

/** Run the check at the commit, if both policies still let the run advance. */
const observeCheck = Effect.fn(function* (context: StageContext, plan: CheckPlan) {
  const { guided } = context.installation;
  const { ticket, settings } = context.frozen.work;

  /** Run the check without an operation, which a host without operations accepts. */
  function runCheck() {
    return guided.test(plan);
  }

  yield* requireCandidate(context);

  if (!mayAdvance(guided, ticket, settings)) {
    return yield* stoppedAt("testing", "NotAccepted");
  }

  const observed = yield* Effect.tryPromise(runCheck);

  // A check can change files itself, and its result counts only for unchanged content.
  yield* requireCandidate(context);

  return yield* decodeObservations(observed);
});

/** Complete all observations to records, which name no report yet. */
function unreportedRecords(observations: readonly Readonly<Record<string, unknown>>[]) {
  return observations.map(withoutReport);
}

/** Name the stored report in every record. */
function withReport(records: readonly TestRecord[], report: Reference) {
  /** Name it in one record. */
  function nameReport(record: TestRecord) {
    return {
      ...record,
      report,
    };
  }

  return records.map(nameReport);
}

/** Run the check again at the commit, store its report and name the report in every record. */
const repeatCheck = Effect.fn(function* (context: StageContext) {
  const { installation, frozen } = context;
  const { candidate, work } = frozen;

  const plan: CheckPlan = {
    candidate,
    trial: work.stored.trial,
    checks: [...work.settings.values["evaluation.checks"]],
    directory: work.lease.path,
  };

  const observations = yield* observeCheck(context, plan);

  const unreported = yield* decodeArtifact({
    _tag: "testing",
    records: unreportedRecords(observations),
  });

  const records = recordsOf(unreported);

  const audience = operatorEvidence(installation.accounts);

  const report = yield* storeText(audience, describeReport(plan, records));

  return {
    artifact: {
      _tag: "testing",
      records: withReport(records, report),
    },
    support: [report],
  } satisfies Proposal;
});

/**
 * Name the judged change in the review itself. The artifact of a reviewer has no property for it,
 * and without this finding the stored review would not tell which diff the reviewer saw.
 */
function judgedChange(digest: string): Finding {
  return {
    description: "The reviewer judged the change with this SHA-256 digest.",
    evidence: digest,
    blocking: false,
  };
}

/** Show the frozen change to the reviewer and bind the answer to the change that was judged. */
const obtainReview = Effect.fn(function* ({ installation, steps, frozen }: StageContext) {
  const { candidate, work } = frozen;
  const { change } = work;

  /** Ask the reviewer. */
  function askReviewer() {
    return steps.review(change);
  }

  const { digest, decision, findings } = yield* Effect.tryPromise(askReviewer);

  if (digest !== change.digest) {
    return yield* stoppedAt("review", "ReviewedOther");
  }

  return {
    _tag: "review",
    candidate,
    role: "code",
    decision,
    ownerId: installation.accounts.reviewerId,
    findings: [...findings, judgedChange(digest)],
  };
});

/** Hand over an artifact that rests on no evidence of its own. */
function withoutSupport(artifact: unknown): Proposal {
  return {
    artifact,
    support: [],
  };
}

/** Produce the artifact of each stage. */
const produceArtifact = Effect.fn(function* (context: StageContext, stage: StageName) {
  switch (stage) {
    case "requirements":
      return withoutSupport(describeRequirements(context));
    case "development":
      return withoutSupport(describeDevelopment(context));
    case "testing":
      return yield* repeatCheck(context);
    case "review":
      return withoutSupport(yield* obtainReview(context));
  }
});

/** Take the request for exactly this stage out of an answer of the route. */
function readyFor(verdict: Verdict, stage: StageName) {
  if (verdict.status !== "ready") {
    return undefined;
  }

  return verdict.stage === stage ? verdict : undefined;
}

/** Ask the engineering route for one stage and stop at every other answer. */
const requestStage = Effect.fn(function* (
  context: StageContext,
  finished: readonly FinishedStage[],
  stage: StageName,
) {
  const snapshot = yield* readSnapshot(context, finished);

  if (lostCandidate(snapshot)) {
    return yield* stoppedAt(stage, "WorkChanged");
  }

  // The route judges the last artifact when it is asked for the next stage.
  const judged = finished.at(-1)?.stage ?? stage;

  const request = readyFor(yield* askRoute(snapshot, judged), stage);

  if (!request) {
    return yield* stoppedAt(judged, "NotAccepted");
  }

  return request;
});

/** Name the account under which the tool of a stage stores its artifact. */
function ownerOf(artifact: StageArtifact, { operatorId }: Accounts) {
  return artifact._tag === "review" ? artifact.ownerId : operatorId;
}

/** Take one stage in an execution of its own: request, produce, check and store its artifact. */
const takeStage = Effect.fn(function* (
  context: StageContext,
  finished: readonly FinishedStage[],
  stage: StageName,
) {
  const { installation, frozen } = context;
  const { stored, lease } = frozen.work;

  const request = yield* requestStage(context, finished, stage);

  const { artifact: proposed, support } = yield* produceArtifact(context, stage);

  const artifact = yield* decodeArtifact(proposed);

  // The harness refuses a long input only after its execution has started.
  if (!fitsStorage(artifact)) {
    return yield* stoppedAt(stage, "NotAccepted");
  }

  const start = {
    run: stored.plan,
    taskId: lease.request.taskId,
    evidence: [...referencesOf(context, finished), ...support],
  };

  const result = yield* runLeaf(installation, start, storingWork(stage, request, artifact));

  const output = yield* requireOutput(result, stage, "NotAccepted");

  return {
    stage,
    output,
    support,
    reference: {
      ownerId: ownerOf(artifact, installation.accounts),
      digest: output.reference,
    },
  } satisfies FinishedStage;
});

/** Recognize a verdict that rests on the answer of the reviewer. */
function refusedByReviewer(verdict: Verdict) {
  return verdict.status === "blocked" && verdict.reason === "Review";
}

/** Report a refused review by its stored answer. */
function rejected({ reference }: FinishedStage): Rejected {
  return {
    _tag: "Rejected",
    reference,
  };
}

/** Hand over the accepted stages with everything that the delivery rests on. */
function accepted(snapshot: EngineeringSnapshot, references: readonly Reference[]) {
  return {
    _tag: "Accepted",
    snapshot,
    references,
  } as const;
}

/** Let the engineering route judge the review, and stop if the checkout changed meanwhile. */
const judgeStages = Effect.fn(function* (
  context: StageContext,
  finished: readonly FinishedStage[],
) {
  const snapshot = yield* readSnapshot(context, finished);

  const verdict = yield* askRoute(snapshot, "review");

  const refused = refusedByReviewer(verdict) ? finished.at(-1) : undefined;

  // A refusal is judged first. It is final for this commit, and nothing of the checkout is
  // delivered after it, so a changed checkout does not matter any more.
  if (refused) {
    return rejected(refused);
  }

  if (lostCandidate(snapshot)) {
    return yield* stoppedAt("approval", "WorkChanged");
  }

  if (verdict.status !== "accepted") {
    return yield* stoppedAt("review", "NotAccepted");
  }

  return accepted(snapshot, referencesOf(context, finished));
});

/**
 * Take the four engineering stages and let the engineering route judge them. The route can stop at
 * each stage for these reasons:
 *
 * - `WorkChanged`: the checkout no longer holds the candidate. A change that is found after the
 *   review stops at `approval`.
 * - `NotAccepted`: the engineering route refuses the artifact of the stage, the artifact is too long
 *   to store, or its harness ended without storing it. At `testing` it also means that a policy of
 *   the guided host no longer lets the run advance.
 * - `ReviewedOther`, only at `review`: the reviewer answered for another change.
 * - `StillActive`: the harness of the stage is still open.
 * @param context Installation, reviewer and frozen candidate.
 * @returns The refused change with its review, or the accepted snapshot with all references so far.
 */
export const runStages = Effect.fn(function* (context: StageContext) {
  let finished: readonly FinishedStage[] = [];

  for (const stage of stageOrder) {
    finished = [...finished, yield* takeStage(context, finished, stage)];
  }

  return yield* judgeStages(context, finished);
});

/** Name every failure of the stages. Errors of the product keep their own types. */
export type StageFailure = Effect.Error<ReturnType<typeof runStages>>;
