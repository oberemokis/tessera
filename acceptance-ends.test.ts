/**
 * The ends of the final route. Most cases inject one fault through the installation, the steps, the
 * project or the scripted model, and require the exact end and no effect after it. The findings that
 * just fit and the corrected run are the passing sides. Two groups inject no such fault. In the cases
 * of `judgeDelivery` the test builds each report of the delivery itself and judges it for the approved
 * delivery of a real route. The case of the live rules only scripts the model and reads what OpenCode
 * answered.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Effect, Schedule, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import {
  acceptRoute,
  type Accounts,
  type ApprovedDelivery,
  type Change,
  type ClientStep,
  type Finding,
  inspectDelivery,
  type Installation,
  type Kept,
  type Steps,
  type StopReason,
} from "./acceptance.ts";
import {
  askForRemoval,
  expectNoSourceBranch,
  expectNothingDelivered,
  expectStopped,
  expectTargetUnmoved,
  failFirstCheck,
  liveRules,
  requireStop,
} from "./acceptance-checks-fixture.ts";
import { type DeliveryOutcome, judgeDelivery } from "./acceptance-delivery.ts";
import {
  connectSite,
  installSchema,
  layout,
  openAcceptance,
  openSite,
  type Site,
} from "./acceptance-fixture.ts";
import {
  artifactsOf,
  deliveryState,
  isDeliveryRecord,
  observeChecks,
  observeSteps,
  pending,
  readEvidence,
  reportOf,
  requireIntegrated,
  requireRejected,
  reservedDelivery,
  ROUTE_TIMEOUT_MS,
  scenarioRunner,
  type World,
  requireStart,
} from "./acceptance-scenario-fixture.ts";
import { checkoutsOf } from "./acceptance-site.ts";
import { OperationId } from "./core/vocabulary.ts";
import { readGuided } from "./guided.ts";
import { postgresSuite } from "./state/postgres-fixture.ts";

/** The input of a storing tool holds at most this many characters, see `ReviewAnswer`. */
const MAX_INPUT_LENGTH = 4096;

/** Give every finding but the last one a description of this length. */
const DESCRIPTION_LENGTH = 450;

/** Spread the text over this many findings, so that no single one is unusually long. */
const FINDING_COUNT = 6;

/** Ask this often whether OpenCode has answered a tool call. */
const ANSWER_POLL_MS = 100;

/** Take the delivery that a stop names. */
function requireDelivery(failure: unknown) {
  const { delivery } = requireStop(failure);

  if (!delivery) {
    throw Error("The stop names no delivery");
  }

  return delivery;
}

/** Describe the item by which the host keeps a delivery. */
type KeptDelivery = Extract<
  Kept,
  {
    /** Select the delivery. */
    readonly _tag: "Delivery";
  }
>;

/** Recognize a kept delivery. */
function isKeptDelivery(item: Kept): item is KeptDelivery {
  return item._tag === "Delivery";
}

/** Take the delivery that the host kept, which is all that is left after the program is lost. */
function requireKeptDelivery({ kept }: Pick<World, "kept">) {
  const item = kept().find(isKeptDelivery);

  if (!item) {
    throw Error("The host kept no delivery");
  }

  return item.delivery;
}

/** Require that the target branch holds the commit of the source branch and no other new one. */
function expectOneNewCommit({ git, base }: Pick<Site, "git" | "base">) {
  expect(git("rev-parse", layout.target)).toBe(git("rev-parse", layout.source));

  expect(git("rev-list", "--count", `${base}..${layout.target}`)).toBe("1");
}

/** Require the receipt of the commit that the source branch names. */
function expectReceipt(receipt: unknown, { git }: Pick<Site, "git">) {
  expect(receipt).toMatchObject({
    status: "integrated",
    revision: git("rev-parse", layout.source),
  });
}

/** Name every reason for which `integrate` can block a delivery. */
type BlockedReason = Extract<
  DeliveryOutcome,
  {
    /** Select the blocked delivery. */
    readonly status: "blocked";
  }
>["reason"];

/** Pair each reason with its stop. The type requires one row for every reason of the product. */
const blockedStops = {
  Target: {
    reason: "Target",
    stop: "NotAccepted",
  },
  Candidate: {
    reason: "Candidate",
    stop: "NotAccepted",
  },
  Conflict: {
    reason: "Conflict",
    stop: "NotAccepted",
  },
  Occupied: {
    reason: "Occupied",
    stop: "NotAccepted",
  },
  Specification: {
    reason: "Specification",
    stop: "NotAccepted",
  },
  Private: {
    reason: "Private",
    stop: "NotAccepted",
  },
  Changed: {
    reason: "Changed",
    stop: "WorkChanged",
  },
} as const satisfies {
  readonly [Reason in BlockedReason]: {
    /** Repeat the reason of the delivery. */
    readonly reason: Reason;

    /** Name the reason of the stop. */
    readonly stop: StopReason;
  };
};

/** Name one operation as `integrate` reports it. */
const operationId = S.decodeUnknownSync(OperationId)(`OP-${randomUUID()}`);

/** Report a blocked delivery of the approved commit. */
function blockedOutcome({ scope }: ApprovedDelivery, reason: BlockedReason): DeliveryOutcome {
  return {
    status: "blocked",
    reason,
    observed: scope.candidate,
    operationId,
  };
}

/** Report a delivery whose end is unknown. */
function uncertainOutcome({ scope }: ApprovedDelivery): DeliveryOutcome {
  return {
    status: "uncertain",
    observed: scope.candidate,
    operationId,
  };
}

/** Report a delivery of the approved commit. */
function integratedOutcome({ scope }: ApprovedDelivery): DeliveryOutcome {
  return {
    status: "integrated",
    revision: scope.candidate,
    observed: scope.candidate,
    operationId,
  };
}

/** Require the stop of a delivery, which holds the expected one. */
function expectDeliveryStop(stopped: unknown, delivery: ApprovedDelivery, reason: StopReason) {
  expectStopped(stopped, "delivery", reason);

  expect(requireDelivery(stopped)).toEqual(delivery);
}

/** Require that the judged report is the given one, unchanged. */
function expectReturnedOutcome(judged: unknown, outcome: DeliveryOutcome) {
  expect(judged).toBe(outcome);
}

/** Check out the target branch while the approver decides, which blocks the delivery. */
function occupyingTarget({ site, steps }: World): Steps {
  return {
    ...steps,

    /** Occupy the target branch, then let the approver answer. */
    approveDelivery: (scope) => {
      const checkout = join(dirname(site.directory), "occupied");

      site.git("worktree", "add", "--quiet", checkout, layout.target);

      return steps.approveDelivery(scope);
    },
  };
}

/** Obtain a real approved delivery from a route that stops before it moves the target branch. */
const blockedDelivery = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const stopped = yield* Effect.flip(acceptRoute(world.installation, occupyingTarget(world)));

  expectStopped(stopped, "delivery", "NotAccepted");

  expectTargetUnmoved(world.site);

  return requireDelivery(stopped);
});

/**
 * Make a value at the first request and give the same one to every later request.
 * @param make Makes the value under the signal of the first caller. It runs at most once, even if it
 * fails.
 * @returns A function that gives the one promise of the value.
 */
function once<A>(make: (signal: AbortSignal) => Promise<A>) {
  let made: Promise<A> | undefined;

  /** Make the value if nobody asked before. */
  function request(signal: AbortSignal) {
    made ??= make(signal);

    return made;
  }

  return request;
}

/** Recognize the reservation itself and not its receipt, whose name goes on with a dot. */
function isReservation(name: string) {
  return isDeliveryRecord(name) && !name.includes(".");
}

/** Name the place at which the product publishes the receipt of the reserved delivery. */
function receiptPlace(site: Pick<Site, "directory">) {
  const state = deliveryState(site);

  const name = readdirSync(state).find(isReservation);

  if (name === undefined) {
    throw Error("No delivery is reserved");
  }

  return join(state, `${name}.result`);
}

/**
 * Spoil the place of the receipt after the reservation and before the update of the target branch.
 * The program asks for the authority once more at this moment. The product first uses the place after
 * the update, see `reconcile` in `workspace/delivery.ts`.
 */
function spoilingReceipt({ installation, site }: World, spoil: (place: string) => void) {
  return {
    ...installation,

    /** Spoil the place as soon as it is known, then supply the usual authority. */
    facts(write) {
      if (reservedDelivery(site)) {
        spoil(receiptPlace(site));
      }

      return installation.facts(write);
    },
  } satisfies Installation;
}

/** Put a file where the product needs a directory, so that it cannot publish its receipt. */
function obstructReceipt(place: string) {
  writeFileSync(place, "");
}

/** Require a record of the delivery. Some case has to, see `reservedDelivery`. */
function expectReserved(site: Pick<Site, "directory">) {
  expect(reservedDelivery(site)).toBe(true);
}

/** Lose the answer after the target branch has moved, then inspect the kept delivery. */
const unstoredReceipt = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const installation = spoilingReceipt(world, obstructReceipt);

  const stopped = yield* Effect.flip(acceptRoute(installation, world.steps));

  expectDeliveryStop(stopped, requireKeptDelivery(world), "Uncertain");

  expectReserved(world.site);

  expectOneNewCommit(world.site);

  rmSync(receiptPlace(world.site));

  const receipt = yield* inspectDelivery(world.installation, requireKeptDelivery(world));

  expectReceipt(receipt, world.site);

  expectOneNewCommit(world.site);
});

/** Publish the receipt of another writer in place of the one that the product will publish. */
function forgeReceipt(place: string) {
  mkdirSync(place, {
    recursive: true,
  });

  const receipt = {
    nonce: "foreign",
    outcome: {
      status: "integrated",
    },
  };

  writeFileSync(join(place, "receipt"), JSON.stringify(receipt));
}

/** Leave a receipt that contradicts the delivery, and require the same stop at each inspection. */
const contradictingReceipt = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const installation = spoilingReceipt(world, forgeReceipt);

  const stopped = yield* Effect.flip(acceptRoute(installation, world.steps));

  const delivery = requireKeptDelivery(world);

  expectDeliveryStop(stopped, delivery, "Uncertain");

  expectOneNewCommit(world.site);

  const repeated = yield* Effect.flip(inspectDelivery(world.installation, delivery));

  expectDeliveryStop(repeated, delivery, "Uncertain");

  expectOneNewCommit(world.site);
});

/** Let the host keep the delivery and then not answer, so that the route waits before it delivers. */
function holdingAfterKeep({ installation }: Pick<World, "installation">) {
  const handedOver = pending();

  const holding: Installation = {
    ...installation,

    /** Keep the item. After the delivery, report it and never answer. */
    keep: async (item) => {
      await installation.keep(item);

      if (item._tag === "Delivery") {
        handedOver.settle();

        await pending().done;
      }
    },
  };

  /** Wait until the host has the delivery. */
  function awaitDelivery() {
    return handedOver.done;
  }

  return {
    installation: holding,
    awaitDelivery,
  };
}

/** Interrupt the route before its delivery began, then deliver from what the host kept. */
const interruptedBeforeDelivery = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const holding = holdingAfterKeep(world);

  const route = acceptRoute(holding.installation, world.steps);

  // The race interrupts the route, which waits for its host, as soon as the host has the delivery.
  yield* Effect.raceFirst(route, Effect.promise(holding.awaitDelivery));

  expectNothingDelivered(world.site);

  const receipt = yield* inspectDelivery(world.installation, requireKeptDelivery(world));

  expectReceipt(receipt, world.site);

  expectOneNewCommit(world.site);
});

/** Refuse every reading of the evidence, and count the readings. */
function refusingReads({ steps }: Pick<World, "steps">) {
  const failure = Error("The client lost its connection");

  let reads = 0;

  const refusing: Steps = {
    ...steps,

    /** Count the reading and refuse it. */
    read: () => {
      reads += 1;

      return Promise.reject(failure);
    },
  };

  return {
    steps: refusing,
    failure,

    /** Count the readings so far. */
    reads: () => reads,
  };
}

/** Require a stop at the evidence that names the delivery and keeps the failure of the client. */
function expectUnreadEvidence(stopped: unknown, delivery: ApprovedDelivery, failure: Error) {
  expectStopped(stopped, "evidence", "NotAccepted");

  expect(requireDelivery(stopped)).toEqual(delivery);

  expect(requireStop(stopped).cause).toBe(failure);
}

/** Require exactly one reading. */
function expectOneReading(reads: number) {
  expect(reads).toBe(1);
}

/** Fail the first reading of the evidence, which follows the delivery. */
const unreadableEvidence = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const refusing = refusingReads(world);

  const stopped = yield* Effect.flip(acceptRoute(world.installation, refusing.steps));

  expectUnreadEvidence(stopped, requireKeptDelivery(world), refusing.failure);

  expectOneReading(refusing.reads());

  expectOneNewCommit(world.site);
});

/** Read the stored run that the client steps started. */
const storedRun = Effect.fn(function* (
  { accounts, guided }: Installation,
  taken: readonly ClientStep[],
) {
  const { runId, executionId } = requireStart(taken);

  return yield* readGuided(guided, {
    projectId: accounts.projectId,
    runId,
    executionId,
  });
});

/** Pause as the operator inside the approving step, before the route takes its first step. */
function pausingAtApproval({ steps, control }: World): Steps {
  return {
    ...steps,

    /** Take the step, and pause the run right after its approval. */
    client: async (step) => {
      await steps.client(step);

      if (step._tag === "Approve") {
        await Effect.runPromise(control("pause", step));
      }
    },
  };
}

/** Require a run that is still paused. */
function expectPaused({ progress }: Effect.Success<ReturnType<typeof storedRun>>) {
  expect(progress._tag).toBe("paused");
}

/** Require that no agent worked, nothing was committed or reviewed and nothing was delivered. */
function expectNoWork(
  { agentRequests, site }: World,
  { reviewed }: ReturnType<typeof observeSteps>,
) {
  expect(agentRequests()).toBe(0);

  expectNoSourceBranch(site);

  expect(reviewed).toEqual([]);

  expectTargetUnmoved(site);
}

/** Let the run wait for a person and require that the route does not take it for ended. */
const waitingRun = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const observed = observeSteps(pausingAtApproval(world));

  const stopped = yield* Effect.flip(acceptRoute(world.installation, observed.steps));

  expectStopped(stopped, "run", "StillActive");

  expectPaused(yield* storedRun(world.installation, observed.taken));

  expectNoWork(world, observed);
});

/** Require three checks: two of the run, then the one that the route repeats at the commit. */
function expectThreeChecks(checks: number) {
  expect(checks).toBe(3);
}

/** Require the corrected bytes on the target branch, with one commit. */
function expectCorrectedDelivery(site: Site) {
  expectOneNewCommit(site);

  expect(site.git("show", `${layout.target}:${layout.tracked}`)).toBe("approved");
}

/** Require that the stored report is the one of the second check. */
function expectLaterReport(
  text: string,
  second: ReturnType<typeof observeChecks>["judged"][number] | undefined,
) {
  expect(JSON.parse(text)).toMatchObject({
    candidate: second?.candidate,
    trial: second?.trial,
    entries: [
      {
        check: "passed",
      },
    ],
  });
}

/** Fail the first check for a real reason and require the delivery of the correction. */
const correctedRun = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const corrected = failFirstCheck(world);

  const recorded = observeChecks(corrected.installation);

  const observed = observeSteps(corrected.steps);

  const outcome = requireIntegrated(yield* acceptRoute(recorded.installation, observed.steps));

  expectThreeChecks(corrected.checks());

  expectCorrectedDelivery(world.site);

  const run = yield* storedRun(world.installation, observed.taken);

  const report = {
    ownerId: world.installation.accounts.operatorId,
    digest: reportOf(run),
  };

  expect(outcome.references).toContainEqual(report);

  const [, second] = recorded.judged;

  expectLaterReport(yield* readEvidence(world.steps, report), second);
});

/** Describe one finding with a description of this length. */
function findingOf(length: number): Finding {
  return {
    description: "x".repeat(length),
    evidence: layout.tracked,
    blocking: false,
  };
}

/**
 * Measure the input of the storing tool for a refusing review. The added finding repeats what
 * `obtainReview` in `acceptance-stages.ts` writes. The digest of the candidate inputs is not visible
 * to a reviewer, so another one of the same length stands for it.
 */
function inputLength(accounts: Accounts, change: Change, findings: readonly Finding[]) {
  const judgedChange = {
    description: "The reviewer judged the change with this SHA-256 digest.",
    evidence: change.digest,
    blocking: false,
  };

  const review = {
    _tag: "review",
    candidate: {
      project: accounts.projectId,
      revision: change.commit,
      inputs: "0".repeat(64),
    },
    role: "code",
    decision: "reject",
    ownerId: accounts.reviewerId,
    findings: [...findings, judgedChange],
  };

  return JSON.stringify({
    content: JSON.stringify(review),
  }).length;
}

/** Describe one of the findings that have the same length. */
function equalLengthFinding() {
  return findingOf(DESCRIPTION_LENGTH);
}

/** List findings that fill the input of the storing tool, plus `excess` characters. */
function fillingFindings(accounts: Accounts, change: Change, excess: number) {
  /** Give the last finding its own length. */
  function endingWith(last: number) {
    const shared = Array.from(
      {
        length: FINDING_COUNT - 1,
      },
      equalLengthFinding,
    );

    return [...shared, findingOf(last)];
  }

  const shortest = inputLength(accounts, change, endingWith(DESCRIPTION_LENGTH));

  return endingWith(DESCRIPTION_LENGTH + MAX_INPUT_LENGTH - shortest + excess);
}

/** Refuse the change with findings that exceed the limit by `excess` characters. */
function answerWithFindings({ installation, answerReview }: World, excess: number) {
  let given: Finding[] = [];

  answerReview(
    /** Fill the input for this change, and remember what was given. */
    function refuseWithFindings(change) {
      given = fillingFindings(installation.accounts, change, excess);

      return {
        digest: change.digest,
        decision: "reject",
        findings: given,
      };
    },
  );

  /** List the findings of the last answer, which are none before it. */
  function givenFindings() {
    return given;
  }

  return givenFindings;
}

/**
 * Count the stored artifacts and the executions that belong to the review. No public function lists
 * the artifacts or the executions of one stage, so this reads their tables.
 */
const storedReview = Effect.fn(function* () {
  const sql = yield* SqlClient.SqlClient;

  const artifacts = yield* artifactsOf("review");

  const executions = yield* sql`select execution_id from tessera_harness
    where position('acceptance-review' in definition) > 0`;

  return {
    artifacts: artifacts.length,
    executions: executions.length,
  };
});

/** Require this many artifacts of the review, and as many executions. */
function expectStoredReview(found: Effect.Success<ReturnType<typeof storedReview>>, count: number) {
  expect(found).toEqual({
    artifacts: count,
    executions: count,
  });
}

/** Require a stored input of exactly the limit, which holds every given finding. */
function expectFullInput(text: string, given: readonly Finding[]) {
  const input = JSON.stringify({
    content: text,
  });

  expect(input).toHaveLength(MAX_INPUT_LENGTH);

  expect(JSON.parse(text)).toMatchObject({
    findings: [...given, expect.anything()],
  });
}

/** Store the longest findings that the input of the storing tool holds. */
const longestFindings = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const given = answerWithFindings(world, 0);

  const outcome = requireRejected(yield* acceptRoute(world.installation, world.steps));

  expectFullInput(yield* readEvidence(world.steps, outcome.reference), given());

  // `overlongFindings` requires neither of these, so this shows that both are found.
  expectStoredReview(yield* storedReview(), 1);

  expectTargetUnmoved(world.site);
});

/** Require that the approver was never asked and that the target branch did not move. */
function expectUnasked({ asked }: ReturnType<typeof observeSteps>, site: Site) {
  expect(asked).toEqual([]);

  expectTargetUnmoved(site);
}

/** Exceed the limit by one character and require that nothing of the review is stored. */
const overlongFindings = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  answerWithFindings(world, 1);

  const observed = observeSteps(world.steps);

  const stopped = yield* Effect.flip(acceptRoute(world.installation, observed.steps));

  expectStopped(stopped, "review", "NotAccepted");

  expectStoredReview(yield* storedReview(), 0);

  expectUnasked(observed, world.site);
});

/** Recognize that OpenCode has answered at least one call. */
function isAnswered(answers: readonly unknown[]) {
  return answers.length > 0;
}

/** Require that OpenCode denied the removal and that the checkout is still there. */
function expectRemovalDenied(
  { answers, checkout }: ReturnType<typeof askForRemoval>,
  site: Parameters<typeof checkoutsOf>[0],
) {
  // Only the removal is denied. The usual write of the agent would be answered with a success.
  expect(answers().at(0)).toEqual(expect.stringContaining('"type":"permission.rejected"'));

  expect(checkoutsOf(site)).toContain(checkout);

  expect(existsSync(checkout)).toBe(true);
}

/** Let the agent of a route ask for the removal of a checkout under the rules of a live run. */
const removalUnderLiveRules = Effect.fn(function* () {
  yield* installSchema;

  const site = yield* openSite(liveRules);

  const removal = askForRemoval(site);

  const { installation, steps } = yield* connectSite(site, "terminal");

  const answered = Effect.sync(removal.answers).pipe(
    Effect.repeat({
      until: isAnswered,
      schedule: Schedule.spaced(ANSWER_POLL_MS),
    }),
  );

  // The route goes on after the answer, and nothing that follows it belongs to this case.
  yield* Effect.raceFirst(Effect.exit(acceptRoute(installation, steps)), answered);

  expectRemovalDenied(removal, site);
});

postgresSuite("Ends of the final route", (fixture) => {
  const run = scenarioRunner(fixture);

  /** Run the route whose delivery is blocked, and take its approved delivery. */
  function deliverBlocked(signal: AbortSignal) {
    return run(blockedDelivery(), signal);
  }

  // `judgeDelivery` is pure, so all its cases judge the delivery of one real route. A delivery that
  // the test builds would need a whole engineering snapshot.
  const approved = once(deliverBlocked);

  test.for(Object.values(blockedStops))(
    "a delivery blocked by $reason stops as $stop",
    {
      timeout: ROUTE_TIMEOUT_MS,
    },
    async ({ reason, stop }, { signal }) => {
      const delivery = await approved(signal);

      const judged = judgeDelivery(blockedOutcome(delivery, reason), delivery);

      expectDeliveryStop(judged, delivery, stop);
    },
  );

  test(
    "an uncertain delivery stops as Uncertain",
    async ({ signal }) => {
      const delivery = await approved(signal);

      const judged = judgeDelivery(uncertainOutcome(delivery), delivery);

      expectDeliveryStop(judged, delivery, "Uncertain");
    },
    ROUTE_TIMEOUT_MS,
  );

  test(
    "an integrated delivery is returned as it was reported",
    async ({ signal }) => {
      const delivery = await approved(signal);

      const outcome = integratedOutcome(delivery);

      expectReturnedOutcome(judgeDelivery(outcome, delivery), outcome);
    },
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a receipt that cannot be stored after the update leaves the delivery uncertain until it is inspected",
    ({ signal }) => run(unstoredReceipt(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a receipt of another writer leaves the delivery uncertain at every inspection",
    ({ signal }) => run(contradictingReceipt(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a route that is interrupted before its delivery leaves the host enough to deliver",
    ({ signal }) => run(interruptedBeforeDelivery(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "evidence that cannot be read after the delivery stops the route with its cause",
    ({ signal }) => run(unreadableEvidence(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a run that waits for a person is no ended run",
    ({ signal }) => run(waitingRun(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a failed check and its correction deliver the corrected bytes with the later report",
    ({ signal }) => run(correctedRun(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "findings that fill the input of the storing tool are stored",
    ({ signal }) => run(longestFindings(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "findings one character beyond the limit stop the review and store nothing of it",
    ({ signal }) => run(overlongFindings(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "the rules of a live run keep a checkout that the agent asks to remove",
    ({ signal }) => run(removalUnderLiveRules(), signal),
    ROUTE_TIMEOUT_MS,
  );
});
