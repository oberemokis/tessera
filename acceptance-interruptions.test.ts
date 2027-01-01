/**
 * Interruptions of the final route: a host that cannot keep an item, a checkout that changes while
 * the route runs, and a paused run. Each case requires the exact stop and no effect after it. The
 * suite `acceptance.test.ts` holds the allowed path that all of them leave.
 */
import { Effect } from "effect";
import { expect, test } from "vitest";
import { type Installation, type Kept, type Steps, acceptRoute } from "./acceptance.ts";
import {
  editTrackedFile,
  expectNoSourceBranch,
  expectNothingDelivered,
  expectStopped,
  expectStoppedUnasked,
  expectTargetUnmoved,
  storedExecutions,
} from "./acceptance-checks-fixture.ts";
import { type Site, openAcceptance } from "./acceptance-fixture.ts";
import {
  observeSteps,
  requireStart,
  reservedDelivery,
  ROUTE_TIMEOUT_MS,
  scenarioRunner,
  sessionsOf,
  type World,
} from "./acceptance-scenario-fixture.ts";
import { isolatedCheckout } from "./acceptance-site.ts";
import { type FinishedRun, finishRun } from "./acceptance-work.ts";
import type { Ticket } from "./core/guided.ts";
import { postgresSuite } from "./state/postgres-fixture.ts";

/** One prompted session of a guided run reaches the model this often with the approved plan. */
const REQUESTS_OF_ONE_SESSION = 2;

/** Let the host fail to store the items of one kind and store every other one. */
function unableToKeep({ installation }: World, kind: Kept["_tag"], refusal: Error): Installation {
  return {
    ...installation,

    /** Reject the items of the chosen kind alone. */
    keep: (item) => (item._tag === kind ? Promise.reject(refusal) : installation.keep(item)),
  };
}

/** Keep what a route left after the host could not store an item. */
type EndedRoute = {
  /** Supply the project. */
  readonly site: World["site"];

  /** Supply what the route asked of clients, reviewer and approver. */
  readonly observed: ReturnType<typeof observeSteps>;

  /** List the started executions, with the one of the guided run. */
  readonly executions: readonly string[];

  /** Supply how the route ended. */
  readonly failure: unknown;

  /** Supply the failure of the host. */
  readonly refusal: Error;
};

/** Require that the route ended with the failure of the host and delivered nothing. */
function expectEndedAtKeep({ site, failure, refusal }: EndedRoute) {
  // Only the rejected item carries this failure, so the route had reached it.
  expect(failure).toMatchObject({
    cause: refusal,
  });

  expectNothingDelivered(site);
}

/** Require that no client was asked to start the run. */
function expectNoStart({ observed }: EndedRoute) {
  expect(observed.taken).toEqual([]);
}

/** Require that the checkout of the run got no commit and no source branch. */
function expectNoCommit({ git, base }: Pick<Site, "git" | "base">) {
  expect(git("-C", isolatedCheckout({ git }), "rev-parse", "HEAD")).toBe(base);

  expectNoSourceBranch({ git });
}

/** Require that the route did not commit after the checkout was not stored. */
function expectNoCommitOfRoute({ site }: EndedRoute) {
  expectNoCommit(site);
}

/** Require that only the execution of the guided run had started, and none for a harness. */
function expectNoExecution({ observed, executions }: EndedRoute) {
  expect(executions).toEqual([requireStart(observed.taken).executionId]);
}

/** Require that the approver had answered, so the route had reached the delivery. */
function expectAnsweredApprover({ observed }: EndedRoute) {
  expect(observed.asked).toHaveLength(1);
}

/** Name one kind of item that the host cannot store, with what else its case requires. */
type UnkeptItem = {
  /** Name the kind. */
  readonly kind: Kept["_tag"];

  /** Complete the title of the case. */
  readonly name: string;

  /** Judge how far the route went. */
  readonly expectBoundary: (ended: EndedRoute) => void;
};

/** Name each kind of item that the route hands to the host. */
const unkeptItems: UnkeptItem[] = [
  {
    kind: "Run",
    name: "the run ends the route before a client starts it",
    expectBoundary: expectNoStart,
  },
  {
    kind: "Checkout",
    name: "the checkout ends the route before its commit",
    expectBoundary: expectNoCommitOfRoute,
  },
  {
    kind: "Harness",
    name: "a harness ends the route before its execution",
    expectBoundary: expectNoExecution,
  },
  {
    kind: "Delivery",
    name: "the delivery ends the route before its reservation",
    expectBoundary: expectAnsweredApprover,
  },
];

/** Refuse to store one kind of item, which has to end the route before its next effect. */
const itemNotKept = Effect.fn(function* ({ kind, expectBoundary }: UnkeptItem) {
  const world = yield* openAcceptance("terminal");

  const refusal = Error(`The host cannot store the ${kind}`);

  const observed = observeSteps(world.steps);

  const installation = unableToKeep(world, kind, refusal);

  const failure = yield* Effect.flip(acceptRoute(installation, observed.steps));

  const ended = {
    site: world.site,
    observed,
    executions: yield* storedExecutions(),
    failure,
    refusal,
  };

  expectEndedAtKeep(ended);

  expectBoundary(ended);
});

/** Change the checked file while the reviewer reads the change. */
const editedDuringReview = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const observed = observeSteps(world.steps);

  world.editDuringReview(editTrackedFile);

  const stopped = yield* Effect.flip(acceptRoute(world.installation, observed.steps));

  // The route compares the checkout again before it asks the approver.
  expectStoppedUnasked(world, observed, stopped, {
    at: "approval",
    reason: "WorkChanged",
  });
});

/** Edit the leased checkout while the approver decides, then give the approval. */
function editingWhileDeciding({ site, steps }: World): Steps {
  return {
    ...steps,

    /** Edit the checkout of the run, then let the approver answer. */
    approveDelivery: (scope) => {
      editTrackedFile(isolatedCheckout(site));

      return steps.approveDelivery(scope);
    },
  };
}

/** Require that the delivery itself refused the edited checkout. */
function expectRefusedByDelivery({ site }: World, stopped: unknown) {
  expectStopped(stopped, "delivery", "WorkChanged");

  // The reservation shows that the approval passed and the delivery itself compared the checkout.
  expect(reservedDelivery(site)).toBe(true);

  expectTargetUnmoved(site);
}

/** Change the checked file after the last comparison of the route and before the delivery. */
const editedWhileDeciding = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const stopped = yield* Effect.flip(acceptRoute(world.installation, editingWhileDeciding(world)));

  expectRefusedByDelivery(world, stopped);
});

/** Require that the edited checkout got no commit and no source branch. */
function expectNothingCommitted(
  { site }: World,
  { asked }: ReturnType<typeof observeSteps>,
  stopped: unknown,
) {
  expectStopped(stopped, "commit", "WorkChanged");

  expectNoCommit(site);

  expect(asked).toEqual([]);

  expectTargetUnmoved(site);
}

/** Change the checked file after the run stored its end and before the route commits. */
const editedBeforeCommit = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const observed = observeSteps(world.steps);

  world.editBeforeCommit(editTrackedFile);

  const stopped = yield* Effect.flip(acceptRoute(world.installation, observed.steps));

  expectNothingCommitted(world, observed, stopped);
});

/** Pause as the operator inside the approving step, before the route takes its first step. */
function pausingAfterApproval({ steps, control }: World): Steps {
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

/** Keep what a paused run showed before and after its resume. */
type PausedRun = {
  /** Supply how the route ended. */
  readonly stopped: unknown;

  /** Count the model requests before the resume. */
  readonly requestsBefore: number;

  /** List the sessions before the resume. */
  readonly sessionsBefore: readonly unknown[];

  /** Supply the ticket of the resume. */
  readonly resumed: Ticket;

  /** Supply the run as it ended. */
  readonly finished: FinishedRun;

  /** Count the model requests at the end. */
  readonly requestsAfter: number;

  /** List the sessions at the end. */
  readonly sessionsAfter: readonly unknown[];
};

/** List the sessions that the service of the project holds. */
function listSessions({ site }: World) {
  /** Ask the service for its sessions. */
  function readSessions() {
    return sessionsOf(site.options);
  }

  return Effect.promise(readSessions);
}

/** Require no work while the run was paused and one prompted session after its resume. */
function expectWorkOnlyAfterResume({ site }: World, paused: PausedRun) {
  expectStopped(paused.stopped, "run", "StillActive");

  expect(paused.requestsBefore).toBe(0);

  // The count includes requests for a title, so only the service tells whether a session exists.
  expect(paused.sessionsBefore).toEqual([]);

  expect(paused.finished.ticket.cursor).toBeGreaterThan(paused.resumed.cursor);

  expect(paused.requestsAfter).toBe(REQUESTS_OF_ONE_SESSION);

  // The listing finds the session of the resumed run, so it looked in the right place before.
  expect(paused.sessionsAfter).toHaveLength(1);

  expectTargetUnmoved(site);
}

/** Pause the approved run, which stops the route without work, then resume it. */
const pausedBeforeWork = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const observed = observeSteps(pausingAfterApproval(world));

  const stopped = yield* Effect.flip(acceptRoute(world.installation, observed.steps));

  const requestsBefore = world.agentRequests();

  const sessionsBefore = yield* listSessions(world);

  const { ticket } = yield* world.control("resume", requireStart(observed.taken));

  // `finishRun` fails unless the run succeeded with checked work.
  const finished = yield* finishRun(world.installation, ticket);

  const sessionsAfter = yield* listSessions(world);

  expectWorkOnlyAfterResume(world, {
    stopped,
    requestsBefore,
    sessionsBefore,
    resumed: ticket,
    finished,
    requestsAfter: world.agentRequests(),
    sessionsAfter,
  });
});

postgresSuite("Interruptions of the final route", (fixture) => {
  const run = scenarioRunner(fixture);

  test.for(unkeptItems)(
    "a host that cannot store $name",
    {
      timeout: ROUTE_TIMEOUT_MS,
    },
    (item, { signal }) => run(itemNotKept(item), signal),
  );

  test(
    "a checkout edited during review is not delivered",
    ({ signal }) => run(editedDuringReview(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a checkout edited while the approver decides is not delivered",
    ({ signal }) => run(editedWhileDeciding(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a checkout edited after its check is not committed",
    ({ signal }) => run(editedBeforeCommit(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a run paused after approval works only once it is resumed",
    ({ signal }) => run(pausedBeforeWork(), signal),
    ROUTE_TIMEOUT_MS,
  );
});
