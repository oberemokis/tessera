import { it } from "@effect/vitest";
import { Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { expect, test } from "vitest";
import {
  LimitReached,
  type MeteredClient,
  requestMeter,
  SessionsUnreadable,
  TooFewRequestsLeft,
  turnLimit,
} from "./acceptance-live-meter.ts";

/** Allow this many model requests in the cases that do not name another limit. */
const LIMIT = 41;

/** Bound the pauses of the guard that one case can need. */
const MAX_PAUSES = 20;

/** Pair the limit of a run with the share of one turn. */
type TurnCase = {
  /** Count the model requests of the whole run. */
  readonly limit: number;

  /** Count the model requests of one turn. */
  readonly turn: number;
};

const turnCases: TurnCase[] = [
  {
    limit: 2,
    turn: 1,
  },
  {
    limit: 40,
    turn: 20,
  },
  {
    limit: 41,
    turn: 20,
  },
];

/** Expect this share of one turn. */
function expectTurn(observed: number, turn: number) {
  expect(observed).toBe(turn);
}

/** Check that one turn gets half of the limit, rounded down. */
function givesHalf({ limit, turn }: TurnCase) {
  expectTurn(turnLimit(limit), turn);
}

test.each(turnCases)("a run with a limit of $limit requests allows $turn in one turn", givesHalf);

/** Name the page of a list that is asked for. */
type PageQuery = Parameters<MeteredClient["session"]["list"]>[0];

/** Return one page. Like OpenCode it names a next page even after the last entry. */
function pageOf<A>(entries: readonly A[], { limit, cursor = "0" }: PageQuery) {
  const start = Number(cursor);

  const end = start + limit;

  return Promise.resolve({
    data: entries.slice(start, end),
    cursor: {
      next: String(end),
    },
  });
}

/** Write the messages of a session: one question, then one reply for each model request. */
function messagesOf(requests: number) {
  const reply = {
    type: "assistant",
  };

  return [
    {
      type: "user",
    },
    ...Array.from<typeof reply>({
      length: requests,
    }).fill(reply),
  ];
}

/** Describe one session by its ID alone. */
function toSession(id: string) {
  return {
    id,
  };
}

/** Play an OpenCode service whose sessions have sent these numbers of model requests. */
function controlledService(...requests: number[]) {
  const sessions = new Map<string, number>();

  /** Open one more session. */
  function open(count: number) {
    sessions.set(`session-${sessions.size + 1}`, count);
  }

  requests.forEach(open);

  const interrupted = new Set<string>();

  const client: MeteredClient = {
    session: {
      /** List the open sessions page by page. */
      list(query) {
        return pageOf(Array.from(sessions.keys(), toSession), query);
      },

      /** Note the session that was asked to stop. */
      interrupt({ sessionID }) {
        interrupted.add(sessionID);

        return Promise.resolve();
      },
    },
    message: {
      /** List the messages of one session page by page. */
      list(query) {
        return pageOf(messagesOf(sessions.get(query.sessionID) ?? 0), query);
      },
    },
  };

  return {
    client,
    open,

    /** Hold every session that was asked to stop. */
    interrupted,
  };
}

/** Do nothing, as a look without a script or a promise that never settles requires. */
function ignore() {
  return undefined;
}

/** Refuse the first looks of a service, and report the number of each look as it begins. */
function watchLooks(
  client: MeteredClient,
  refused: number,
  onLook: (look: number) => void = ignore,
) {
  let looks = 0;

  const watched: MeteredClient = {
    ...client,
    session: {
      ...client.session,

      /** Refuse the scripted looks. Each look begins with a request for the first page. */
      list(query, options) {
        if (query.cursor === undefined) {
          looks += 1;

          onLook(looks);
        }

        return looks <= refused
          ? Promise.reject(new Error("controlled outage"))
          : client.session.list(query, options);
      },
    },
  };

  /** Count the looks that have begun. */
  function begun() {
    return looks;
  }

  return {
    client: watched,
    begun,
  };
}

/** Resolve after one turn of the event loop, when every settled promise has been handled. */
function passOneTurn(resolve: () => void) {
  setImmediate(resolve);
}

/** Let the replies of the controlled service arrive before the clock moves. */
function settleReplies() {
  return new Promise<void>(passOneTurn);
}

/** Move the test clock one pause of the guard at a time until the program ends. */
function driveToEnd<A, E>(program: Effect.Effect<A, E>) {
  return Effect.gen(
    /** Start the program beside the clock and return its end. */
    function* advanceUntilDone() {
      const fiber = yield* Effect.forkChild(program);

      for (let pause = 0; pause < MAX_PAUSES && fiber.pollUnsafe() === undefined; pause += 1) {
        yield* Effect.promise(settleReplies);

        yield* TestClock.adjust("2 seconds");
      }

      return yield* Fiber.join(fiber);
    },
  );
}

/** Pair the looks that fail before the first successful one with their description. */
type HeldCase = {
  /** Describe the looks in the title of the case. */
  readonly situation: string;

  /** Count the refused looks. */
  readonly refused: number;
};

const heldCases: HeldCase[] = [
  {
    situation: "a look that succeeds",
    refused: 0,
  },
  {
    situation: "one failed look that recovers",
    refused: 1,
  },
];

/** Expect the work to keep its value and no session to be stopped. */
function expectUndisturbed(value: string, interrupted: ReadonlySet<string>) {
  expect(value).toBe("finished");

  // The cases of the reached limit show that the service notes every request to stop.
  expect(interrupted).toEqual(new Set());
}

/** Check that work below the limit ends by itself after the guard has finished a look. */
function returnsValueAfterLook({ refused }: HeldCase) {
  return Effect.gen(
    /** Hold the work until the look after the first successful one begins. */
    function* holdWorkUntilLooked() {
      const service = controlledService(LIMIT - 1);

      const held = Promise.withResolvers<string>();

      /** Release the work once the guard has looked again, so that it accepted the count. */
      function releaseAfterLook(look: number) {
        if (look === refused + 2) {
          held.resolve("finished");
        }
      }

      /** Wait for the release. */
      function awaitRelease() {
        return held.promise;
      }

      const { client } = watchLooks(service.client, refused, releaseAfterLook);

      const meter = requestMeter(client, LIMIT);

      const value = yield* driveToEnd(meter.bounded(Effect.promise(awaitRelease)));

      expectUndisturbed(value, service.interrupted);
    },
  );
}

it.effect.each(heldCases)(
  "work below the limit returns its value after $situation and interrupts nothing",
  returnsValueAfterLook,
);

/** Expect the limit although the work itself had succeeded. */
function expectOverruled(failure: unknown, hasSucceeded: boolean) {
  expect(hasSucceeded).toBe(true);

  expect(failure).toEqual(
    new LimitReached({
      used: LIMIT + 1,
    }),
  );
}

/** Check that a success which the interrupt itself releases does not hide the limit. */
function overrulesLateSuccess() {
  return Effect.gen(
    /** Keep the first interrupt pending, so that the work ends before the guard does. */
    function* releaseByInterrupt() {
      const service = controlledService(LIMIT + 1);

      const held = Promise.withResolvers<void>();

      let interrupts = 0;

      let hasSucceeded = false;

      const client: MeteredClient = {
        ...service.client,
        session: {
          ...service.client.session,

          /** Release the work, and never answer the first request. */
          interrupt(input, options) {
            interrupts += 1;

            held.resolve();

            return interrupts === 1
              ? new Promise<never>(ignore)
              : service.client.session.interrupt(input, options);
          },
        },
      };

      /** Wait for the release. */
      function awaitRelease() {
        return held.promise;
      }

      /** Note that the work ran to its successful end. */
      function noteSuccess() {
        hasSucceeded = true;
      }

      const work = Effect.andThen(Effect.promise(awaitRelease), Effect.sync(noteSuccess));

      const failure = yield* Effect.flip(requestMeter(client, LIMIT).bounded(work));

      expectOverruled(failure, hasSucceeded);
    },
  );
}

it.effect(
  "work that the interrupt releases and that succeeds above the limit ends with LimitReached",
  overrulesLateSuccess,
);

/** Expect the limit with this count and a request to stop both sessions. */
function expectStopped(failure: unknown, used: number, interrupted: ReadonlySet<string>) {
  expect(failure).toEqual(
    new LimitReached({
      used,
    }),
  );

  expect(interrupted).toEqual(new Set(["session-1", "session-2"]));
}

/** Pair the answer to a request to stop with its description. */
type InterruptCase = {
  /** Describe the answer in the title of the case. */
  readonly situation: string;

  /** Tell whether the service rejects every request to stop. */
  readonly isRefused: boolean;
};

const interruptCases: InterruptCase[] = [
  {
    situation: "an accepted interrupt",
    isRefused: false,
  },
  {
    situation: "a refused interrupt",
    isRefused: true,
  },
];

/** Check that the limit over all sessions ends the work, whatever the interrupt answers. */
async function stopsAtLimit({ isRefused }: InterruptCase) {
  const service = controlledService(LIMIT - 2, 2);

  const client: MeteredClient = {
    ...service.client,
    session: {
      ...service.client.session,

      /** Note the request, then answer it as the case says. */
      async interrupt(input, options) {
        await service.client.session.interrupt(input, options);

        if (isRefused) {
          throw new Error("controlled refusal");
        }
      },
    },
  };

  const meter = requestMeter(client, LIMIT);

  const failure = await Effect.runPromise(Effect.flip(meter.bounded(Effect.never)));

  expectStopped(failure, LIMIT, service.interrupted);
}

test.each(interruptCases)(
  "work ends with LimitReached once all sessions have used the limit, with $situation",
  stopsAtLimit,
);

/** Check that the guard also stops a session that appears while the work is being stopped. */
async function stopsLateSession() {
  const { client, interrupted, open } = controlledService(LIMIT);

  const meter = requestMeter(client, LIMIT);

  /** Open one more session while the work is being stopped. */
  function openOneMore() {
    return Effect.sync(openSession);
  }

  /** Open a session with one model request. */
  function openSession() {
    open(1);
  }

  const work = Effect.never.pipe(Effect.onInterrupt(openOneMore));

  const failure = await Effect.runPromise(Effect.flip(meter.bounded(work)));

  expectStopped(failure, LIMIT + 1, interrupted);
}

test("a session that the stopped work still opened is interrupted too", stopsLateSession);

/** Receive the meter of one case. */
type Meter = ReturnType<typeof requestMeter>;

/** Pair one guard of the meter with its description. */
type GuardCase = {
  /** Describe the guard in the title of the case. */
  readonly situation: string;

  /** Start the guard. */
  readonly guard: (meter: Meter) => Effect.Effect<unknown, unknown>;
};

/** Guard work that never ends by itself. */
function guardEndlessWork({ bounded }: Meter) {
  return bounded(Effect.never);
}

/** Ask whether the study may begin. */
function guardStudy({ requireOneTurnLeft }: Meter) {
  return requireOneTurnLeft;
}

const guardCases: GuardCase[] = [
  {
    situation: "work under the guard",
    guard: guardEndlessWork,
  },
  {
    situation: "the check before the study",
    guard: guardStudy,
  },
];

/** Expect that nobody could read the sessions. */
function expectUnreadable(failure: unknown) {
  expect(failure).toEqual(new SessionsUnreadable());
}

/** Expect the report of unreadable sessions after the first look and four retries. */
function expectGivenUp(failure: unknown, looks: number) {
  expectUnreadable(failure);

  expect(looks).toBe(5);
}

/** Check that a guard which cannot see the sessions gives up only after its retries. */
function givesUpAfterRetries({ guard }: GuardCase) {
  return Effect.gen(
    /** Refuse every look and move the clock until the guard ends. */
    function* refuseEveryLook() {
      const service = controlledService(1);

      const { client, begun } = watchLooks(service.client, Number.POSITIVE_INFINITY);

      const failure = yield* driveToEnd(Effect.flip(guard(requestMeter(client, LIMIT))));

      expectGivenUp(failure, begun());
    },
  );
}

it.effect.each(guardCases)(
  "$situation fails with SessionsUnreadable after the retries",
  givesUpAfterRetries,
);

/** Expect the returned count and the total of the meter to hold every request. */
function expectCount(count: number, total: number, requests: number) {
  expect(count).toBe(requests);

  expect(total).toBe(requests);
}

/** Check a count that needs several pages of sessions and of messages. */
async function countsEveryPage() {
  const perSession = 120;

  const sessions = 60;

  const { client } = controlledService(
    ...Array.from<number>({
      length: sessions,
    }).fill(perSession),
  );

  const meter = requestMeter(client, LIMIT);

  const count = await Effect.runPromise(meter.count);

  expectCount(count, meter.total(), sessions * perSession);
}

test("the requests of more sessions and messages than one page holds are counted", countsEveryPage);

/** Check a list of sessions that never reaches its end. */
async function refusesEndlessList() {
  const { client } = controlledService(1);

  /** Return the same session and the same next page forever. */
  function repeatPage() {
    return Promise.resolve({
      data: [toSession("session-1")],
      cursor: {
        next: "again",
      },
    });
  }

  const endless: MeteredClient = {
    ...client,
    session: {
      ...client.session,
      list: repeatPage,
    },
  };

  const failure = await Effect.runPromise(Effect.flip(requestMeter(endless, LIMIT).count));

  expectUnreadable(failure);
}

test("a list that names an earlier page is unreadable", refusesEndlessList);

/** Expect the study to be allowed to begin. */
function expectEnoughLeft(observed: Exit.Exit<void, unknown>) {
  expect(Exit.isSuccess(observed)).toBe(true);
}

/** Check the study at the last count that still leaves one turn. */
async function beginsWithOneTurnLeft() {
  const { client } = controlledService(LIMIT - turnLimit(LIMIT));

  const observed = await Effect.runPromiseExit(requestMeter(client, LIMIT).requireOneTurnLeft);

  expectEnoughLeft(observed);
}

test("the study begins while the requests of one turn are left", beginsWithOneTurnLeft);

/** Expect the refusal of the study with the count of the requests. */
function expectTooFew(failure: unknown, used: number) {
  expect(failure).toEqual(
    new TooFewRequestsLeft({
      used,
    }),
  );
}

/** Check the study at the first count that leaves less than one turn. */
async function refusesStudyWithoutOneTurn() {
  const used = LIMIT - turnLimit(LIMIT) + 1;

  const { client } = controlledService(used);

  const failure = await Effect.runPromise(
    Effect.flip(requestMeter(client, LIMIT).requireOneTurnLeft),
  );

  expectTooFew(failure, used);
}

test(
  "the study does not begin with one request fewer than one turn may use",
  refusesStudyWithoutOneTurn,
);

/** Check a session that is below the limit at the first look and reaches it later. */
function stopsGrowingSession() {
  return Effect.gen(
    /** Add one request to the only session after the first look has counted it. */
    function* growAfterFirstLook() {
      let requests = LIMIT - 1;

      const service = controlledService(requests);

      const client: MeteredClient = {
        ...service.client,
        message: {
          /** Show the present requests, then let the session send one more. */
          list(query) {
            const page = pageOf(messagesOf(requests), query);

            // The first page of a session begins a count, which later pages complete.
            if (query.cursor === undefined) {
              requests = LIMIT;
            }

            return page;
          },
        },
      };

      const meter = requestMeter(client, LIMIT);

      const failure = yield* driveToEnd(Effect.flip(meter.bounded(Effect.never)));

      expectGrown(failure, service.interrupted);
    },
  );
}

/** Expect the limit with the new count and a request to stop the session. */
function expectGrown(failure: unknown, interrupted: ReadonlySet<string>) {
  expect(failure).toEqual(
    new LimitReached({
      used: LIMIT,
    }),
  );

  expect(interrupted).toEqual(new Set(["session-1"]));
}

it.effect("a session that reaches the limit after the first look is stopped", stopsGrowingSession);

/** Answer only after the signal of the call has aborted, as a service does that never replies. */
function answerAfterAbort(signal: AbortSignal) {
  const { promise, reject } = Promise.withResolvers<never>();

  signal.addEventListener("abort", () => reject(signal.reason), {
    once: true,
  });

  return promise;
}

/** Check a look whose call never answers by itself. */
async function givesUpHungCall() {
  const { client } = controlledService(1);

  const hung: MeteredClient = {
    ...client,
    session: {
      ...client.session,

      /** Answer only when the meter gives the call up. */
      list(_query, { signal }) {
        return answerAfterAbort(signal);
      },
    },
  };

  // The bound of a call is a real platform timer, `AbortSignal.timeout`, which no test clock moves.
  const meter = requestMeter(hung, LIMIT, 20);

  const failure = await Effect.runPromise(Effect.flip(meter.count));

  expectUnreadable(failure);
}

test(
  "a call that does not answer is given up and the look fails",
  {
    timeout: 3000,
  },
  givesUpHungCall,
);

/** Pair the way in which a last page names no next page with its description. */
type LastPageCase = {
  /** Describe the page in the title of the case. */
  readonly situation: string;

  /** Supply the cursor of the last page. */
  readonly cursor: {
    /** Name no next page. */
    readonly next?: null;
  };
};

const lastPageCases: LastPageCase[] = [
  {
    situation: "a null next page",
    cursor: {
      next: null,
    },
  },
  {
    situation: "no next page",
    cursor: {},
  },
];

/** Check a list whose only page names no further one. */
async function endsWithoutName({ cursor }: LastPageCase) {
  const { client } = controlledService(3);

  let pages = 0;

  const single: MeteredClient = {
    ...client,
    session: {
      ...client.session,

      /** Return the only session, and count how often it is asked for. */
      list() {
        pages += 1;

        return Promise.resolve({
          data: [toSession("session-1")],
          cursor,
        });
      },
    },
  };

  const meter = requestMeter(single, LIMIT);

  const count = await Effect.runPromise(meter.count);

  expectOnlyPage(count, pages);
}

/** Expect the requests of the session after one page of the list. */
function expectOnlyPage(count: number, pages: number) {
  expect(count).toBe(3);

  expect(pages).toBe(1);
}

test.each(lastPageCases)("a list ends at a page with $situation", endsWithoutName);

/** Choose how a controlled service behaves while it is being stopped. */
type Script = {
  /** Number the looks that the service refuses. */
  readonly refusedLooks?: readonly number[];

  /** Name the session whose interrupt is refused. */
  readonly refusedInterrupt?: string;
};

/**
 * Play a service with two sessions that send one more request at every look until they are
 * interrupted. The request that is under way at the interrupt still ends.
 */
function workingService({ refusedLooks = [], refusedInterrupt }: Script) {
  const requests = new Map([
    ["session-1", 3],
    ["session-2", 5],
  ]);

  const asked: string[] = [];

  const stopped = new Set<string>();

  let looks = 0;

  /** Let every session that still works send one request. */
  function work() {
    for (const [session, count] of requests) {
      if (!stopped.has(session)) {
        requests.set(session, count + 1);
      }
    }
  }

  const client: MeteredClient = {
    session: {
      /** List the sessions. Each look begins with the request for the first page. */
      list(query) {
        if (query.cursor === undefined) {
          looks += 1;

          work();
        }

        return refusedLooks.includes(looks)
          ? Promise.reject(Error("controlled outage"))
          : pageOf(Array.from(requests.keys(), toSession), query);
      },

      /** Stop the session, unless the script refuses it. */
      interrupt({ sessionID }) {
        asked.push(sessionID);

        if (sessionID === refusedInterrupt) {
          return Promise.reject(Error("controlled refusal"));
        }

        requests.set(sessionID, (requests.get(sessionID) ?? 0) + 1);

        stopped.add(sessionID);

        return Promise.resolve();
      },
    },
    message: {
      /** List the messages of one session page by page. */
      list(query) {
        return pageOf(messagesOf(requests.get(query.sessionID) ?? 0), query);
      },
    },
  };

  /** Add up the requests that the service has sent. */
  function sent() {
    return [...requests.values()].reduce((sum, count) => sum + count, 0);
  }

  return {
    client,
    asked,
    stopped,
    sent,
  };
}

/** Expect the total after every session was stopped. */
function expectSettled(settled: number, total: number, service: ReturnType<typeof workingService>) {
  expect(service.stopped).toEqual(new Set(["session-1", "session-2"]));

  // Only a look after the interrupts sees the requests that were under way at them.
  expect(service.sent()).toBe(12);

  expect(settled).toBe(12);

  expect(total).toBe(12);
}

/** Check that settling stops every session and counts what they sent. */
async function settlesSessions() {
  const service = workingService({});

  const meter = requestMeter(service.client, LIMIT);

  const settled = await Effect.runPromise(meter.settle);

  expectSettled(settled, meter.total(), service);
}

test("settling interrupts every session and returns the total of the last look", settlesSessions);

/** Expect the report of the one session that did not stop, and a request to stop the other. */
function expectNotStopped(failure: unknown, { asked, stopped }: ReturnType<typeof workingService>) {
  expect(failure).toMatchObject({
    _tag: "SessionsNotStopped",
    sessions: ["session-1"],
  });

  expect(new Set(asked)).toEqual(new Set(["session-1", "session-2"]));

  expect(stopped).toEqual(new Set(["session-2"]));
}

/** Check settling while one interrupt is refused. */
async function reportsRefusedInterrupt() {
  const service = workingService({
    refusedInterrupt: "session-1",
  });

  const meter = requestMeter(service.client, LIMIT);

  const failure = await Effect.runPromise(Effect.flip(meter.settle));

  expectNotStopped(failure, service);
}

test("settling fails with the session whose interrupt was refused", reportsRefusedInterrupt);

/**
 * Check that no interrupt waits for another. The first one is answered only after the second was
 * asked, and a meter that asks in turn gives the first one up after its bound.
 */
async function interruptsTogether() {
  const service = workingService({});

  const second = Promise.withResolvers<void>();

  const client: MeteredClient = {
    ...service.client,
    session: {
      ...service.client.session,

      /** Hold the first answer back until the second session is asked to stop. */
      async interrupt(input, options) {
        await service.client.session.interrupt(input, options);

        if (input.sessionID === "session-2") {
          second.resolve();

          return;
        }

        await Promise.race([second.promise, answerAfterAbort(options.signal)]);
      },
    },
  };

  // The bound of a call is a real platform timer, which ends the wait of a meter that asks in turn.
  const meter = requestMeter(client, LIMIT, 200);

  const observed = await Effect.runPromiseExit(meter.settle);

  expectTogether(observed);
}

/** Expect both interrupts to succeed. */
function expectTogether(observed: Exit.Exit<number, unknown>) {
  expect(observed).toEqual(Exit.succeed(12));
}

test(
  "settling asks every session to stop without waiting for another answer",
  {
    timeout: 3000,
  },
  interruptsTogether,
);

/** Pair the look that the service refuses with its description. */
type RefusedLookCase = {
  /** Name the look in the title of the case. */
  readonly situation: string;

  /** Number the look. Settling looks once before and once after the interrupts. */
  readonly look: number;
};

const refusedLookCases: RefusedLookCase[] = [
  {
    situation: "first",
    look: 1,
  },
  {
    situation: "last",
    look: 2,
  },
];

/** Check settling while one of its two looks fails. */
async function reportsRefusedLook({ look }: RefusedLookCase) {
  const service = workingService({
    refusedLooks: [look],
  });

  const meter = requestMeter(service.client, LIMIT);

  const failure = await Effect.runPromise(Effect.flip(meter.settle));

  expectUnreadable(failure);
}

test.each(refusedLookCases)(
  "settling fails with SessionsUnreadable if its $situation look is refused",
  reportsRefusedLook,
);
