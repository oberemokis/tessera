import { Effect } from "effect";
import type { RuntimeFailure } from "./runtime.ts";

/** Bound the pages of both lists of one session, because a service could always name a next one. */
export const childPageLimit = 64;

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

/** Where a list of children goes on. */
export type PageCursor =
  /** Name the next page as the service names it. */
  | string
  /** Name nothing. A request then asks for the first page, and after a page the list ends. */
  | undefined;

/** One page of a list of children. */
export type ChildPage<Entry> = {
  /** Hold the entries in their order. */
  readonly entries: readonly Entry[];

  /** Name the next page, or nothing at the end of the list. */
  readonly next: PageCursor;
};

/** The answer to a request, or the fact that there is none. */
export type Answer<Value> =
  /** OpenCode answered with this value. */
  | Value
  /** No answer arrived. A request that was sent may have had its effect all the same. */
  | "lost";

/** What a walk does with the pages it reads. A step that fails ends the walk with its failure. */
export type WalkSteps<Entry> = {
  /** Read one page of a list. The first page has no cursor. A lost page ends its list. */
  readonly readPage: (
    list: ChildList,
    cursor: PageCursor,
  ) => Effect.Effect<Answer<ChildPage<Entry>>, RuntimeFailure>;

  /** Judge the entries of one page and add the accepted sessions to `found`. */
  readonly placeEntries: (
    parent: string,
    entries: readonly Entry[],
  ) => Effect.Effect<void, RuntimeFailure>;

  /** Account for a list that goes on beyond the page limit of its session. */
  readonly leavePages: Effect.Effect<void, RuntimeFailure>;

  /** Tell whether the walk has to end before it has asked about every session. */
  readonly isOver: () => boolean;

  /** Hold the sessions to ask about, by their IDs. It grows while the walk runs. */
  readonly found: ReadonlyMap<string, unknown>;
};

/**
 * Read the children of a session and of every session found below it, level by level. The present
 * list of a session comes before its archived one, and the two share one page limit.
 * @param root The session at which the walk begins.
 * @param steps Reads the pages, judges their entries and decides what a gap means.
 * @returns Nothing, because `steps.found` holds the sessions. It fails only if a step fails.
 */
export function walkChildren<Entry>(
  root: string,
  steps: WalkSteps<Entry>,
): Effect.Effect<void, RuntimeFailure> {
  const { readPage, placeEntries, leavePages, isOver, found } = steps;

  /** Tell whether no other page of the same list is read after this one. */
  function endsList({ next }: ChildPage<Entry>) {
    return next === undefined || isOver();
  }

  /** Read the pages of one list and return how many its session has left. */
  const readList = Effect.fn(function* (list: ChildList, pages: number) {
    let cursor: PageCursor;

    for (let left = pages; left > 0; left -= 1) {
      const page: Answer<ChildPage<Entry>> = yield* readPage(list, cursor);

      // Only this page named the next one, so the rest of the list is out of reach.
      if (page === "lost") {
        return left - 1;
      }

      yield* placeEntries(list.parentID, page.entries);

      if (endsList(page)) {
        return left - 1;
      }

      cursor = page.next;
    }

    // A page that nobody read can hold a working session.
    yield* leavePages;

    return 0;
  });

  /** Read both lists of one session. */
  const readChildren = Effect.fn(function* (parent: string) {
    const left = yield* readList(currentChildren(parent), childPageLimit);

    if (isOver()) {
      return;
    }

    yield* readList(archivedChildren(parent), left);
  });

  return Effect.gen(
    /** Go on below each session that a page has added. */
    function* walkLevels() {
      yield* readChildren(root);

      // The loop also reaches the sessions that it adds, so it ends below the last level.
      for (const session of found.keys()) {
        if (isOver()) {
          return;
        }

        yield* readChildren(session);
      }
    },
  );
}
