import { Effect, Result } from "effect";
import type {
  ChangeOrigin,
  ChangeReader,
  ChangeState,
  OpenedChange,
  ReadPage,
  RunPart,
  SiblingChange,
} from "./change-inspection.ts";
import { recordFailure } from "./coverage.ts";
import type { VerifiedRead } from "./repository-host.ts";

/** Limit the pages of both lists. A longer list leaves the origin unknown. */
const pageLimits = {
  retargets: 5,
  sameSource: 2,
};

/** Describe a list that is useful only as a whole. */
type WholeList<Subject, T> = {
  /** Read one page. */
  readonly read: ReadPage<Subject, T>;

  /** Limit the pages. */
  readonly pages: number;

  /** Name what the list belongs to. */
  readonly subject: Subject;
};

/** Read a list up to its last page. It is null after a failure and at the limit of pages. */
const readWholeList = Effect.fn(function* <Subject, T>(
  source: VerifiedRead,
  { read, pages, subject }: WholeList<Subject, T>,
) {
  const items: T[] = [];

  for (let page = 1; page <= pages; page += 1) {
    const answer = yield* recordFailure(read(source, subject, page));

    if (Result.isFailure(answer)) {
      return null;
    }

    items.push(...answer.success.items);

    if (!answer.success.more) {
      return items;
    }
  }

  return null;
});

/** Detect a run that can have tested another commit than the listed one, such as a merge. */
function needsOrigin({ testsListedCommit }: RunPart) {
  return !testsListedCommit;
}

/** Find the newest time, or null when there is none. */
function newestOf(times: readonly number[]) {
  return times.length === 0 ? null : Math.max(...times);
}

/** Read the number of a change. */
function numberOf({ number }: SiblingChange) {
  return number;
}

/**
 * List the other changes to which a run of the head can belong. A change that was closed before the
 * inspected one was opened is none of them. One that was closed at the same time still counts,
 * because the order of equal times is unknown.
 */
function listOtherChanges(
  siblings: readonly SiblingChange[],
  own: number,
  { head, openedAt }: ChangeState,
): readonly number[] {
  /** Detect another change that had the same head while the inspected one was open. */
  function sharesHead(sibling: SiblingChange) {
    const isOther = sibling.number !== own;

    const wasOpen = sibling.closedAt === null || sibling.closedAt >= openedAt;

    return isOther && sibling.head === head && wasOpen;
  }

  const numbers = siblings.filter(sharesHead).map(numberOf);

  // A change can appear on two pages when another one is opened between their reads.
  return [...new Set(numbers)];
}

/**
 * Read what ties a workflow run to one change and to its present target. Both lists are read only
 * if a run can have tested another commit than the listed one.
 * @param source Verified target with its API.
 * @param reader Translation of the provider that serves the target.
 * @param change Inspected change with its first state.
 * @param runs Runs of the candidate.
 * @returns The origin. It is null when no run needs it, a read fails, a list exceeds its limit, the
 * host does not name the source branch, or the list of changes lacks the inspected one.
 */
export const readOrigin = Effect.fn(function* (
  source: VerifiedRead,
  reader: ChangeReader,
  { number, state }: OpenedChange,
  runs: readonly RunPart[],
) {
  const { openedAt, sourceLabel, sourceBranch } = state;

  const isUnnamed = sourceLabel === null || sourceBranch === null;

  const isUnreadable = isUnnamed || !runs.some(needsOrigin);

  if (isUnreadable) {
    return null;
  }

  const times = yield* readWholeList(source, {
    read: reader.retargets,
    pages: pageLimits.retargets,
    subject: number,
  });

  if (times === null) {
    return null;
  }

  const siblings = yield* readWholeList(source, {
    read: reader.sameSource,
    pages: pageLimits.sameSource,
    subject: sourceLabel,
  });

  // Without the inspected change the list belongs to another branch or is not up to date.
  const isUnproven = siblings === null || !siblings.map(numberOf).includes(number);

  if (isUnproven) {
    return null;
  }

  const origin: ChangeOrigin = {
    change: number,
    headBranch: sourceBranch,
    openedAt,
    retargetedAt: newestOf(times),
    otherChanges: listOtherChanges(siblings, number, state),
  };

  return origin;
});
