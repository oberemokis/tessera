import { Effect, Schema as S } from "effect";
import { uncertain } from "./operations.ts";
import type { RuntimeFailure } from "./runtime.ts";

/** Bound the pages of both lists of one session, because a service could always name a next one. */
export const childPageLimit = 64;

/** Bound the sessions that one walk places, far beyond what an attempt has room for. */
export const stopSessionLimit = 1024;

/** End a walk at this many lost pages, because each can take the whole time of a request. */
export const stopLostPageLimit = 3;

/** Choose one of the two lists that together hold every child of a session. */
export type ChildList = {
  /** Identify the session above the children. */
  readonly parentID: string;

  /** Ask for the archived children. An absent key asks for all others. */
  readonly archived?: true;
};

/** Choose the children that nobody archived. */
export function currentChildren(parentID: string): ChildList {
  return {
    parentID,
  };
}

/** Choose the archived children, because an archived session can still work. */
export function archivedChildren(parentID: string): ChildList {
  return {
    parentID,
    archived: true,
  };
}

/** One page of a list of children whose entries nobody has checked. */
export type SessionPage = {
  /** Hold the entries in their order. */
  readonly entries: readonly unknown[];

  /** Name the next page, or nothing at the end of the list. */
  readonly next: string | undefined;
};

/** Read one page of a list. The first page has no cursor. */
export type ReadSessionPage = (
  list: ChildList,
  cursor: SessionPage["next"],
) => Effect.Effect<SessionPage, RuntimeFailure>;

/** The sessions that have a place below a session. */
export type PlacedBelow = {
  /** Hold each session with the one directly above it, in the order found. */
  readonly sessions: ReadonlyMap<string, string>;

  /** Tell whether every page was read and every entry got a place. Otherwise work can hide. */
  readonly complete: boolean;
};

/** Require text with at least one character other than whitespace. */
const text = S.String.check(S.isPattern(/\S/u));

/** Describe the only fields that the place of a session depends on. */
const sessionEntry = S.Struct({
  /** Identify the session. */
  id: text,

  /** Identify the session directly above it. */
  parentID: text,
});

/** Receive an entry whose relevant fields are checked. */
type SessionEntry = typeof sessionEntry.Type;

/** Recognize an entry that names a session and its parent. Other keys may stand beside them. */
const isSessionEntry = S.is(sessionEntry);

/** What one walk below a session has found so far. */
type Walk = {
  /** Identify the session at which the walk began. */
  readonly root: string;

  /** Ask the service for one page. */
  readonly readPage: ReadSessionPage;

  /** Hold each placed session with the one directly above it, in the order found. */
  readonly sessions: Map<string, string>;

  /** Tell whether nothing has been left out so far. Once false, it stays false. */
  complete: boolean;

  /** Tell whether the service has answered any page. */
  isAnswered: boolean;

  /** Tell whether the service named one more session than the walk may place. */
  isFull: boolean;

  /** Count the pages whose request failed. */
  lostPages: number;
};

/** Begin a walk that has asked nothing yet. */
function beginWalk(root: string, readPage: ReadSessionPage): Walk {
  return {
    root,
    readPage,
    sessions: new Map(),
    complete: true,
    isAnswered: false,
    isFull: false,
    lostPages: 0,
  };
}

/** Tell whether the walk has to end before it has asked about every session. */
function isOver({ isFull, lostPages }: Walk) {
  return isFull || lostPages >= stopLostPageLimit;
}

/** Decode one entry alone, so that an unreadable one cannot hide its siblings. */
function readEntry(entry: unknown) {
  return isSessionEntry(entry) ? entry : undefined;
}

/** Tell whether an entry belongs below this parent and has no place yet. */
function isNewChild({ root, sessions }: Walk, parent: string, { id, parentID }: SessionEntry) {
  // The prompted session is interrupted last, so it must not appear among those below it.
  const isKnown = id === root || sessions.has(id);

  return parentID === parent && !isKnown;
}

/** Give one entry its place below the parent, or note that something was left out. */
function placeEntry(walk: Walk, parent: string, entry: unknown) {
  const child = readEntry(entry);

  const isPlaceable = child !== undefined && isNewChild(walk, parent, child);

  if (!isPlaceable) {
    walk.complete = false;

    return;
  }

  if (walk.sessions.size >= stopSessionLimit) {
    walk.complete = false;

    walk.isFull = true;

    return;
  }

  walk.sessions.set(child.id, parent);
}

/** The answer to the request for one page, or the fact that none arrived. */
type PageAnswer =
  /** The service answered with this page. */
  | SessionPage
  /** The request failed, so nobody knows what the rest of the list holds. */
  | "lost";

/** Request one page and count its answer or its loss. Only a denial stays a failure. */
function requestPage(
  walk: Walk,
  list: ChildList,
  cursor: SessionPage["next"],
): Effect.Effect<PageAnswer, RuntimeFailure> {
  /** Remember that the service answers at all. */
  function countAnswer(page: SessionPage): PageAnswer {
    walk.isAnswered = true;

    return page;
  }

  /** Go on without this page, unless access has ended. */
  function countLoss(failure: RuntimeFailure): Effect.Effect<PageAnswer, RuntimeFailure> {
    if (failure.reason === "Denied") {
      return Effect.fail(failure);
    }

    walk.complete = false;

    walk.lostPages += 1;

    return Effect.succeed("lost");
  }

  return walk.readPage(list, cursor).pipe(Effect.map(countAnswer), Effect.catch(countLoss));
}

/** Place the entries of one list and return how many pages its session has left. */
const readList = Effect.fn(function* (walk: Walk, list: ChildList, pages: number) {
  let cursor: SessionPage["next"];

  for (let left = pages; left > 0; left -= 1) {
    const page: PageAnswer = yield* requestPage(walk, list, cursor);

    // Only this page named the next one, so the rest of the list is out of reach.
    if (page === "lost") {
      return left - 1;
    }

    for (const entry of page.entries) {
      placeEntry(walk, list.parentID, entry);
    }

    const isLastPage = page.next === undefined || isOver(walk);

    if (isLastPage) {
      return left - 1;
    }

    cursor = page.next;
  }

  // A page that nobody read can hold a working session.
  walk.complete = false;

  return 0;
});

/** Place the children of one session. Its two lists share one limit. */
const placeChildren = Effect.fn(function* (walk: Walk, parent: string) {
  const left = yield* readList(walk, currentChildren(parent), childPageLimit);

  if (isOver(walk)) {
    return;
  }

  yield* readList(walk, archivedChildren(parent), left);
});

/**
 * Place every session below a session, level by level. The walk goes on past whatever it cannot
 * place, because a stop must still reach all others. The caller learns of it from `complete`.
 * @param root The session at which the walk begins. It gets no place itself.
 * @param readPage Reads one page and leaves its entries unchecked.
 * @returns The placed sessions. The first place of a session counts. A denial ends the walk at once
 * and stays as it is. A walk without any answered page is an unknown outcome.
 */
export function placeBelow(
  root: string,
  readPage: ReadSessionPage,
): Effect.Effect<PlacedBelow, RuntimeFailure> {
  return Effect.gen(
    /** Begin anew at each run, so that a repeated effect does not share what it has found. */
    function* walkLevels() {
      const walk = beginWalk(root, readPage);

      yield* placeChildren(walk, root);

      // The loop also reaches the sessions that it adds, so it ends below the last level.
      for (const session of walk.sessions.keys()) {
        if (isOver(walk)) {
          break;
        }

        yield* placeChildren(walk, session);
      }

      if (!walk.isAnswered) {
        return yield* uncertain;
      }

      return {
        sessions: walk.sessions,
        complete: walk.complete,
      };
    },
  );
}
