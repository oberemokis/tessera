/**
 * Guards of the host program about authority: the terms under which a delivery is requested,
 * answered and used, and the evidence that it needs. Most cases inject a fault through the
 * installation, the steps or a switch of the fixtures, and require the exact stop. Two let the
 * reviewer refuse the change, which ends the route as `Rejected`, and one reads the ledger at the
 * question to the approver, who then refuses.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Fiber, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import {
  acceptRoute,
  type ApprovedDelivery,
  type Change,
  type DeliveryScope,
  type Finding,
  inspectDelivery,
  type Installation,
  type Integrated,
  type Kept,
  type Rejected,
  type ReviewAnswer,
  type Steps,
} from "./acceptance.ts";
import {
  auditedApproval,
  editTrackedFile,
  expectNoRequest,
  expectNothingDelivered,
  expectStopped,
  expectTargetUnmoved,
  loseArtifact,
  replacingFacts,
  revocable,
} from "./acceptance-checks-fixture.ts";
import { layout, openAcceptance, type Site } from "./acceptance-fixture.ts";
import {
  artifactsOf,
  observeSteps,
  pending,
  readEvidence,
  requireFirst,
  requireRejected,
  reservedDelivery,
  ROUTE_TIMEOUT_MS,
  scenarioRunner,
  type World,
} from "./acceptance-scenario-fixture.ts";
import { isolatedCheckout, trackedContent } from "./acceptance-site.ts";
import { Start } from "./api/operations.ts";
import { waitForQuery } from "./local-api-fixture.ts";
import type { Facts } from "./policies/approval.ts";
import { postgresSuite } from "./state/postgres-fixture.ts";
import { StageArtifact } from "./workflows/artifacts.ts";

/**
 * After the question to the approver the route reads the facts to record the answer, and then to
 * inspect the delivery. The read after these two belongs to the dispatch.
 */
const INSPECTION_READ = 2;

const decodeStoredArtifact = S.decodeUnknownSync(S.fromJsonString(StageArtifact));

const decodeActor = S.decodeUnknownSync(Start.fields.actorId);

/** Report one finding that blocks the change. */
const blockingFinding: Finding = {
  description: "The change lacks a test.",
  evidence: "The reviewer read the whole diff.",
  blocking: true,
};

/** Require a review of the reviewer that approves the change and holds the blocking finding. */
function expectBlockedReview(
  { reference }: ReturnType<typeof requireRejected>,
  text: string,
  { reviewerId }: Installation["accounts"],
) {
  expect(reference.ownerId).toBe(reviewerId);

  expect(decodeStoredArtifact(text)).toMatchObject({
    _tag: "review",
    decision: "approve",
    findings: expect.arrayContaining([blockingFinding]),
  });
}

/** Require that the approver was never asked and that nothing was delivered. */
function expectNeverAsked(asked: readonly DeliveryScope[], site: Site) {
  expect(asked).toEqual([]);

  expectNothingDelivered(site);
}

/** Approve the change and report one finding that blocks it. */
const blockingReview = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  world.answerReview(
    /** Approve the change and attach the finding. */
    function approveWithBlockingFinding({ digest }) {
      return {
        digest,
        decision: "approve",
        findings: [blockingFinding],
      };
    },
  );

  const observed = observeSteps(world.steps);

  const outcome = requireRejected(yield* acceptRoute(world.installation, observed.steps));

  const text = yield* readEvidence(world.steps, outcome.reference);

  expectBlockedReview(outcome, text, world.installation.accounts);

  expectNeverAsked(observed.asked, world.site);
});

/** Refuse the change without a finding. */
function rejectChange({ digest }: Change): ReviewAnswer {
  return {
    digest,
    decision: "reject",
    findings: [],
  };
}

/** Require a refused change, from a run whose checkout lost the checked content. */
function expectRefusalOverChange(outcome: Integrated | Rejected, checkoutContent: string) {
  expect(outcome._tag).toBe("Rejected");

  expect(checkoutContent).toBe(trackedContent.edited);
}

/** Refuse the change and edit the checkout of the run during the same review. */
const refusedAndChanged = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  world.answerReview(rejectChange);

  world.editDuringReview(editTrackedFile);

  const outcome = yield* acceptRoute(world.installation, world.steps);

  const tracked = join(isolatedCheckout(world.site), layout.tracked);

  expectRefusalOverChange(outcome, readFileSync(tracked, "utf8"));

  expectNothingDelivered(world.site);
});

/** Read what the ledger holds about the approval of one scope. */
const readLedger = Effect.fn(function* (scope: DeliveryScope) {
  const { projectId, approvalId } = scope;

  const sql = yield* SqlClient.SqlClient;

  const history = yield* auditedApproval(scope);

  // The history names no terms, and no public function reads the recorded scope.
  const recorded = yield* sql`select scope from tessera_approvals
    where project_id=${projectId} and approval_id=${approvalId}`;

  return {
    history,
    recorded,
  };
});

/** Receive what the ledger holds about one approval. */
type Ledger = Effect.Success<ReturnType<typeof readLedger>>;

/** Require a pending request of exactly this scope, and no later event. */
function expectPendingRequest({ history, recorded }: Ledger, scope: DeliveryScope) {
  expect(history).toMatchObject([
    {
      approval_id: scope.approvalId,
      event: "request",
      result: "pending",
    },
  ]);

  expect(recorded).toEqual([
    {
      scope,
    },
  ]);
}

/** Read the ledger inside the question to the approver, then refuse, which ends the route early. */
const requestBeforeQuestion = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const sql = yield* SqlClient.SqlClient;

  const ledgers: Ledger[] = [];

  const reading: Steps = {
    ...world.steps,

    /** Keep what the ledger holds at this moment. */
    approveDelivery: async (scope) => {
      const read = readLedger(scope).pipe(Effect.provideService(SqlClient.SqlClient, sql));

      ledgers.push(await Effect.runPromise(read));

      return "reject";
    },
  };

  const observed = observeSteps(reading);

  const stopped = yield* Effect.flip(acceptRoute(world.installation, observed.steps));

  expectStopped(stopped, "approval", "NotAccepted");

  expectPendingRequest(
    requireFirst(ledgers, "a reading of the ledger"),
    requireFirst(observed.asked, "a question to the approver"),
  );
});

/** Answer for another write than the route asks about. */
type Renaming = (facts: Facts) => Facts;

/** Name another commit in the live terms. */
const namingOtherCandidate: Renaming = (facts) => ({
  ...facts,
  live: {
    ...facts.live,
    candidate: "0".repeat(40),
  },
});

/** Name another target branch in the live terms. */
const namingOtherTarget: Renaming = (facts) => ({
  ...facts,
  live: {
    ...facts.live,
    target: "elsewhere",
  },
});

/** List the parts of a write that the facts can name wrongly. */
const otherWrites = [
  {
    name: "candidate",
    rename: namingOtherCandidate,
  },
  {
    name: "target",
    rename: namingOtherTarget,
  },
];

/** Let the facts name another write than the one that the route asks about. */
const factsOfAnotherWrite = Effect.fn(function* (rename: Renaming) {
  const world = yield* openAcceptance("terminal");

  const installation = replacingFacts(world.installation, rename);

  const observed = observeSteps(world.steps);

  const stopped = yield* Effect.flip(acceptRoute(installation, observed.steps));

  yield* expectNoRequest(stopped, observed.asked, "NotAccepted");

  expectNothingDelivered(world.site);
});

/** Name the terms that a case changes. */
type Terms = Parameters<World["changeTerms"]>[0];

/** Change the terms inside the question to the approver. */
function changingTerms(
  { steps, changeTerms }: World,
  next: Terms,
  from: Parameters<World["changeTerms"]>[1],
): Steps {
  return {
    ...steps,

    /** Change the terms, then let the approver answer. */
    approveDelivery: (scope) => {
      changeTerms(next, from);

      return steps.approveDelivery(scope);
    },
  };
}

/** Name each change of the terms that the approver does not see. */
const changedTerms: {
  /** Complete the title of the case. */
  readonly name: string;

  /** Supply the terms that count afterwards. */
  readonly next: Terms;
}[] = [
  {
    name: "policy",
    next: {
      policy: "v2",
    },
  },
  {
    name: "approver",
    next: {
      approverId: decodeActor("ACTOR-other"),
    },
  },
];

/** Require that the approver was asked exactly once. */
function expectOneQuestion(asked: readonly DeliveryScope[]) {
  expect(asked).toHaveLength(1);
}

/** Require a refused record of the answer after exactly one question. */
function expectRefusedAnswer(stopped: unknown, asked: readonly DeliveryScope[]) {
  expectStopped(stopped, "approval", "NotAccepted");

  expectOneQuestion(asked);
}

/** Change the terms before the answer is recorded. */
const termsChangedWhileDeciding = Effect.fn(function* (next: Terms) {
  const world = yield* openAcceptance("terminal");

  const observed = observeSteps(changingTerms(world, next, "answer"));

  const stopped = yield* Effect.flip(acceptRoute(world.installation, observed.steps));

  expectRefusedAnswer(stopped, observed.asked);

  expectNothingDelivered(world.site);
});

/** Require that the ledger refused the use of the approval. */
function expectDenied(stopped: unknown) {
  expect(stopped).toMatchObject({
    _tag: "DeliveryDenied",
  });
}

/** Change the terms after the answer is recorded and before the inspection uses the approval. */
const termsChangedBeforeUse = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const steps = changingTerms(
    world,
    {
      policy: "v2",
    },
    "firstUse",
  );

  const stopped = yield* Effect.flip(acceptRoute(world.installation, steps));

  expectDenied(stopped);

  expectNothingDelivered(world.site);
});

/** Act at one reading of the authority, counted from the question to the approver on. */
function atReadAfterQuestion(
  { installation, steps }: Pick<World, "installation" | "steps">,
  at: number,
  act: () => void,
) {
  let isAsked = false;
  let reads = 0;

  /** Count the readings after the question, act at the chosen one and keep the facts. */
  function countReading(facts: Facts) {
    reads += isAsked ? 1 : 0;

    if (reads === at) {
      act();
    }

    return facts;
  }

  const asking: Steps = {
    ...steps,

    /** Start the count, then let the approver answer. */
    approveDelivery: (scope) => {
      isAsked = true;

      return steps.approveDelivery(scope);
    },
  };

  return {
    installation: replacingFacts(installation, countReading),
    steps: asking,
  };
}

/** Tell when the route inspects the delivery, by the reads of the authority after the question. */
function signallingInspection(world: Pick<World, "installation" | "steps">) {
  const inspection = pending();

  return {
    ...atReadAfterQuestion(world, INSPECTION_READ, inspection.settle),
    inspected: inspection.done,
  };
}

/**
 * Hold the lock of one approval until the ledger waits for it, then act and release it. The key is
 * the one of `lock` in `state/postgres-approvals.ts`.
 */
const whileLedgerWaits = Effect.fn(function* (
  { projectId, approvalId }: DeliveryScope,
  act: () => void,
) {
  const sql = yield* SqlClient.SqlClient;

  const key = JSON.stringify([projectId, approvalId]);

  /** Keep the transaction open, and with it the lock, until the other one queues behind it. */
  function* holdLock() {
    yield* sql`select pg_advisory_xact_lock(hashtextextended(${key},0))`;

    yield* waitForQuery("blocked");

    act();
  }

  yield* sql.withTransaction(Effect.gen(holdLock));
});

/** Require a reserved operation whose dispatch did not move the target branch. */
function expectReservedUnmoved(site: Site) {
  expect(reservedDelivery(site)).toBe(true);

  expectTargetUnmoved(site);
}

/** End the access while the dispatch waits for the lock of its approval. */
const revokedWhileDispatchWaits = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const access = revocable(world);

  const inspecting = signallingInspection({
    installation: access.installation,
    steps: world.steps,
  });

  const observed = observeSteps(inspecting.steps);

  /** Wait until the route inspects the delivery. */
  function awaitInspection() {
    return inspecting.inspected;
  }

  /** Take the lock after the inspection, which is long before the dispatch asks. */
  const holdAfterInspection = Effect.fn(function* () {
    yield* Effect.promise(awaitInspection);

    const scope = requireFirst(observed.asked, "a question to the approver");

    yield* whileLedgerWaits(scope, access.revoke);
  });

  // The scope interrupts the holder, which releases the lock if an assertion fails first.
  const holder = yield* Effect.forkScoped(holdAfterInspection());

  const stopped = yield* Effect.flip(acceptRoute(inspecting.installation, observed.steps));

  expectDenied(stopped);

  yield* Fiber.join(holder);

  // The inspection passed and reserved the operation, so only the dispatch was refused.
  expectReservedUnmoved(world.site);
});

/** Report that the host cannot tell the authority of a delivery. */
const unresolvable = Error("The host cannot resolve the authority");

/** Fail a reading of the authority, which can only throw because it is synchronous. */
function cannotResolve(): never {
  throw unresolvable;
}

/** Require that the stop keeps what it replaces. */
function expectCause(stopped: unknown) {
  expect(stopped).toMatchObject({
    cause: expect.anything(),
  });
}

/** Let the first reading of the authority throw. */
const unresolvableAtRequest = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const installation = replacingFacts(world.installation, cannotResolve);

  const observed = observeSteps(world.steps);

  const stopped = yield* Effect.flip(acceptRoute(installation, observed.steps));

  yield* expectNoRequest(stopped, observed.asked, "NotAccepted");

  expectCause(stopped);

  expectNothingDelivered(world.site);
});

/** Require a typed failure. Every one of the route has a tag, and a thrown `Error` has none. */
function expectTypedFailure(failed: unknown) {
  expect(failed).toHaveProperty("_tag", expect.any(String));
}

/** Let the reading of the inspection throw while the route delivers. */
const unresolvableDuringDelivery = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const failing = atReadAfterQuestion(world, INSPECTION_READ, cannotResolve);

  const failed = yield* Effect.flip(acceptRoute(failing.installation, failing.steps));

  expectTypedFailure(failed);

  expectTargetUnmoved(world.site);
});

/** Let the host keep every item and then reject the delivery, so that the route never starts it. */
function rejectingKeptDelivery(installation: Installation): Installation {
  return {
    ...installation,

    /** Keep the item, then reject an approved delivery. */
    async keep(item) {
      await installation.keep(item);

      if (item._tag === "Delivery") {
        throw Error("The host ends the route before the delivery");
      }
    },
  };
}

/** Recognize the item that names an approved delivery. */
function isDelivery(item: Kept): item is Extract<
  Kept,
  {
    /** Select the delivery. */
    readonly _tag: "Delivery";
  }
> {
  return item._tag === "Delivery";
}

/** Require an end that nobody knows, which names the delivery and keeps a cause. */
function expectUnknownEnd(stopped: unknown, delivery: ApprovedDelivery) {
  expectStopped(stopped, "delivery", "Uncertain");

  expect(stopped).toMatchObject({
    delivery,
  });

  expectCause(stopped);
}

/** Inspect an approved delivery with an authority that throws. */
const unresolvableAtInspection = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  yield* Effect.flip(acceptRoute(rejectingKeptDelivery(world.installation), world.steps));

  const { delivery } = requireFirst(world.kept().filter(isDelivery), "a kept delivery");

  const installation = replacingFacts(world.installation, cannotResolve);

  const stopped = yield* Effect.flip(inspectDelivery(installation, delivery));

  expectUnknownEnd(stopped, delivery);

  expectTargetUnmoved(world.site);
});

/** Run one case on the database of the test. */
type Case = (run: ReturnType<typeof scenarioRunner>, signal: AbortSignal) => Promise<unknown>;

/** List the readings of the authority that can throw. */
const unresolvableReadings: {
  /** Complete the title of the case. */
  readonly name: string;

  /** Run the case. */
  readonly take: Case;
}[] = [
  {
    name: "before the request",
    take: (run, signal) => run(unresolvableAtRequest(), signal),
  },
  {
    name: "during the delivery",
    take: (run, signal) => run(unresolvableDuringDelivery(), signal),
  },
  {
    name: "during a later inspection",
    take: (run, signal) => run(unresolvableAtInspection(), signal),
  },
];

/** Require that the route could not read its evidence. */
function expectUnavailableEvidence(stopped: unknown) {
  expect(stopped).toMatchObject({
    _tag: "EvidenceUnavailable",
  });
}

/** Remove the text of one stage inside the question to the approver. */
const evidenceLostWhileDeciding = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const sql = yield* SqlClient.SqlClient;

  const loss = loseArtifact("development").pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
    Effect.orDie,
  );

  const losing: Steps = {
    ...world.steps,

    /** Lose the text, then let the approver answer. */
    approveDelivery: async (scope) => {
      await Effect.runPromise(loss);

      return world.steps.approveDelivery(scope);
    },
  };

  const observed = observeSteps(losing);

  const stopped = yield* Effect.flip(acceptRoute(world.installation, observed.steps));

  expectUnavailableEvidence(stopped);

  expectOneQuestion(observed.asked);

  expectNothingDelivered(world.site);
});

/**
 * Let the database remove the artifact of the development stage, with its readers and pins, in the
 * transaction that records the first accepted use of an approval. That use is the inspection, which
 * has read the evidence before. Every later use finds it gone.
 */
const loseAtFirstUse = Effect.fn(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`create function lose_development() returns trigger language plpgsql as $$
    begin
      delete from tessera_readers where digest in (select digest from tessera_artifacts
        where position(convert_to('"_tag":"development"', 'UTF8') in content) > 0);
      delete from tessera_evidence where digest in (select digest from tessera_artifacts
        where position(convert_to('"_tag":"development"', 'UTF8') in content) > 0);
      delete from tessera_artifacts
        where position(convert_to('"_tag":"development"', 'UTF8') in content) > 0;
      return null;
    end $$`;

  yield* sql`create trigger lose_development after insert on tessera_audit for each row
    when (new.event = 'retry' and new.result = 'valid') execute function lose_development()`;
});

/** Require that the trigger removed the artifact, which only an accepted use can do. */
const expectRemovedArtifact = Effect.fn(function* () {
  expect(yield* artifactsOf("development")).toEqual([]);
});

/** Lose the evidence after the inspection has read it and before the dispatch does. */
const evidenceLostBeforeDispatch = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  yield* loseAtFirstUse();

  const stopped = yield* Effect.flip(acceptRoute(world.installation, world.steps));

  expectUnavailableEvidence(stopped);

  yield* expectRemovedArtifact();

  // The inspection had passed, so the operation is reserved.
  expectReservedUnmoved(world.site);
});

postgresSuite("Authority of the final route", (fixture) => {
  const run = scenarioRunner(fixture);

  test(
    "a blocking finding refuses a change that the reviewer approves",
    ({ signal }) => run(blockingReview(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a refusal wins over a changed checkout",
    ({ signal }) => run(refusedAndChanged(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "the request stands in the ledger before the approver is asked",
    ({ signal }) => run(requestBeforeQuestion(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test.for(otherWrites)(
    "facts that name another $name stop the route before the request",
    {
      timeout: ROUTE_TIMEOUT_MS,
    },
    ({ rename }, { signal }) => run(factsOfAnotherWrite(rename), signal),
  );

  test.for(changedTerms)(
    "a change of the $name while the approver decides stops the approval",
    {
      timeout: ROUTE_TIMEOUT_MS,
    },
    ({ next }, { signal }) => run(termsChangedWhileDeciding(next), signal),
  );

  test.for(unresolvableReadings)(
    "authority that cannot be resolved $name ends in a typed failure",
    {
      timeout: ROUTE_TIMEOUT_MS,
    },
    async ({ take }, { signal }) => {
      await take(run, signal);
    },
  );

  test(
    "terms that change after the recorded approval refuse the delivery before its reservation",
    ({ signal }) => run(termsChangedBeforeUse(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "access that ends while the dispatch waits for the lock refuses the delivery",
    ({ signal }) => run(revokedWhileDispatchWaits(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "evidence lost while the approver decides stops the delivery before its reservation",
    ({ signal }) => run(evidenceLostWhileDeciding(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "evidence lost between the inspection and the dispatch leaves the target branch",
    ({ signal }) => run(evidenceLostBeforeDispatch(), signal),
    ROUTE_TIMEOUT_MS,
  );
});
