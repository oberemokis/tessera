import { Effect, Result } from "effect";
import type { Section } from "./change-inspection.ts";
import type { ReadRefusal, RepositoryFailure } from "./repository-host.ts";

/** Describe how much of a part was read, without its items. */
export type Extent = Omit<Section<unknown>, "items">;

/** Describe a part that a limit of this inspection ended. */
export const limited: Extent = {
  coverage: "truncated",
  reason: "limit",
};

/** Describe a part that was read completely. */
export const whole: Extent = {
  coverage: "complete",
};

/** Describe a part without a usable answer and without a known reason. */
export const unanswered: Extent = {
  coverage: "unavailable",
};

/** Describe a part whose items do not match the count of the host. */
export const miscounted: Extent = {
  coverage: "truncated",
  reason: "count",
};

/** Replace a part whose items could belong to two states. */
export const discarded: Section<never> = {
  coverage: "unavailable",
  reason: "changed",
  items: [],
};

/** Translate the failures that have a reason of their own. Any other one is unanswered. */
const failedExtents = new Map<RepositoryFailure["reason"], Extent>([
  [
    "Refused",
    {
      coverage: "forbidden",
      reason: "refused",
    },
  ],
  [
    "RateLimited",
    {
      coverage: "unavailable",
      reason: "rateLimited",
    },
  ],
  [
    "InvalidReport",
    {
      coverage: "unavailable",
      reason: "invalid",
    },
  ],
  ["Exhausted", limited],
]);

/**
 * Translate the failure of a read into the extent of a part without items.
 * @param failure Failure of the host.
 * @returns The coverage and its reason, if the failure has one.
 */
export function failedExtent({ reason }: RepositoryFailure) {
  return failedExtents.get(reason) ?? unanswered;
}

/**
 * Keep the reason of an extent, but state that some items were read.
 * @param extent Extent of a part that lacks something.
 * @returns The same reason with the coverage `truncated`.
 */
export function truncate(extent: Extent): Extent {
  return {
    ...extent,
    coverage: "truncated",
  };
}

/** List the failures that no coverage can express, because they concern every other part too. */
const finalReasons = new Set<RepositoryFailure["reason"]>(["UnsafeTransport", "Changed"]);

/**
 * Return a failure of the host as a value, so that it can become coverage. A withdrawn access and
 * an unsafe connection stay failures, because no later read is permitted either. Another repository
 * than the verified one stays a failure too, because nothing that was read belongs to it.
 * @param read Read that can fail.
 * @returns The answer or the failure of the host.
 */
export function recordFailure<A>(
  read: Effect.Effect<A, ReadRefusal>,
): Effect.Effect<Result.Result<A, RepositoryFailure>, ReadRefusal> {
  /** Keep the answer. */
  function accept(answer: A): Result.Result<A, RepositoryFailure> {
    return Result.succeed(answer);
  }

  /** Record every failure except a final one. */
  function record(
    failure: RepositoryFailure,
  ): Effect.Effect<Result.Result<A, RepositoryFailure>, RepositoryFailure> {
    return finalReasons.has(failure.reason)
      ? Effect.fail(failure)
      : Effect.succeed(Result.fail(failure));
  }

  return read.pipe(Effect.map(accept), Effect.catchTag("RepositoryFailure", record));
}

/** Select the items of a part. */
function itemsOf<T>({ items }: Section<T>) {
  return items;
}

/** List the items of several parts in order. */
function joinItems<T>(sections: readonly Section<T>[]): readonly T[] {
  return sections.flatMap(itemsOf);
}

/**
 * Detect a part whose items were all read.
 * @param extent Extent of the part. The part itself can be passed too.
 * @returns Whether a missing item permits a conclusion.
 */
export function isComplete({ coverage }: Extent) {
  return coverage === "complete";
}

/** Find the first part that lacks something. */
function findGap(extents: readonly Extent[]) {
  /** Detect a part that lacks something. */
  function hasGap(extent: Extent) {
    return !isComplete(extent);
  }

  return extents.find(hasGap);
}

/**
 * Join an extent with the items of a part, such as the translated items of the same part.
 * @param extent Extent to keep. A complete part can be passed too, and its own items are dropped.
 * @param items Items of the new part.
 * @returns The part with this extent and these items.
 */
export function replaceItems<T>(extent: Extent, items: readonly T[]): Section<T> {
  return {
    ...extent,
    items,
  };
}

/**
 * Keep the items of a complete part, but permit no conclusion from a missing one.
 * @param section Part to doubt. An incomplete one keeps the reason that it has.
 * @param extent Extent whose reason explains the doubt.
 * @returns The part, which is never complete.
 */
export function doubt<T>(section: Section<T>, extent: Extent): Section<T> {
  if (!isComplete(section)) {
    return section;
  }

  return replaceItems(truncate(extent), section.items);
}

/**
 * Join several lists to one part, which is complete only if every list is.
 * @param sections Lists in the order of their items.
 * @returns All items with the extent of the first list that lacks something.
 */
export function joinSections<T>(sections: readonly Section<T>[]): Section<T> {
  const items = joinItems(sections);

  const gap = findGap(sections);

  if (!gap) {
    return {
      ...whole,
      items,
    };
  }

  const extent = items.length > 0 ? truncate(gap) : gap;

  return {
    ...extent,
    items,
  };
}
