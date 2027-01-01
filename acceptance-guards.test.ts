/**
 * Guards of the host program that need a running agent. Each case injects one fault or setting through
 * the installation, the steps or the project. Most require an exact stop and no effect after it. One
 * requires what the host keeps when a client fails, and one goes on, with one account as reviewer and
 * approver.
 */
import { Effect, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import {
  acceptRoute,
  type ClientStep,
  type Installation,
  type Integrated,
  type Kept,
  type Rejected,
  type Steps,
} from "./acceptance.ts";
import {
  auditedApproval,
  editTrackedFile,
  expectNoRequest,
  expectNoSourceBranch,
  expectNothingDelivered,
  expectStopped,
  expectTargetUnmoved,
  forgettingPlan,
  loseText,
  refuseDelivery,
  replacingFacts,
  revocable,
  toolsOf,
} from "./acceptance-checks-fixture.ts";
import { layout, openAcceptance, type Site } from "./acceptance-fixture.ts";
import {
  artifactsHolding,
  artifactsOf,
  type CheckReplacement,
  observeChecks,
  observeSteps,
  requireFirst,
  requireIntegrated,
  ROUTE_TIMEOUT_MS,
  scenarioRunner,
  type World,
} from "./acceptance-scenario-fixture.ts";
import { storingRegistry } from "./acceptance-tools-fixture.ts";
import { Start } from "./api/operations.ts";
import { Command } from "./core/vocabulary.ts";
import { cancelHarness, type HarnessHost, readHarness } from "./harness.ts";
import type { Facts } from "./policies/approval.ts";
import type { Reference } from "./state/postgres-artifacts.ts";
import { postgresSuite } from "./state/postgres-fixture.ts";

/** The guided run calls the check once before the commit, and the testing stage once after it. */
const GUIDED_CHECK = 1;
const REPEATED_CHECK = 2;

const decodeEntries = S.decodeUnknownSync(S.Array(S.Record(S.String, S.Unknown)));

/** Run the check of the installation and overlay a change on every entry that it reports. */
function rewritingEntries(change: Readonly<Record<string, unknown>>): CheckReplacement {
  /** Keep an entry of the script under the change. */
  function overlay(entry: ReturnType<typeof decodeEntries>[number]) {
    return {
      ...entry,
      ...change,
    };
  }

  /** Run the real script, then change what it reports. */
  return async function rewriteReport(_plan, run) {
    return decodeEntries(await run()).map(overlay);
  };
}

/** Change the tracked file after the check has judged it, and keep the verdict of the check. */
const editingAfterCheck: CheckReplacement = async function editAfterCheck({ directory }, run) {
  const observed = await run();

  editTrackedFile(directory);

  return observed;
};

/** Keep what was asked of the reviewer and of the approver. */
type Asked = Pick<ReturnType<typeof observeSteps>, "reviewed" | "asked">;

/** Require a stop of the testing stage after the repeated check, before any judge is asked. */
function expectStoppedBeforeReview(
  stopped: unknown,
  reason: "NotAccepted" | "WorkChanged",
  checks: readonly unknown[],
  { reviewed, asked }: Asked,
) {
  expectStopped(stopped, "testing", reason);

  expect(checks).toHaveLength(REPEATED_CHECK);

  expect(reviewed).toEqual([]);

  expect(asked).toEqual([]);
}

/** Run a route whose repeated check misbehaves. */
const stoppedAtTesting = Effect.fn(function* (
  answer: CheckReplacement,
  reason: "NotAccepted" | "WorkChanged",
) {
  const world = yield* openAcceptance("terminal");

  const checked = observeChecks(world.installation, {
    at: REPEATED_CHECK,
    answer,
  });

  const observed = observeSteps(world.steps);

  const stopped = yield* Effect.flip(acceptRoute(checked.installation, observed.steps));

  expectStoppedBeforeReview(stopped, reason, checked.judged, observed);

  expectTargetUnmoved(world.site);
});

/** Require that the commit step found nothing to commit after the one check of the run. */
function expectNothingToCommit(stopped: unknown, checks: readonly unknown[]) {
  expectStopped(stopped, "commit", "RunEnded");

  expect(checks).toHaveLength(GUIDED_CHECK);
}

/** Pass a check although the agent changed nothing, and require that no commit is made. */
const unchangedWork = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const checked = observeChecks(world.installation, {
    at: GUIDED_CHECK,
    answer: rewritingEntries({
      check: "passed",
    }),
  });

  const { steps } = forgettingPlan(world);

  const stopped = yield* Effect.flip(acceptRoute(checked.installation, steps));

  expectNothingToCommit(stopped, checked.judged);

  expectNoSourceBranch(world.site);

  expectTargetUnmoved(world.site);
});

/** Let the approver reject the plan where the route expects the approval. */
function rejectingPlan({ steps, rejectPlan }: World): Steps {
  return {
    ...steps,

    /** Reject the plan instead of approving it, and take every other step unchanged. */
    client: async (step) => {
      if (step._tag === "Approve") {
        await Effect.runPromise(rejectPlan(step));

        return;
      }

      await steps.client(step);
    },
  };
}

/** Require that the run ended without any request of the agent with its plan. */
function expectRunWithoutWork(stopped: unknown, agentRequests: number) {
  expectStopped(stopped, "run", "RunEnded");

  expect(agentRequests).toBe(0);
}

/** Reject the plan and require that no agent works and nothing is committed. */
const rejectedPlan = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const stopped = yield* Effect.flip(acceptRoute(world.installation, rejectingPlan(world)));

  expectRunWithoutWork(stopped, world.agentRequests());

  expectNoSourceBranch(world.site);

  expectTargetUnmoved(world.site);
});

/** State another task than the route does. */
const OTHER_TASK = "Another task than the one that the route described.";

/** Keep a start, with another task as its plan. */
function withOtherTask(
  step: Extract<
    ClientStep,
    {
      /** Select the start. */
      _tag: "Start";
    }
  >,
) {
  return {
    ...step,
    plan: OTHER_TASK,
  };
}

/** Start the run with another text than the one that the route describes. */
function startingAnotherPlan(steps: Steps): Steps {
  return {
    ...steps,

    /** Replace the text of a start and pass every other step on. */
    client(step) {
      const sent = step._tag === "Start" ? withOtherTask(step) : step;

      return steps.client(sent);
    },
  };
}

/** Name one step that a client took. */
function stepName({ _tag }: ClientStep) {
  return _tag;
}

/** Require a stop at the start, before anybody was asked to approve the plan. */
function expectUnapprovedStart(
  stopped: unknown,
  taken: ReturnType<typeof observeSteps>["taken"],
  agentRequests: number,
) {
  expectStopped(stopped, "start", "NotAccepted");

  expect(taken.map(stepName)).toEqual(["Start"]);

  expect(agentRequests).toBe(0);
}

/** Let the stored run have another plan text than the route asked for. */
const anotherPlanText = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const observed = observeSteps(world.steps);

  const steps = startingAnotherPlan(observed.steps);

  const stopped = yield* Effect.flip(acceptRoute(world.installation, steps));

  expectUnapprovedStart(stopped, observed.taken, world.agentRequests());

  expectNoSourceBranch(world.site);

  expectNothingDelivered(world.site);
});

/**
 * Commit nothing new on `main`. The route then plans on this commit, but the fixture starts every run
 * on the first commit of the project.
 */
function advanceMain({ git }: Site) {
  const author = ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid"];

  git(...author, "commit", "--quiet", "--allow-empty", "--message", "moved");
}

/** Let the run start on another base than the one of the frozen plan. */
const runOnAnotherBase = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  advanceMain(world.site);

  const observed = observeSteps(world.steps);

  const stopped = yield* Effect.flip(acceptRoute(world.installation, observed.steps));

  expectUnapprovedStart(stopped, observed.taken, world.agentRequests());

  expectNoSourceBranch(world.site);

  expectTargetUnmoved(world.site);
});

/** Require the failure of the client, and the key of the run that it was asked to start. */
function expectKeptStart(
  failed: unknown,
  lost: Error,
  kept: readonly Kept[],
  { _tag, runId, executionId }: ClientStep,
  projectId: string,
) {
  expect(failed).toMatchObject({
    cause: lost,
  });

  expect(_tag).toBe("Start");

  expect(kept).toEqual([
    {
      _tag: "Run",
      key: {
        projectId,
        runId,
        executionId,
      },
    },
  ]);
}

/** Let the client that starts the run fail without an answer. */
const unansweredStart = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const lost = Error("The server did not answer the start");

  const unanswered: Steps = {
    ...world.steps,

    /** Fail every step of a client. */
    client: () => Promise.reject(lost),
  };

  const observed = observeSteps(unanswered);

  const failed = yield* Effect.flip(acceptRoute(world.installation, observed.steps));

  const start = requireFirst(observed.taken, "a step of a client");

  expectKeptStart(failed, lost, world.kept(), start, world.installation.accounts.projectId);
});

/** Change the steps so that one of them also revokes the right to write. */
type Revoking = (steps: Steps, revoke: () => void) => Steps;

/** Revoke during the review, which comes before the request is recorded. */
const revokingAtReview: Revoking = (steps, revoke) => ({
  ...steps,

  /** Revoke, then let the reviewer judge the change. */
  review: (change) => {
    revoke();

    return steps.review(change);
  },
});

/** Revoke inside the question to the approver, which comes after the request is recorded. */
const revokingAtQuestion: Revoking = (steps, revoke) => ({
  ...steps,

  /** Revoke, then let the approver answer. */
  approveDelivery: (scope) => {
    revoke();

    return steps.approveDelivery(scope);
  },
});

/** Name the two records of an approval, each with the step that revokes before it. */
const approvalRecords = [
  {
    name: "request",
    revoking: revokingAtReview,
    questions: 0,
  },
  {
    name: "answer",
    revoking: revokingAtQuestion,
    questions: 1,
  },
];

/** Require a denied record, after exactly this many questions to the approver. */
function expectDeniedRecord(stopped: unknown, asked: Asked["asked"], questions: number) {
  expectStopped(stopped, "approval", "NotAccepted");

  // A denied request never reaches the approver, and a denied answer follows one question.
  expect(asked).toHaveLength(questions);
}

/** Withdraw the right to write before one record of the approval is made. */
const revokedBeforeRecord = Effect.fn(function* (revoking: Revoking, questions: number) {
  const world = yield* openAcceptance("terminal");

  const { installation, revoke } = revocable(world);

  const observed = observeSteps(revoking(world.steps, revoke));

  const stopped = yield* Effect.flip(acceptRoute(installation, observed.steps));

  expectDeniedRecord(stopped, observed.asked, questions);

  expectNothingDelivered(world.site);
});

/** Name an actor who has no role in the installation. */
const stranger = S.decodeUnknownSync(Start.fields.actorId)("ACTOR-stranger");

const decodeProject = S.decodeUnknownSync(Command.members[0].fields.projectId);

/** Name a project beside the one of the installation, in the same form. */
function foreignProjectOf({ caller }: Facts) {
  return decodeProject(`${caller.projectId}-foreign`);
}

/** Put a foreign name in place of one account or project of the authority. */
type Misnaming = (facts: Facts) => Facts;

/** Name the stranger as the caller. */
const strangerCalls: Misnaming = (facts) => ({
  ...facts,
  caller: {
    ...facts.caller,
    actorId: stranger,
  },
});

/** Name the stranger as the actor of the live terms. */
const strangerWrites: Misnaming = (facts) => ({
  ...facts,
  live: {
    ...facts.live,
    actorId: stranger,
  },
});

/** Name the stranger as the approver of the live terms. */
const strangerApproves: Misnaming = (facts) => ({
  ...facts,
  live: {
    ...facts.live,
    approverId: stranger,
  },
});

/** Name another project for the caller. */
const callsFromElsewhere: Misnaming = (facts) => ({
  ...facts,
  caller: {
    ...facts.caller,
    projectId: foreignProjectOf(facts),
  },
});

/** Name another project in the live terms. */
const writesElsewhere: Misnaming = (facts) => ({
  ...facts,
  live: {
    ...facts.live,
    projectId: foreignProjectOf(facts),
  },
});

/** List each account and project that the authority of a delivery names. */
const misnamedAccounts = [
  {
    name: "caller",
    misname: strangerCalls,
  },
  {
    name: "actor",
    misname: strangerWrites,
  },
  {
    name: "approver",
    misname: strangerApproves,
  },
  {
    name: "project of the caller",
    misname: callsFromElsewhere,
  },
  {
    name: "project of the live terms",
    misname: writesElsewhere,
  },
];

/** Resolve the authority of the delivery for a name that the installation does not have. */
const misnamedAuthority = Effect.fn(function* (misname: Misnaming) {
  const world = yield* openAcceptance("terminal");

  const installation = replacingFacts(world.installation, misname);

  const observed = observeSteps(world.steps);

  const stopped = yield* Effect.flip(acceptRoute(installation, observed.steps));

  yield* expectNoRequest(stopped, observed.asked, "Misconfigured");

  expectNothingDelivered(world.site);
});

/** Keep the digest of the engineering plan, which the text to approve quotes. */
function quotingSteps(steps: Steps) {
  let digest = "";

  const quoting: Steps = {
    ...steps,

    /** Read the digest from the plan of a start, then take the step. */
    client(step) {
      if (step._tag === "Start") {
        digest = /[a-f0-9]{64}/u.exec(step.plan)?.[0] ?? "";
      }

      return steps.client(step);
    },
  };

  return {
    steps: quoting,

    /** Give the digest that the latest start quoted. */
    digest: () => digest,
  };
}

/** Recognize the one reference whose bytes a client changes. */
type IsChosen = (reference: Reference) => boolean;

/** Choose a reference from the installation and the digest of the stored plan. */
type Choice = (installation: Installation, planDigest: () => string) => IsChosen;

/** Choose the stored plan, which is the first reference of the route. */
const choosingPlan: Choice = (_installation, planDigest) => {
  return ({ digest }) => digest === planDigest();
};

/** Choose the review, which is the last reference of the route. */
const choosingReview: Choice = ({ accounts }) => {
  return ({ ownerId }) => ownerId === accounts.reviewerId;
};

/** List the two ends of the references that a route has to read. */
const shownReferences = [
  {
    name: "the stored plan",
    choose: choosingPlan,
  },
  {
    name: "the review",
    choose: choosingReview,
  },
];

/** Add bytes, so that the text no longer has its digest. */
function withOtherBytes(bytes: Uint8Array) {
  return Buffer.concat([bytes, Buffer.from("changed")]);
}

/** Change the bytes that a client shows for the chosen reference. */
function showingOtherBytes(steps: Steps, isChosen: IsChosen): Steps {
  return {
    ...steps,

    /** Change the chosen text and show every other reference unchanged. */
    read: async (reference) => {
      const bytes = await steps.read(reference);

      return isChosen(reference) ? withOtherBytes(bytes) : bytes;
    },
  };
}

/** Require a failure at the evidence step although the target branch has the commit. */
function expectUnshownDelivery(stopped: unknown, { git, base }: Site) {
  expectStopped(stopped, "evidence", "NotAccepted");

  expect(git("rev-parse", layout.target)).toBe(git("rev-parse", layout.source));

  expect(git("rev-parse", layout.target)).not.toBe(base);
}

/** Show other bytes after the delivery. The target branch has moved by then. */
const otherEvidence = Effect.fn(function* (choose: Choice) {
  const world = yield* openAcceptance("terminal");

  const quoting = quotingSteps(world.steps);

  const isChosen = choose(world.installation, quoting.digest);

  const steps = showingOtherBytes(quoting.steps, isChosen);

  const stopped = yield* Effect.flip(acceptRoute(world.installation, steps));

  expectUnshownDelivery(stopped, world.site);
});

/** Mark a property that no check result has. */
const EXCESS = "property-outside-of-a-check-result";

/** Require a refused report, with the earlier stage stored and nothing of the report. */
const expectNeverStored = Effect.fn(function* (failed: unknown, checks: readonly unknown[]) {
  expect(failed).toMatchObject({
    _tag: "SchemaError",
  });

  expect(checks).toHaveLength(REPEATED_CHECK);

  expect(yield* artifactsOf("development")).toHaveLength(1);

  expect(yield* artifactsOf("testing")).toEqual([]);

  expect(yield* artifactsHolding(EXCESS)).toEqual([]);
});

/** Let the repeated check report one property more than a result has. */
const excessField = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const checked = observeChecks(world.installation, {
    at: REPEATED_CHECK,
    answer: rewritingEntries({
      note: EXCESS,
    }),
  });

  const failed = yield* Effect.flip(acceptRoute(checked.installation, world.steps));

  yield* expectNeverStored(failed, checked.judged);

  expectNothingDelivered(world.site);
});

/** Make the approver the reviewer too, in the accounts and in the storing tools. */
function reviewedByApprover(installation: Installation, sql: SqlClient.SqlClient): Installation {
  const accounts = {
    ...installation.accounts,
    reviewerId: installation.accounts.approverId,
  };

  return {
    ...installation,
    accounts,
    harness: {
      ...installation.harness,
      operations: {
        ...toolsOf(installation),
        registry: storingRegistry(accounts, sql),
      },
    },
  };
}

/** Require a delivered commit whose review, the last reference, the approver owns. */
function expectReviewOfApprover(
  outcome: Integrated | Rejected,
  { accounts }: Installation,
  { git }: Site,
) {
  const { references, receipt } = requireIntegrated(outcome);

  expect(references.at(-1)?.ownerId).toBe(accounts.approverId);

  expect(git("rev-parse", layout.target)).toBe(receipt.revision);
}

/** Take a route with one account as reviewer and approver. */
const oneJudgingAccount = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const sql = yield* SqlClient.SqlClient;

  const installation = reviewedByApprover(world.installation, sql);

  const outcome = yield* acceptRoute(installation, world.steps);

  expectReviewOfApprover(outcome, installation, world.site);
});

/** Require the stop and a request that the ledger then has as rejected. */
function expectRecordedRefusal(
  stopped: unknown,
  history: Effect.Success<ReturnType<typeof auditedApproval>>,
) {
  expectStopped(stopped, "approval", "NotAccepted");

  expect(history).toMatchObject([
    {
      event: "request",
      result: "pending",
    },
    {
      event: "reject",
      result: "rejected",
    },
  ]);
}

/** Let the approver refuse the write and require that the ledger says so. */
const recordedRefusal = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const observed = observeSteps(refuseDelivery(world.steps));

  const stopped = yield* Effect.flip(acceptRoute(world.installation, observed.steps));

  const scope = requireFirst(observed.asked, "a question to the approver");

  expectRecordedRefusal(stopped, yield* auditedApproval(scope));
});

/** Inject a loss at one moment of the review stage. */
type LossInjection = (
  world: World,
  steps: Steps,
  loss: Effect.Effect<void>,
) => Pick<World, "installation" | "steps">;

/** Lose the text while the reviewer reads the change. */
const whileReviewing: LossInjection = ({ installation }, steps, loss) => ({
  installation,
  steps: {
    ...steps,

    /** Lose the text, then let the reviewer judge the change. */
    review: async (change) => {
      await Effect.runPromise(loss);

      return steps.review(change);
    },
  },
});

/** Lose the text at the tool call that stores the answer, after its execution has started. */
const whileStoringReview: LossInjection = ({ installation }, steps, loss) => {
  const operations = toolsOf(installation);

  let due = false;

  /** Lose the text before the first tool call that follows the answer of the reviewer. */
  const authorize: typeof operations.authorize = (...args) => {
    const allowed = operations.authorize(...args);
    if (!due) {
      return allowed;
    }

    due = false;

    return Effect.andThen(loss, allowed);
  };

  return {
    installation: {
      ...installation,
      harness: {
        ...installation.harness,
        operations: {
          ...operations,
          authorize,
        },
      },
    },
    steps: {
      ...steps,

      /** Make the loss due, then let the reviewer judge the change. */
      review: (change) => {
        due = true;

        return steps.review(change);
      },
    },
  };
};

/** Name the two moments in which the engineering plan gets lost. */
const lossMoments: {
  /** Complete the title of the case. */
  readonly name: string;

  /** Supply the injection. */
  readonly moment: LossInjection;

  /** Count the reviews that are stored in spite of the loss. */
  readonly reviews: number;
}[] = [
  {
    name: "while the reviewer works",
    moment: whileReviewing,
    reviews: 0,
  },
  {
    name: "while the review is stored",
    moment: whileStoringReview,
    reviews: 1,
  },
];

/** Require missing evidence, no question to the approver and the reviews that the moment leaves. */
const expectLostEvidence = Effect.fn(function* (
  stopped: unknown,
  asked: Asked["asked"],
  reviews: number,
) {
  expect(stopped).toMatchObject({
    _tag: "EvidenceUnavailable",
  });

  expect(asked).toEqual([]);

  expect(yield* artifactsOf("review")).toHaveLength(reviews);
});

/** Lose evidence that is no stage artifact and require that the approver is never asked. */
const lostPlan = Effect.fn(function* (moment: LossInjection, reviews: number) {
  const world = yield* openAcceptance("terminal");

  const sql = yield* SqlClient.SqlClient;

  const observed = observeSteps(world.steps);

  const quoting = quotingSteps(observed.steps);

  /** Remove the text that the latest start quoted. */
  function removeQuotedText() {
    return loseText(quoting.digest());
  }

  // Deferred, because the digest of the plan exists only after the start.
  const loseQuotedPlan = Effect.suspend(removeQuotedText).pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
    Effect.orDie,
  );

  const { installation, steps } = moment(world, quoting.steps, loseQuotedPlan);

  const stopped = yield* Effect.flip(acceptRoute(installation, steps));

  yield* expectLostEvidence(stopped, observed.asked, reviews);

  expectNothingDelivered(world.site);
});

/**
 * Supply no tools from the first step of a harness on, like a host that was reconfigured after the
 * launch. The host then refuses the step, which keeps the harness open.
 */
function withoutToolsAfterLaunch(harness: HarnessHost): HarnessHost {
  const withdrawing: HarnessHost = {
    ...harness,

    /** Answer like the host, and drop the tools as soon as a step asks to advance. */
    allow(key, action) {
      if (action === "advance") {
        delete withdrawing.operations;
      }

      return harness.allow(key, action);
    },
  };

  return withdrawing;
}

/** Recognize the item that names an execution of a stage. */
function isHarness(item: Kept): item is Extract<
  Kept,
  {
    /** Select the harness. */
    readonly _tag: "Harness";
  }
> {
  return item._tag === "Harness";
}

/** Cancel the harness that the host kept, with nothing but its key. */
const cancelKept = Effect.fn(function* (host: HarnessHost, kept: readonly Kept[]) {
  const item = requireFirst(kept.filter(isHarness), "a kept harness");

  const before = yield* readHarness(host, item.key);

  const ticket = yield* cancelHarness(host, before.ticket);

  const after = yield* readHarness(host, ticket);

  return {
    before: before.status,
    after: after.status,
  };
});

/** Require that the host refused the step of the harness. */
function expectRefusedStep(stopped: unknown) {
  expect(stopped).toMatchObject({
    _tag: "HarnessBlocked",
    reason: "Denied",
  });
}

/** Require a harness that was open and that the cancellation stops. */
function expectCancelled({ before, after }: Effect.Success<ReturnType<typeof cancelKept>>) {
  expect(["active", "waiting"]).toContain(before);

  expect(["stopping", "cancelled"]).toContain(after);
}

/** Leave the harness of the first stage open, then cancel it. */
const openHarness = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const installation = {
    ...world.installation,
    harness: withoutToolsAfterLaunch(world.installation.harness),
  };

  const stopped = yield* Effect.flip(acceptRoute(installation, world.steps));

  expectRefusedStep(stopped);

  expectCancelled(yield* cancelKept(world.installation.harness, world.kept()));
});

postgresSuite("Guards of the final route", (fixture) => {
  const run = scenarioRunner(fixture);

  test(
    "a check that fails when it is repeated at the commit stops the testing stage",
    ({ signal }) =>
      run(
        stoppedAtTesting(
          rewritingEntries({
            check: "failed",
          }),
          "NotAccepted",
        ),
        signal,
      ),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a repeated check that changes the checkout stops the testing stage",
    ({ signal }) => run(stoppedAtTesting(editingAfterCheck, "WorkChanged"), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a passed check of unchanged work leaves nothing to commit",
    ({ signal }) => run(unchangedWork(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a rejected plan ends the run before any work",
    ({ signal }) => run(rejectedPlan(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a run that was stored with another plan text is never approved",
    ({ signal }) => run(anotherPlanText(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a run on another base than the plan is never approved",
    ({ signal }) => run(runOnAnotherBase(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "the key of a run is kept before a client starts it",
    ({ signal }) => run(unansweredStart(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test.for(approvalRecords)(
    "authority that ends before the $name is recorded stops the approval",
    {
      timeout: ROUTE_TIMEOUT_MS,
    },
    ({ revoking, questions }, { signal }) => run(revokedBeforeRecord(revoking, questions), signal),
  );

  test.for(misnamedAccounts)(
    "authority with another $name stops before the request",
    {
      timeout: ROUTE_TIMEOUT_MS,
    },
    ({ misname }, { signal }) => run(misnamedAuthority(misname), signal),
  );

  test.for(shownReferences)(
    "a client that shows other bytes of $name after the delivery fails the route",
    {
      timeout: ROUTE_TIMEOUT_MS,
    },
    ({ choose }, { signal }) => run(otherEvidence(choose), signal),
  );

  test(
    "an extra field of the repeated check is never stored",
    ({ signal }) => run(excessField(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "one account can review the change and approve its delivery",
    ({ signal }) => run(oneJudgingAccount(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "the ledger records a refused delivery as a refusal",
    ({ signal }) => run(recordedRefusal(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test.for(lossMoments)(
    "an engineering plan lost $name stops the route before the approver",
    {
      timeout: ROUTE_TIMEOUT_MS,
    },
    ({ moment, reviews }, { signal }) => run(lostPlan(moment, reviews), signal),
  );

  test(
    "a harness whose step is refused stays open, and its kept key cancels it",
    ({ signal }) => run(openHarness(), signal),
    ROUTE_TIMEOUT_MS,
  );
});
