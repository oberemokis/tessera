import { Clock, Effect, Schema as S } from "effect";
import {
  type Answer,
  type ChildList,
  type ChildPage,
  text,
  walkChildren,
  type WalkSteps,
} from "./opencode-children.ts";
import { uncertain } from "./operations.ts";
import type { RuntimeFailure } from "./runtime.ts";

/** Bound the sessions that one walk places, far beyond what an attempt has room for. */
export const stopSessionLimit = 1024;

/** End a walk at this many lost pages, because each can take the whole time of a request. */
export const stopLostPageLimit = 3;

/**
 * Bound the time in which one walk sends requests, in milliseconds. The deadline of the whole stop
 * is longer, so that the interrupts of the placed sessions still go out after a slow walk.
 */
export const stopWalkTime = 30_000;

/** One page of a list of children whose entries nobody has checked. */
export type UncheckedPage = ChildPage<unknown>;

/** Read one page of a list. The first page has no cursor. */
export type ReadSessionPage = (
  list: ChildList,
  cursor: UncheckedPage["next"],
) => Effect.Effect<UncheckedPage, RuntimeFailure>;

/** The sessions that have a place below a session. */
export type PlacedBelow = {
  /** Hold each session with the one directly above it, in the order found. */
  readonly sessions: ReadonlyMap<string, string>;

  /** Tell whether every page was read and every entry got a place. Otherwise work can hide. */
  readonly complete: boolean;
};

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

  /** Name the time from which no request is sent, in milliseconds since the epoch. */
  readonly deadline: number;

  /** Hold each placed session with the one directly above it, in the order found. */
  readonly sessions: Map<string, string>;

  /** Tell whether nothing has been left out so far. Once false, it stays false. */
  complete: boolean;

  /** Tell whether the service has answered any page. */
  isAnswered: boolean;

  /** Tell whether the service named one more session than the walk may place. */
  isFull: boolean;

  /** Tell whether a page was still wanted after the deadline. */
  isLate: boolean;

  /** Count the pages whose request failed. */
  lostPages: number;
};

/** Begin a walk that has asked nothing yet. */
function beginWalk(root: string, readPage: ReadSessionPage, now: number): Walk {
  return {
    root,
    readPage,
    deadline: now + stopWalkTime,
    sessions: new Map(),
    complete: true,
    isAnswered: false,
    isFull: false,
    isLate: false,
    lostPages: 0,
  };
}

/** Tell whether the walk has to end before it has asked about every session. */
function hasReachedLimit({ isFull, isLate, lostPages }: Walk) {
  return isFull || isLate || lostPages >= stopLostPageLimit;
}

/** Tell whether an entry belongs below this parent and has no place yet. */
function isNewChild({ root, sessions }: Walk, parent: string, { id, parentID }: SessionEntry) {
  // The prompted session is interrupted last, so it must not appear among those below it.
  const isKnown = id === root || sessions.has(id);

  return parentID === parent && !isKnown;
}

/** Tell whether an entry is readable and can take a place below this parent. */
function isPlaceable(walk: Walk, parent: string, entry: unknown): entry is SessionEntry {
  return isSessionEntry(entry) && isNewChild(walk, parent, entry);
}

/** Give one entry its place below the parent, or note that something was left out. */
function placeEntry(walk: Walk, parent: string, entry: unknown) {
  // Each entry is judged alone, so that an unreadable one cannot hide its siblings.
  if (!isPlaceable(walk, parent, entry)) {
    walk.complete = false;

    return;
  }

  if (walk.sessions.size >= stopSessionLimit) {
    walk.complete = false;

    walk.isFull = true;

    return;
  }

  walk.sessions.set(entry.id, parent);
}

/** Send the request for one page and count its answer or its loss. Only a denial stays a failure. */
function sendRequest(
  walk: Walk,
  list: ChildList,
  cursor: UncheckedPage["next"],
): Effect.Effect<Answer<UncheckedPage>, RuntimeFailure> {
  /** Remember that the service answers at all. */
  function countAnswer(page: UncheckedPage): Answer<UncheckedPage> {
    walk.isAnswered = true;

    return page;
  }

  /** Go on without this page, unless access has ended. */
  function countLoss(
    failure: RuntimeFailure,
  ): Effect.Effect<Answer<UncheckedPage>, RuntimeFailure> {
    if (failure.reason === "Denied") {
      return Effect.fail(failure);
    }

    walk.complete = false;

    walk.lostPages += 1;

    return Effect.succeed("lost");
  }

  return walk.readPage(list, cursor).pipe(Effect.map(countAnswer), Effect.catch(countLoss));
}

/** Request one page, or end the walk without a request once its time has passed. */
const requestPage = Effect.fn(function* (
  walk: Walk,
  list: ChildList,
  cursor: UncheckedPage["next"],
) {
  const now = yield* Clock.currentTimeMillis;

  // Checked only when a page is wanted, so a walk that has asked everything stays complete.
  if (now >= walk.deadline) {
    walk.complete = false;

    walk.isLate = true;

    return "lost" as const;
  }

  return yield* sendRequest(walk, list, cursor);
});

/** Let a walk note whatever it cannot read or place, and go on with all the rest. */
function stepsOf(walk: Walk): WalkSteps<unknown> {
  /** Request one page for this walk. */
  function readPage(list: ChildList, cursor: UncheckedPage["next"]) {
    return requestPage(walk, list, cursor);
  }

  /** Give each entry of one page its place. */
  function placeEntries(parent: string, entries: readonly unknown[]) {
    return Effect.sync(
      /** Judge the entries in their order, because the first place of a session counts. */
      function placeEach() {
        for (const entry of entries) {
          placeEntry(walk, parent, entry);
        }
      },
    );
  }

  /** Note that the walk leaves pages unread. */
  function noteLeftPages() {
    walk.complete = false;
  }

  /** Tell whether this walk has reached one of its limits. */
  function isOver() {
    return hasReachedLimit(walk);
  }

  return {
    readPage,
    placeEntries,
    leavePages: Effect.sync(noteLeftPages),
    isOver,
    found: walk.sessions,
  };
}

/**
 * Place every session below a session, level by level. The walk goes on past whatever it cannot
 * place, because a stop must still reach all others. The caller learns of it from `complete`.
 * After `stopWalkTime` the walk sends no further request and returns what it has placed.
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
    function* placeLevels() {
      const walk = beginWalk(root, readPage, yield* Clock.currentTimeMillis);

      yield* walkChildren(root, stepsOf(walk));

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
