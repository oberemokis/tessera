/** Bound what all child sessions of one attempt may use together. */
export type ChildLimits = {
  /** Set the longest time from the start of the first child to the end of the last, in milliseconds. */
  readonly elapsedMs: number;

  /** Set the highest use of the model. */
  readonly cost: {
    /** Choose what is counted. */
    readonly unit:
      /** Count the cost that the service reports in US dollars. */
      | "usd"
      /** Count the tokens, which are known even for a model without a price. */
      | "tokens";

    /** Set the highest amount in this unit. */
    readonly atMost: number;
  };
};

/** What one session below the session of an attempt has used by itself. */
export type ChildUse = {
  /** Count the levels below the session of the attempt. A direct child has depth 1. */
  readonly depth: number;

  /** Say when the session was created, in milliseconds since the epoch. */
  readonly startedAt: number;

  /** Say when the session came to rest, in milliseconds since the epoch, or nothing while it works. */
  readonly endedAt: number | undefined;

  /** Hold its own cost in US dollars, without the sessions below it. */
  readonly cost: number;

  /** Hold its own tokens of every kind, without the sessions below it. */
  readonly tokens: number;
};

/** The limit that the children of an attempt have reached. */
export type ReachedLimit =
  /** A child has started a child of its own. */
  | "depth"
  /** A child used tokens without a price, so a limit in dollars cannot be judged. */
  | "unmeasured"
  /** The children together have used the highest amount. */
  | "cost"
  /** The children together have worked for the longest time. */
  | "elapsed";

/** Only direct children of the session of an attempt are allowed. */
const deepestLevel = 1;

/** Tell whether a limit bounds anything. Neither zero nor an infinite number does. */
function isPositive(limit: number) {
  return Number.isFinite(limit) && limit > 0;
}

/** Tell whether a length of time is a positive number of whole milliseconds. */
function isPositiveTime(elapsedMs: number) {
  return Number.isSafeInteger(elapsedMs) && isPositive(elapsedMs);
}

/**
 * Check the limits and copy them, so that a later change by the caller cannot widen them.
 * @param limits Limits as the caller wrote them.
 * @returns An equal copy. It throws when a limit bounds nothing.
 */
export function checkedLimits({ elapsedMs, cost }: ChildLimits): ChildLimits {
  const { unit, atMost } = cost;

  if (!isPositiveTime(elapsedMs)) {
    throw Error("Expected a positive whole number of milliseconds for child sessions");
  }

  if (!isPositive(atMost)) {
    throw Error("Expected a positive finite amount for child sessions");
  }

  return {
    elapsedMs,
    cost: {
      unit,
      atMost,
    },
  };
}

/** Tell whether a session lies below a direct child. */
function isTooDeep({ depth }: ChildUse) {
  return depth > deepestLevel;
}

/** Tell whether a session used tokens that have no price. */
function lacksPrice({ tokens, cost }: ChildUse) {
  return tokens > 0 && cost === 0;
}

/** Tell whether a limit in dollars cannot be judged, because a price is missing. */
function isUnmeasured(unit: ChildLimits["cost"]["unit"], uses: readonly ChildUse[]) {
  return unit === "usd" && uses.some(lacksPrice);
}

/** Add up what all children used in the unit of the limit. */
function totalUse(unit: ChildLimits["cost"]["unit"], uses: readonly ChildUse[]) {
  let total = 0;

  for (const { cost, tokens } of uses) {
    total += unit === "usd" ? cost : tokens;
  }

  return total;
}

/** Return when a session was created. */
function startOf({ startedAt }: ChildUse) {
  return startedAt;
}

/** Return the last moment that counts, which is now while any child still works. */
function lastMoment(uses: readonly ChildUse[], now: number) {
  let latest = Number.NEGATIVE_INFINITY;

  for (const { endedAt } of uses) {
    if (endedAt === undefined) {
      return now;
    }

    latest = Math.max(latest, endedAt);
  }

  return latest;
}

/** Measure the time of all children together. The clocks can disagree, but no time is negative. */
function elapsedTime(uses: readonly ChildUse[], now: number) {
  const start = Math.min(...uses.map(startOf));

  return Math.max(0, lastMoment(uses, now) - start);
}

/**
 * Judge what all children of an attempt have used together.
 * @param limits Checked limits of the stage.
 * @param uses What each session below the session of the attempt has used by itself.
 * @param now Current time in milliseconds since the epoch, from a clock that agrees with the service.
 * @returns The first reached limit in the order of its type, or nothing while every limit holds.
 */
export function judgeChildren(
  { elapsedMs, cost }: ChildLimits,
  uses: readonly ChildUse[],
  now: number,
): ReachedLimit | undefined {
  if (uses.length === 0) {
    return undefined;
  }

  if (uses.some(isTooDeep)) {
    return "depth";
  }

  if (isUnmeasured(cost.unit, uses)) {
    return "unmeasured";
  }

  if (totalUse(cost.unit, uses) >= cost.atMost) {
    return "cost";
  }

  if (elapsedTime(uses, now) >= elapsedMs) {
    return "elapsed";
  }

  return undefined;
}
