import { isDeepStrictEqual } from "node:util";
import { Effect, Result } from "effect";
import type {
  Check,
  Citation,
  CommitStatus,
  Page,
  Progress,
  ReadPage,
  Section,
  TriggerJob,
} from "./change-inspection.ts";
import {
  failedExtent,
  joinSections,
  limited,
  miscounted,
  recordFailure,
  truncate,
  whole,
  type Extent,
} from "./coverage.ts";
import type { RepositoryFailure, VerifiedRead } from "./repository-host.ts";

/** Receive any item of a list together with the fields that show its progress. */
export type Evidence = {
  /** Receive the source of the item. */
  readonly citation: Citation;

  /** Receive the progress of a check, a run, a pipeline or a job. */
  readonly status?: Progress;

  /** Receive the conclusion of a check, a run, a pipeline or a job. */
  readonly conclusion?: Check["conclusion"];

  /** Receive the newest attempt of a run. */
  readonly attempt?: number;

  /** Receive the state of a commit status. */
  readonly state?: CommitStatus["state"];

  /** Receive the pipeline that a trigger job started. */
  readonly downstream?: TriggerJob["downstream"];
};

/** Describe one kind of list. All lists are read alike and differ only in these values. */
export type HostList<Subject, T> = {
  /** Read one page. */
  readonly read: ReadPage<Subject, T>;

  /** Limit the pages for each subject. */
  readonly pages: number;

  /** List the subjects, each of which has a list of its own. */
  readonly subjects: readonly Subject[];

  /** Optionally supply a count that the host reports outside the list. */
  readonly expected?: number;

  /**
   * Optionally name an item within its list. Two items with one name count as a repetition. Without
   * it the identifier in the citation is the name.
   */
  readonly nameOf?: (item: T) => string;
};

/** Name an item within its list by the identifier that its citation carries. */
function citedIdentifier({ citation }: Evidence) {
  return citation.id;
}

/** Receive the result of reading one part. */
export type Reading<T> = {
  /** Receive the items and their coverage. */
  readonly section: Section<T>;

  /** Receive the first failure of the host. */
  readonly failure:
    /** The host failed, and the coverage states what that means. */
    | RepositoryFailure
    /** The host answered every request. */
    | null;
};

/** Hold what the pages of one list supplied so far. */
type Collected<T> = {
  /** Hold each item once under its name within the list. */
  readonly items: Map<string, T>;

  /** Count the received items, including repeated ones. */
  received: number;

  /** Hold the newest count of the host. */
  total: Page<T>["total"];
};

/** Add one page. An item that moved to a later page meanwhile keeps its first form. */
function addPage<T>(collected: Collected<T>, page: Page<T>, nameOf: (item: T) => string) {
  for (const item of page.items) {
    const name = nameOf(item);

    if (!collected.items.has(name)) {
      collected.items.set(name, item);
    }
  }

  collected.received += page.items.length;

  collected.total = page.total ?? collected.total;
}

/** Judge a list after its last page. A repeated item suggests that another one was missed. */
function countedExtent({ items, received, total }: Collected<unknown>) {
  const hasRepeatedItem = received !== items.size;

  const hasOtherCount = total !== null && total !== items.size;

  const isMiscounted = hasRepeatedItem || hasOtherCount;

  return isMiscounted ? miscounted : whole;
}

/** Join an extent with the collected items. */
function sectionFrom<T>(extent: Extent, { items }: Collected<T>): Section<T> {
  return {
    ...extent,
    items: [...items.values()],
  };
}

/** Read the list of one subject page by page, up to its limit. */
const readList = Effect.fn(function* <Subject, T extends Evidence>(
  source: VerifiedRead,
  { read, pages, expected, nameOf = citedIdentifier }: HostList<Subject, T>,
  subject: Subject,
) {
  const collected: Collected<T> = {
    items: new Map(),
    received: 0,
    total: expected ?? null,
  };

  /** Build the result with everything that was collected. */
  function finish(extent: Extent, failure: Reading<T>["failure"] = null): Reading<T> {
    return {
      section: sectionFrom(extent, collected),
      failure,
    };
  }

  for (let page = 1; page <= pages; page += 1) {
    const answer = yield* recordFailure(read(source, subject, page));

    if (Result.isFailure(answer)) {
      const extent = failedExtent(answer.failure);

      return finish(page === 1 ? extent : truncate(extent), answer.failure);
    }

    addPage(collected, answer.success, nameOf);

    if (!answer.success.more) {
      return finish(countedExtent(collected));
    }
  }

  return finish(limited);
});

/**
 * Read the lists of every subject one after another and join them to one part.
 * @param source Target with its API.
 * @param list Read of one page, its limit of pages and the subjects.
 * @returns The items with their coverage, and the first failure of the host.
 */
export const readLists = Effect.fn(function* <Subject, T extends Evidence>(
  source: VerifiedRead,
  list: HostList<Subject, T>,
) {
  const sections: Section<T>[] = [];

  let failure: Reading<T>["failure"] = null;

  for (const subject of list.subjects) {
    const reading: Reading<T> = yield* readList(source, list, subject);

    sections.push(reading.section);

    failure ??= reading.failure;
  }

  const joined: Reading<T> = {
    section: joinSections(sections),
    failure,
  };

  return joined;
});

/** Write the identity and the progress of one item as comparable text. */
function signatureOf({ citation, status, conclusion, attempt, state, downstream }: Evidence) {
  return JSON.stringify([citation.id, status, conclusion, attempt, state, downstream]);
}

/** List the signatures of a part in an order that does not depend on the host. */
function signaturesOf({ items }: Section<Evidence>) {
  return items.map(signatureOf).toSorted();
}

/** Select what two reads of a part must have in common. Equal items can have another coverage. */
function comparableOf(section: Section<Evidence>) {
  const { coverage, reason } = section;

  return [coverage, reason, signaturesOf(section)];
}

/**
 * Read lists again and compare them. A list that failed before has nothing to compare, so it is not
 * read. Another coverage or reason counts as a difference, but the order of the items never does.
 * @param source Target with its API.
 * @param list Same description as for the first read.
 * @param first Result of the first read.
 * @returns Whether an item is new, gone or in another state or the coverage differs, and the
 * failure of the second read. A read that failed never counts as a difference.
 */
export const compareLists = Effect.fn(function* <Subject, T extends Evidence>(
  source: VerifiedRead,
  list: HostList<Subject, T>,
  first: Reading<T>,
) {
  if (first.failure) {
    return {
      moved: false,
      failure: null,
    };
  }

  const { section, failure } = yield* readLists(source, list);

  const isEqual = isDeepStrictEqual(comparableOf(section), comparableOf(first.section));

  return {
    moved: failure === null && !isEqual,
    failure,
  };
});
