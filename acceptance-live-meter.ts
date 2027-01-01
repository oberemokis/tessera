import { Data, Effect, Schedule } from "effect";

/** Ask for this many sessions or messages at once. */
const PAGE_SIZE = 50;

/** Bound one look at all sessions, and likewise the request that interrupts one session. */
const CALL_TIMEOUT_MS = 15000;

/** Report that the sessions used as many model requests as the operator allowed. */
export class LimitReached extends Data.TaggedError("LimitReached")<{
  /** Count the requests at the last look. */
  readonly used: number;
}> {}

/** Report that too few model requests are left to begin the study. */
export class TooFewRequestsLeft extends Data.TaggedError("TooFewRequestsLeft")<{
  /** Count the requests at the last look. */
  readonly used: number;
}> {}

/** Report that the service did not show its sessions, so nobody can guard the limit. */
export class SessionsUnreadable extends Data.TaggedError("SessionsUnreadable") {}

/** Report that sessions may still work, because nobody confirmed their interrupt. */
export class SessionsNotStopped extends Data.TaggedError("SessionsNotStopped")<{
  /** Identify each session whose interrupt was refused or not answered in time. */
  readonly sessions: readonly string[];
}> {}

/** Receive one page of a list. */
type Page<A> = {
  /** Hold the entries of this page. */
  readonly data: readonly A[];

  /** Lead to the other pages. */
  readonly cursor: {
    /** Name the next page. The last page has no such key or holds null. */
    readonly next?: string | null | undefined;
  };
};

/**
 * Derive what one turn of an agent may use: half of the limit of the run, rounded down. The settings
 * of OpenCode get it as the step limit of a turn, so that one turn leaves the other half. The study
 * begins only if this many requests are left, because its own turn may use them.
 * @param limit Number of model requests that the operator allows for the whole run.
 * @returns The number of model requests of one turn.
 */
export function turnLimit(limit: number) {
  return Math.floor(limit / 2);
}

/**
 * Collect the entries of every page. A page that names an earlier one fails with
 * `SessionsUnreadable`, because the list would never end.
 * @param readPage Reads the page at a cursor, or the first page without one.
 * @returns All entries in the order of the pages.
 */
async function collectPages<A>(readPage: (cursor?: string) => Promise<Page<A>>) {
  const entries: A[] = [];

  const visited = new Set<string>();

  let page = await readPage();

  // OpenCode names a next page even after the last entry, so an empty page ends the list.
  while (page.data.length > 0) {
    entries.push(...page.data);

    const { next } = page.cursor;

    if (!next) {
      break;
    }

    if (visited.has(next)) {
      throw new SessionsUnreadable();
    }

    visited.add(next);

    page = await readPage(next);
  }

  return entries;
}

/** Receive one session of the service. */
type Session = {
  /** Identify the session. */
  readonly id: string;
};

/** Receive one message of a session. */
type Message = {
  /** Tell who wrote it. */
  readonly type: string;
};

/** Select a page of a list. */
type PageRequest = {
  /** Ask for this many entries. */
  readonly limit: number;

  /** Name the page. The first one has no name. */
  readonly cursor?: string;
};

/** Select a page of the messages of one session. */
type MessageRequest = PageRequest & {
  /** Identify the session. */
  readonly sessionID: string;

  /** Begin with the oldest message. */
  readonly order?: "asc";
};

/** Stop a call that takes too long or is no longer needed. */
type CallOptions = {
  /** Cancel the call. */
  readonly signal: AbortSignal;
};

/** List the calls of the OpenCode client that count and stop model requests. */
export type MeteredClient = {
  /** Reach the sessions of the service. */
  readonly session: {
    /** Read one page of all sessions. */
    readonly list: (input: PageRequest, options: CallOptions) => Promise<Page<Session>>;

    /** Ask one session to stop. */
    readonly interrupt: (
      input: {
        /** Identify the session. */
        readonly sessionID: string;
      },
      options: CallOptions,
    ) => Promise<unknown>;
  };

  /** Reach the messages of a session. */
  readonly message: {
    /** Read one page of the messages of one session. */
    readonly list: (input: MessageRequest, options: CallOptions) => Promise<Page<Message>>;
  };
};

/** Build the request for the page at a cursor, or for the first page without one. */
function requestPage(cursor?: string): PageRequest {
  if (cursor === undefined) {
    return {
      limit: PAGE_SIZE,
    };
  }

  return {
    limit: PAGE_SIZE,
    cursor,
  };
}

/** Build the request for a page of messages. The first page begins with the oldest message. */
function requestMessages(sessionID: string, cursor?: string): MessageRequest {
  const page = requestPage(cursor);

  if (cursor === undefined) {
    return {
      ...page,
      sessionID,
      order: "asc",
    };
  }

  // A cursor already encodes the order of its list.
  return {
    ...page,
    sessionID,
  };
}

/** Name a session. */
function idOf({ id }: Session) {
  return id;
}

/** List the IDs of all sessions of the service. */
async function listSessions(client: MeteredClient, signal: AbortSignal) {
  /** Read the page at the cursor, or the first one. */
  function readPage(cursor?: string) {
    return client.session.list(requestPage(cursor), {
      signal,
    });
  }

  const sessions = await collectPages(readPage);

  return sessions.map(idOf);
}

/** Recognize a message of the assistant, which stands for one model request. */
function isRequest({ type }: Message) {
  return type === "assistant";
}

/**
 * Count the model requests of one session by its messages of the assistant. OpenCode was seen to
 * write one such message for each request. It is not known whether every provider sends only one
 * request for a message, so the provider itself can count more.
 */
async function countRequests(client: MeteredClient, sessionID: string, signal: AbortSignal) {
  /** Read the page at the cursor, or the first one with the oldest messages. */
  function readPage(cursor?: string) {
    return client.message.list(requestMessages(sessionID, cursor), {
      signal,
    });
  }

  const messages = await collectPages(readPage);

  return messages.filter(isRequest).length;
}

/** Add the requests of one session to those of the others. */
function add(sum: number, requests: number) {
  return sum + requests;
}

/** Report every failed look in the same way. */
function unreadable() {
  return new SessionsUnreadable();
}

/** Name no session, because the service confirmed the interrupt. */
function nameNone(): readonly string[] {
  return [];
}

/**
 * Count the model requests of a service and stop the work at a threshold. The meter looks at the
 * sessions every 2 seconds, so the threshold is no hard limit:
 *
 * - New requests can begin until the next look, and a running one can still finish.
 * - A service that does not answer delays a look by up to 83 seconds: five attempts of 15 seconds
 *   with four pauses of 2 seconds. Then the work ends with `SessionsUnreadable`.
 * - Once the limit is reached, such a service delays the end of the work by up to 45 seconds: the
 *   interrupts of all sessions at the same time, one further look and the interrupts again, each for
 *   up to 15 seconds.
 * - Work that ends between two looks succeeds, even if its last requests went above the limit.
 * @param client Client of the service, whose sessions all belong to this program.
 * @param limit Number of model requests at which a look stops the work.
 * @param callTimeoutMs Milliseconds that one look at all sessions, or one interrupt, may take. The
 * program never passes it. It exists for the cases, which cannot wait for 15 seconds.
 * @returns The counts so far, one further look, both guards and the end of all sessions.
 */
export function requestMeter(
  client: MeteredClient,
  limit: number,
  callTimeoutMs = CALL_TIMEOUT_MS,
) {
  const counts = new Map<string, number>();

  let reached = false;

  /** Add up all sessions at the last look. */
  function total() {
    return [...counts.values()].reduce(add, 0);
  }

  /** End a call with its caller or after the longest permitted time. */
  function boundCall(signal: AbortSignal) {
    return AbortSignal.any([signal, AbortSignal.timeout(callTimeoutMs)]);
  }

  /** Look at every session and remember its requests. */
  async function lookAtSessions(signal: AbortSignal) {
    const bounded = boundCall(signal);

    for (const session of await listSessions(client, bounded)) {
      counts.set(session, await countRequests(client, session, bounded));
    }

    return total();
  }

  const count = Effect.tryPromise({
    try: lookAtSessions,
    catch: unreadable,
  });

  /** Interrupt one session and name it if the service refused or did not answer. */
  function interrupt(sessionID: string) {
    /** Ask the service to stop the session. */
    function request(signal: AbortSignal) {
      return client.session.interrupt(
        {
          sessionID,
        },
        {
          signal: boundCall(signal),
        },
      );
    }

    /** Name the session, which may still work. */
    function nameSession(): readonly string[] {
      return [sessionID];
    }

    return Effect.match(Effect.tryPromise(request), {
      onFailure: nameSession,
      onSuccess: nameNone,
    });
  }

  const interruptAll = Effect.gen(
    /** Interrupt every session that a look has found, and list those that did not confirm it. */
    function* interruptKnown() {
      // The sessions are few, and one that does not answer must not let the others work on.
      const unconfirmed = yield* Effect.forEach([...counts.keys()], interrupt, {
        concurrency: "unbounded",
      });

      return unconfirmed.flat();
    },
  );

  // A guard that cannot see the sessions must end the program instead of letting them work on.
  const reliableCount = count.pipe(
    Effect.retry({
      schedule: Schedule.spaced("2 seconds"),
      times: 4,
    }),
  );

  /** Report the reached limit with the count of the last look. */
  function limitReached() {
    return new LimitReached({
      used: total(),
    });
  }

  const watch = Effect.gen(
    /** Look until the limit is reached, then interrupt every session. */
    function* watchSessions() {
      while ((yield* reliableCount) < limit) {
        yield* Effect.sleep("2 seconds");
      }

      reached = true;

      yield* interruptAll;

      return yield* limitReached();
    },
  );

  /** Do the work until a look finds the limit reached. Then only that is reported. */
  function bounded<A, E, R>(work: Effect.Effect<A, E, R>) {
    return Effect.gen(
      /** Let the work race with the watch, and stop what the work left behind. */
      function* workUnderWatch() {
        const exit = yield* Effect.exit(Effect.raceFirst(work, watch));

        if (!reached) {
          return yield* exit;
        }

        // The work can have started another session before it was stopped.
        yield* Effect.ignore(count);

        yield* interruptAll;

        return yield* limitReached();
      },
    );
  }

  const settle = Effect.gen(
    /**
     * Look, interrupt every known session and look again. Neither look is repeated after a refusal,
     * because the end of the program must not wait for a service that does not answer.
     */
    function* settleSessions() {
      const first = yield* Effect.exit(count);

      const unconfirmed = yield* interruptAll;

      // Only this look sees the requests that were under way at the interrupts.
      const last = yield* Effect.exit(count);

      if (unconfirmed.length > 0) {
        return yield* new SessionsNotStopped({
          sessions: unconfirmed,
        });
      }

      // A session that only the failed look could have shown was never interrupted.
      yield* first;

      return yield* last;
    },
  );

  const requireOneTurnLeft = Effect.gen(
    /** Compare the requests that are left with those that one turn may use. */
    function* compareWithTurn() {
      const used = yield* reliableCount;

      if (limit - used < turnLimit(limit)) {
        return yield* new TooFewRequestsLeft({
          used,
        });
      }
    },
  );

  return {
    /** Hold the requests of each session at the last look. */
    counts,

    /** Add up the requests of all sessions at the last look. */
    total,

    /** Look at every session once more. */
    count,

    /** Do the work until a look finds the limit reached. */
    bounded,

    /** Refuse to begin the study if fewer requests are left than its turn may use. */
    requireOneTurnLeft,

    /**
     * Stop every session and return the last total, in at most 45 seconds. It fails with
     * `SessionsNotStopped` if an interrupt was not confirmed, else with `SessionsUnreadable` if one
     * of its two looks failed.
     */
    settle,
  };
}
