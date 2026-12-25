import { expect, test } from "vitest";
import { sha256 } from "../digest.ts";
import { type ChildLimits, type ChildUse, checkedLimits, judgeChildren } from "./child-limits.ts";
import type { RestrictedRoute } from "./opencode-settings.ts";
import { openCode, openCodeExecutor, type Options } from "./opencode.ts";

/** Allow up to one hundred tokens and one second. */
const tokenLimits: ChildLimits = {
  elapsedMs: 1000,
  cost: {
    unit: "tokens",
    atMost: 100,
  },
};

/** Allow up to two dollars and one second. */
const dollarLimits: ChildLimits = {
  elapsedMs: 1000,
  cost: {
    unit: "usd",
    atMost: 2,
  },
};

/** Describe a direct child that rested at once and used nothing, changed by the given fields. */
function childUse(changes: Partial<ChildUse> = {}): ChildUse {
  return {
    depth: 1,
    startedAt: 5000,
    endedAt: 5000,
    cost: 0,
    tokens: 0,
    ...changes,
  };
}

/** Require the answer about the given use. */
function expectJudged(observed: ReturnType<typeof judgeChildren>, expected: typeof observed) {
  expect(observed).toBe(expected);
}

test(
  "reach no limit without any child",
  /** A stage that started no child has used nothing, also long after its start. */
  function judgeNoUse() {
    expectJudged(judgeChildren(tokenLimits, [], 1_000_000), undefined);
  },
);

/** One use of a single child and the answer about it. */
type SingleUse = {
  /** State the behavior that the case proves. */
  readonly title: string;

  /** Bound the child. */
  readonly limits: ChildLimits;

  /** Say what the child has used. */
  readonly use: ChildUse;

  /** Name the reached limit, or nothing. */
  readonly expected: ReturnType<typeof judgeChildren>;
};

/** Each limit just not reached beside the same limit reached at its value. */
const singleUses: readonly SingleUse[] = [
  {
    title: "allow one token less than the limit",
    limits: tokenLimits,
    use: childUse({
      tokens: 99,
    }),
    expected: undefined,
  },
  {
    title: "reach the token limit at its value",
    limits: tokenLimits,
    use: childUse({
      tokens: 100,
    }),
    expected: "cost",
  },
  {
    title: "allow a cost below the limit in dollars",
    limits: dollarLimits,
    use: childUse({
      tokens: 10,
      cost: 1.5,
    }),
    expected: undefined,
  },
  {
    title: "reach the dollar limit at its value",
    limits: dollarLimits,
    use: childUse({
      tokens: 10,
      cost: 2,
    }),
    expected: "cost",
  },
  {
    title: "allow one millisecond less than the longest time",
    limits: tokenLimits,
    use: childUse({
      startedAt: 5000,
      endedAt: 5999,
    }),
    expected: undefined,
  },
  {
    title: "reach the time limit at its value",
    limits: tokenLimits,
    use: childUse({
      startedAt: 5000,
      endedAt: 6000,
    }),
    expected: "elapsed",
  },
  {
    title: "allow a direct child",
    limits: tokenLimits,
    use: childUse({
      depth: 1,
    }),
    expected: undefined,
  },
  {
    title: "reach the depth limit with a child of a child",
    limits: tokenLimits,
    use: childUse({
      depth: 2,
    }),
    expected: "depth",
  },
  {
    title: "leave a cost in dollars unmeasured for tokens without a price",
    limits: dollarLimits,
    use: childUse({
      tokens: 10,
    }),
    expected: "unmeasured",
  },
  {
    title: "measure nothing missing for a child without tokens and cost",
    limits: dollarLimits,
    use: childUse(),
    expected: undefined,
  },
  {
    title: "allow tokens without a price below a limit in tokens",
    limits: tokenLimits,
    use: childUse({
      tokens: 10,
    }),
    expected: undefined,
  },
  {
    title: "judge tokens without a price against a limit in tokens",
    limits: tokenLimits,
    use: childUse({
      tokens: 100,
      cost: 0,
    }),
    expected: "cost",
  },
];

for (const { title, limits, use, expected } of singleUses) {
  test(
    title,
    /** A limit is reached at its value and not before. */
    function judgeSingleUse() {
      expectJudged(judgeChildren(limits, [use], 1_000_000), expected);
    },
  );
}

for (const { unit, limits, use } of [
  {
    unit: "tokens",
    limits: tokenLimits,
    use: childUse({
      tokens: 50,
    }),
  },
  {
    unit: "dollars",
    limits: dollarLimits,
    use: childUse({
      tokens: 10,
      cost: 1,
    }),
  },
]) {
  test(
    `add up the ${unit} of two children that are each below the limit`,
    /** The limit bounds all children of the attempt together. */
    function judgeSum() {
      expectJudged(judgeChildren(limits, [use], 5000), undefined);

      expectJudged(judgeChildren(limits, [use, use], 5000), "cost");
    },
  );
}

test(
  "count the time from the earliest start to now while one child works",
  /** The earliest start is not the first use, and it belongs to a child at rest. */
  function judgeWorkingTime() {
    const uses = [
      childUse({
        startedAt: 1500,
        endedAt: undefined,
      }),
      childUse({
        startedAt: 1000,
        endedAt: 1100,
      }),
    ];

    expectJudged(judgeChildren(tokenLimits, uses, 1999), undefined);

    expectJudged(judgeChildren(tokenLimits, uses, 2000), "elapsed");
  },
);

test(
  "count the time up to the latest end when all children rest",
  /** The time after the last rest does not count, and the latest end is not the last use. */
  function judgeRestingTime() {
    const uses = [
      childUse({
        startedAt: 1500,
        endedAt: 1900,
      }),
      childUse({
        startedAt: 1000,
        endedAt: 1200,
      }),
    ];

    /** Bound the time alone by the given length. */
    function lasting(elapsedMs: number): ChildLimits {
      return {
        ...tokenLimits,
        elapsedMs,
      };
    }

    expectJudged(judgeChildren(lasting(901), uses, 1_000_000), undefined);

    expectJudged(judgeChildren(lasting(900), uses, 1_000_000), "elapsed");
  },
);

test(
  "count a start after now as no time",
  /** The clock of the service can be ahead of the clock of the adapter. */
  function judgeEarlyNow() {
    const uses = [
      childUse({
        startedAt: 5000,
        endedAt: undefined,
      }),
    ];

    const shortest: ChildLimits = {
      ...tokenLimits,
      elapsedMs: 1,
    };

    expectJudged(judgeChildren(shortest, uses, 1000), undefined);
  },
);

// This child has used two seconds, which is more than any of the limits above allows.
const slow = childUse({
  startedAt: 1000,
  endedAt: 3000,
});

/** Several reached limits and the one that names the answer. */
type ReachedTogether = {
  /** State the behavior that the case proves. */
  readonly title: string;

  /** Hold the uses that reach several limits. */
  readonly uses: readonly ChildUse[];

  /** Name the first limit in the order of the answers. */
  readonly expected: ReturnType<typeof judgeChildren>;
};

/** Each case drops the first reached limit of the case before it. */
const reachedTogether: readonly ReachedTogether[] = [
  {
    title: "name the depth before every other reached limit",
    uses: [
      slow,
      childUse({
        tokens: 10,
      }),
      childUse({
        depth: 2,
        tokens: 10,
        cost: 5,
      }),
    ],
    expected: "depth",
  },
  {
    title: "name the unmeasured cost before the reached cost and time",
    uses: [
      slow,
      childUse({
        tokens: 10,
      }),
      childUse({
        tokens: 10,
        cost: 5,
      }),
    ],
    expected: "unmeasured",
  },
  {
    title: "name the cost before the reached time",
    uses: [
      slow,
      childUse({
        tokens: 10,
        cost: 5,
      }),
    ],
    expected: "cost",
  },
  {
    title: "name the time when nothing else is reached",
    uses: [slow],
    expected: "elapsed",
  },
];

for (const { title, uses, expected } of reachedTogether) {
  test(
    title,
    /** The answers have one fixed order. */
    function judgeOrder() {
      expectJudged(judgeChildren(dollarLimits, uses, 1_000_000), expected);
    },
  );
}

/** Limits that the test can still change after it has handed them over. */
type ChangeableLimits = {
  /** Longest time of the children in milliseconds. */
  elapsedMs: number;

  /** Highest use of the children. */
  cost: {
    /** Say what is counted. */
    unit: ChildLimits["cost"]["unit"];

    /** Highest amount. */
    atMost: number;
  };
};

/** Write new limits that the test can change. */
function changeableLimits(): ChangeableLimits {
  return {
    elapsedMs: 1000,
    cost: {
      unit: "tokens",
      atMost: 100,
    },
  };
}

/** Change every field of the limits. */
function changeLimits(limits: ChangeableLimits) {
  limits.elapsedMs = 2000;

  limits.cost.unit = "usd";

  limits.cost.atMost = 200;
}

/** Require an equal value. */
function expectEqualValue(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

test(
  "return an equal copy of the limits that a later change does not reach",
  /** The caller must not widen limits that it has handed over. */
  function copyLimits() {
    const input = changeableLimits();

    const checked = checkedLimits(input);

    expectEqualValue(checked, changeableLimits());

    changeLimits(input);

    expectEqualValue(checked, changeableLimits());
  },
);

test(
  "accept a fractional highest amount",
  /** A cost in dollars is often below one. */
  function acceptFraction() {
    const limits: ChildLimits = {
      elapsedMs: 1,
      cost: {
        unit: "usd",
        atMost: 0.5,
      },
    };

    expectEqualValue(checkedLimits(limits), limits);
  },
);

/** Require a refusal of limits that bound nothing. */
function expectRefused(build: () => unknown) {
  expect(build).toThrow(Error);
}

/** Times that bound nothing. */
const unboundedTimes = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53];

for (const elapsedMs of unboundedTimes) {
  test(
    `refuse a longest time of ${elapsedMs} milliseconds`,
    /** The time has to be a positive safe integer. */
    function refuseTime() {
      /** Check limits with this time. */
      function check() {
        return checkedLimits({
          ...tokenLimits,
          elapsedMs,
        });
      }

      expectRefused(check);
    },
  );
}

/** Amounts that bound nothing. */
const unboundedAmounts = [0, -1, Number.NaN, Number.POSITIVE_INFINITY];

for (const atMost of unboundedAmounts) {
  test(
    `refuse a highest amount of ${atMost}`,
    /** The amount has to be a positive finite number. */
    function refuseAmount() {
      /** Check limits with this amount. */
      function check() {
        return checkedLimits({
          ...tokenLimits,
          cost: {
            unit: "tokens",
            atMost,
          },
        });
      }

      expectRefused(check);
    },
  );
}

// Registration contacts no service, so nothing has to listen at this address.
const serviceAddress = "http://127.0.0.1:4096";

/** What a registration gets before the host knows the place of the work. */
const executorOptions = {
  baseUrl: serviceAddress,
  headers: {},
  model: {
    id: "fixture",
    providerID: "probe",
  },

  /** Permit every action. */
  allow: () => true,
};

/** The place of one binding. */
const place = {
  directory: "/checkout",
  workspace: "left",
};

/** What an adapter for one place gets. */
const adapterOptions: Options = {
  ...executorOptions,
  ...place,
};

/** An approved route, which excludes limits for children. */
const route: RestrictedRoute = {
  restriction: {
    stage: "STAGE-build",
    optional: [],
  },
  agent: "reviewer",
  tools: ["read"],
  skills: [],
  servers: [],
  instructions: [],
  warming: false,
  settingsDigest: sha256("compiled settings"),
};

/** A registration that must fail beside one that differs from it in a single way. */
type RefusedRegistration = {
  /** State the behavior that the case proves. */
  readonly title: string;

  /** Hold the settings that a registration takes. */
  readonly accepted: Pick<Options, "children">;

  /** Hold the settings that a registration refuses. */
  readonly refused: Pick<
    Options,
    /** Bound the children. */
    | "children"
    /** Restrict the stage. */
    | "restricted"
  >;
};

/** The registrations that fail, each with its control. */
const refusedRegistrations: readonly RefusedRegistration[] = [
  {
    title: "refuse limits for children together with a restricted route",
    accepted: {
      children: tokenLimits,
    },
    refused: {
      children: tokenLimits,
      restricted: route,
    },
  },
  {
    title: "refuse a longest time of 0 at registration",
    accepted: {
      children: tokenLimits,
    },
    refused: {
      children: {
        ...tokenLimits,
        elapsedMs: 0,
      },
    },
  },
  {
    title: "refuse a highest amount of 0 at registration",
    accepted: {
      children: tokenLimits,
    },
    refused: {
      children: {
        ...tokenLimits,
        cost: {
          unit: "tokens",
          atMost: 0,
        },
      },
    },
  },
];

for (const { title, accepted, refused } of refusedRegistrations) {
  test(
    title,
    /** Both registrations fail at the call, before any layer or binding is built. */
    function refuseRegistration() {
      /** Register an executor with the accepted settings. */
      function registerAccepted() {
        return openCodeExecutor({
          ...executorOptions,
          ...accepted,
        });
      }

      /** Register an executor with the refused settings. */
      function registerRefused() {
        return openCodeExecutor({
          ...executorOptions,
          ...refused,
        });
      }

      /** Build an adapter with the accepted settings. */
      function openAccepted() {
        return openCode({
          ...adapterOptions,
          ...accepted,
        });
      }

      /** Build an adapter with the refused settings. */
      function openRefused() {
        return openCode({
          ...adapterOptions,
          ...refused,
        });
      }

      expectAccepted(registerAccepted);

      expectAccepted(openAccepted);

      expectRefused(registerRefused);

      expectRefused(openRefused);
    },
  );
}

/** Require settings that a registration takes. */
function expectAccepted(build: () => unknown) {
  expect(build).not.toThrow();
}

/** Read the identity of an executor with these limits, or without any, for one place. */
function identityWith(children?: ChildLimits) {
  const options = children
    ? {
        ...executorOptions,
        children,
      }
    : executorOptions;

  return openCodeExecutor(options).identity(place);
}

// This is the identity of an executor before limits existed, so old runs still find their binding.
const plainIdentity = [serviceAddress, "/checkout", "left", "probe", "fixture"];

test(
  "keep the identity of an executor without limits for children",
  /** An absent key adds nothing to the identity. */
  function keepIdentity() {
    expectEqualValue(identityWith(), plainIdentity);
  },
);

/** Require an identity that starts like the plain one and says more. */
function expectExtendedIdentity(observed: readonly unknown[]) {
  expect(observed.length).toBeGreaterThan(plainIdentity.length);

  expect(observed.slice(0, plainIdentity.length)).toEqual(plainIdentity);
}

/** Require that no two identities are equal. */
function expectDistinct(identities: readonly unknown[]) {
  expect(new Set(identities.map(asText)).size).toBe(identities.length);
}

/** Write a value as text, so that equal values compare as equal. */
function asText(value: unknown) {
  return JSON.stringify(value);
}

test(
  "name each limit and unit in the identity of an executor",
  /** A changed limit needs another approval. Equal limits find the same binding again. */
  function identifyLimits() {
    const identities = [
      identityWith(tokenLimits),
      identityWith({
        ...tokenLimits,
        elapsedMs: 2000,
      }),
      identityWith({
        ...tokenLimits,
        cost: {
          unit: "tokens",
          atMost: 200,
        },
      }),
      identityWith({
        ...tokenLimits,
        cost: {
          unit: "usd",
          atMost: 100,
        },
      }),
    ];

    for (const identity of identities) {
      expectExtendedIdentity(identity);
    }

    expectDistinct(identities);

    expectEqualValue(identityWith(changeableLimits()), identityWith(tokenLimits));
  },
);

test(
  "keep the identity of an executor when the caller changes the limits later",
  /** Registration copies the limits, like the route. */
  function copyRegisteredLimits() {
    const children = changeableLimits();

    const executor = openCodeExecutor({
      ...executorOptions,
      children,
    });

    const registered = executor.identity(place);

    changeLimits(children);

    expectEqualValue(executor.identity(place), registered);

    expectEqualValue(registered, identityWith(changeableLimits()));
  },
);
