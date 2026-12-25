import { Result, Schema as S } from "effect";
import { describe, expect, test } from "vitest";
import type { SecretReference } from "./secrets.ts";
import {
  admitEvent,
  DeliveryRefusal,
  EventKind,
  type ReceivedEvent,
  statusOf,
  Subscription,
  usableSecrets,
} from "./subscription.ts";

const now = 1_800_000_000_000;

// The aliases sort against their age, so a sorted result would not pass as newest first.
const newSecret: SecretReference = {
  owner: "harness",
  id: "webhook-zulu",
};

const oldSecret: SecretReference = {
  owner: "harness",
  id: "webhook-alpha",
};

const limits: Subscription["limits"] = {
  bodyBytes: 1_048_576,
  backlog: 100,
  retentionMs: 86_400_000,
  freshnessMs: 300_000,
};

/** Name a key and the time at which it ends, or no end. */
function keyUntil(secret: SecretReference, until: number | null) {
  return {
    secret,
    until,
  };
}

const subscription: Subscription = {
  id: "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6",
  projectId: "PROJECT-a",
  provider: "github",
  apiRoot: "https://api.github.com",
  repositoryId: "101",
  kinds: ["issue", "change", "push", "ci"],
  secrets: [keyUntil(newSecret, null)],
  revoked: false,
  limits,
};

/** Build the subscription of the tests with some fields replaced. */
function subscriptionWith(changes: Partial<Subscription> = {}): Subscription {
  return {
    ...subscription,
    ...changes,
  };
}

/** The decision returns exactly this value. */
function expectValue(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Describe one set of keys and what the receiver may try. */
type SecretsCase = {
  /** Name the set in the case title. */
  readonly name: string;

  /** Replace fields of the subscription. */
  readonly changes: Partial<Subscription>;

  /** Name the aliases that the API, a host or an agent use. */
  readonly reserved: readonly string[];

  /** Expect exactly these references, newest first. */
  readonly usable: readonly SecretReference[];
};

describe(
  "usableSecrets",
  /** Choose the keys that may prove a delivery. */ function describeUsableSecrets() {
    test.each<SecretsCase>([
      {
        name: "one key without an end",
        changes: {},
        reserved: [],
        usable: [newSecret],
      },
      {
        name: "one key before its end",
        changes: {
          secrets: [keyUntil(newSecret, now + 1)],
        },
        reserved: [],
        usable: [newSecret],
      },
      {
        name: "one key at its end",
        changes: {
          secrets: [keyUntil(newSecret, now)],
        },
        reserved: [],
        usable: [],
      },
      {
        name: "the new key and the old one before its end",
        changes: {
          secrets: [keyUntil(newSecret, null), keyUntil(oldSecret, now + 1)],
        },
        reserved: [],
        usable: [newSecret, oldSecret],
      },
      {
        name: "the old key exactly at its end",
        changes: {
          secrets: [keyUntil(newSecret, null), keyUntil(oldSecret, now)],
        },
        reserved: [],
        usable: [newSecret],
      },
      {
        name: "the old key after its end",
        changes: {
          secrets: [keyUntil(newSecret, null), keyUntil(oldSecret, now - 1)],
        },
        reserved: [],
        usable: [newSecret],
      },
      {
        name: "a revoked subscription",
        changes: {
          secrets: [keyUntil(newSecret, null), keyUntil(oldSecret, now + 1)],
          revoked: true,
        },
        reserved: [],
        usable: [],
      },
      {
        name: "a reserved new alias",
        changes: {
          secrets: [keyUntil(newSecret, null), keyUntil(oldSecret, now + 1)],
        },
        reserved: ["webhook-zulu"],
        usable: [oldSecret],
      },
      {
        name: "a reserved old alias",
        changes: {
          secrets: [keyUntil(newSecret, null), keyUntil(oldSecret, now + 1)],
        },
        reserved: ["webhook-alpha"],
        usable: [newSecret],
      },
      {
        name: "a reserved alias that is the only one",
        changes: {},
        reserved: ["webhook-zulu"],
        usable: [],
      },
      {
        name: "a reserved alias of another owner",
        changes: {
          secrets: [
            keyUntil(
              {
                owner: "runtime",
                id: "webhook-zulu",
              },
              null,
            ),
          ],
        },
        reserved: ["webhook-zulu"],
        usable: [],
      },
      {
        name: "reserved aliases that only resemble its own",
        changes: {},
        reserved: ["webhook", "webhook-zulu-2"],
        usable: [newSecret],
      },
    ])(
      "give the usable keys for $name",
      /** Only a current key of its own alias remains. */
      function chooseKeys({ changes, reserved, usable }) {
        expectValue(usableSecrets(subscriptionWith(changes), now, new Set(reserved)), usable);
      },
    );
  },
);

// GitHub signs no time, so the matching event carries none.
const event: ReceivedEvent = {
  deliveryId: "delivery-1",
  kind: "push",
  repositoryId: "101",
  object: null,
  revision: "a".repeat(40),
  action: null,
  signedAt: null,
};

/** Build the matching event with some fields replaced. */
function eventWith(changes: Partial<ReceivedEvent> = {}): ReceivedEvent {
  return {
    ...event,
    ...changes,
  };
}

/** Name the differences from the matching pair and the refusal that they cause. */
type RefusedCase = {
  /** Name the difference in the case title. */
  readonly name: string;

  /** Replace fields of the subscription. */
  readonly subscriptionChanges: Partial<Subscription>;

  /** Replace fields of the event. */
  readonly eventChanges: Partial<ReceivedEvent>;

  /** Expect this refusal. */
  readonly refusal: typeof DeliveryRefusal.Type;
};

/** Name one signed time and the judgement on it. */
type FreshnessCase = {
  /** Name the time in the case title. */
  readonly name: string;

  /** Set the allowed distance from now, in milliseconds. */
  readonly freshnessMs: number;

  /** Supply the signed time in epoch milliseconds, or null without one. */
  readonly signedAt: number | null;

  /** Expect this refusal, or nothing for an admitted event. */
  readonly refusal:
    /** The time is too far from now. */
    | "stale"
    /** The time refuses nothing. */
    | undefined;
};

describe(
  "admitEvent",
  /** Judge an event whose signature is already proven. */ function describeAdmitEvent() {
    test.each<ReceivedEvent["kind"]>(["issue", "change", "push", "ci"])(
      "give nothing for a matching event of the kind %s",
      /** The subscription allows this kind alone. */
      function admitAllowedKind(kind) {
        const allowed = subscriptionWith({
          kinds: [kind],
        });

        const matching = eventWith({
          kind,
        });

        expectValue(admitEvent(allowed, matching, now), undefined);
      },
    );

    test.each<RefusedCase>([
      {
        name: "another repository",
        subscriptionChanges: {},
        eventChanges: {
          repositoryId: "202",
        },
        refusal: "repository",
      },
      {
        name: "a repository ID that begins with the adopted one",
        subscriptionChanges: {},
        eventChanges: {
          repositoryId: "1010",
        },
        refusal: "repository",
      },
      {
        name: "a repository ID that the adopted one begins with",
        subscriptionChanges: {},
        eventChanges: {
          repositoryId: "10",
        },
        refusal: "repository",
      },
      {
        name: "a kind that is not allowed",
        subscriptionChanges: {
          kinds: ["issue", "change", "ci"],
        },
        eventChanges: {},
        refusal: "kind",
      },
      {
        name: "an empty list of kinds",
        subscriptionChanges: {
          kinds: [],
        },
        eventChanges: {},
        refusal: "kind",
      },
      {
        name: "a revoked subscription",
        subscriptionChanges: {
          revoked: true,
        },
        eventChanges: {},
        refusal: "unauthenticated",
      },
    ])(
      "refuse $name",
      /** One difference turns the admitted pair into a refused one. */
      function refuseDifference({ subscriptionChanges, eventChanges, refusal }) {
        const refused = admitEvent(
          subscriptionWith(subscriptionChanges),
          eventWith(eventChanges),
          now,
        );

        const accepted = admitEvent(subscription, event, now);

        expectValue([refused, accepted], [refusal, undefined]);
      },
    );

    test.each<FreshnessCase>([
      {
        name: "exactly the limit in the past",
        freshnessMs: 300_000,
        signedAt: now - 300_000,
        refusal: undefined,
      },
      {
        name: "one millisecond beyond the limit in the past",
        freshnessMs: 300_000,
        signedAt: now - 300_001,
        refusal: "stale",
      },
      {
        name: "exactly the limit in the future",
        freshnessMs: 300_000,
        signedAt: now + 300_000,
        refusal: undefined,
      },
      {
        name: "one millisecond beyond the limit in the future",
        freshnessMs: 300_000,
        signedAt: now + 300_001,
        refusal: "stale",
      },
      {
        name: "exactly a shorter limit",
        freshnessMs: 1000,
        signedAt: now - 1000,
        refusal: undefined,
      },
      {
        name: "beyond a shorter limit",
        freshnessMs: 1000,
        signedAt: now - 1001,
        refusal: "stale",
      },
      {
        name: "no signed time",
        freshnessMs: 1000,
        signedAt: null,
        refusal: undefined,
      },
    ])(
      "judge the freshness of $name",
      /** The limit of the subscription counts in both directions. */
      function judgeFreshness({ freshnessMs, signedAt, refusal }) {
        const signed = subscriptionWith({
          provider: "gitlab",
          limits: {
            ...limits,
            freshnessMs,
          },
        });

        const timed = eventWith({
          signedAt,
        });

        expectValue(admitEvent(signed, timed, now), refusal);
      },
    );

    test.each<RefusedCase>([
      {
        name: "revocation before a stale time",
        subscriptionChanges: {
          revoked: true,
          kinds: [],
        },
        eventChanges: {
          signedAt: now - 300_001,
          repositoryId: "202",
        },
        refusal: "unauthenticated",
      },
      {
        name: "a stale time before another repository",
        subscriptionChanges: {
          kinds: [],
        },
        eventChanges: {
          signedAt: now - 300_001,
          repositoryId: "202",
        },
        refusal: "stale",
      },
      {
        name: "another repository before a refused kind",
        subscriptionChanges: {
          kinds: [],
        },
        eventChanges: {
          repositoryId: "202",
        },
        refusal: "repository",
      },
    ])(
      "report $name",
      /** Several causes hold and the first of the order is reported. */
      function reportFirstCause({ subscriptionChanges, eventChanges, refusal }) {
        expectValue(
          admitEvent(subscriptionWith(subscriptionChanges), eventWith(eventChanges), now),
          refusal,
        );
      },
    );
  },
);

/** Name an outcome of a delivery and its HTTP status. */
type StatusCase = {
  /** Supply what happened to the delivery. */
  readonly outcome: Parameters<typeof statusOf>[0];

  /** Expect this status. */
  readonly status: number;
};

describe(
  "statusOf",
  /** Turn an outcome into an HTTP status. */ function describeStatusOf() {
    test.each<StatusCase>([
      {
        outcome: "accepted",
        status: 202,
      },
      {
        outcome: "duplicate",
        status: 202,
      },
      {
        outcome: "failed",
        status: 503,
      },
      {
        outcome: "unauthenticated",
        status: 401,
      },
      {
        outcome: "stale",
        status: 401,
      },
      {
        outcome: "oversized",
        status: 413,
      },
      {
        outcome: "malformed",
        status: 400,
      },
      {
        outcome: "repository",
        status: 403,
      },
      {
        outcome: "kind",
        status: 403,
      },
      {
        outcome: "backlog",
        status: 503,
      },
      {
        outcome: "conflict",
        status: 409,
      },
    ])(
      "answer $outcome with $status",
      /** Each outcome has one status. */
      function answerOutcome({ outcome, status }) {
        expectValue(statusOf(outcome), status);
      },
    );

    test(
      "answer a revoked subscription like an unproven delivery",
      /** A caller learns nothing about which subscriptions exist. */
      function hideRevocation() {
        const revoked = subscriptionWith({
          revoked: true,
        });

        const refusal = admitEvent(revoked, event, now);

        expectValue(
          [refusal, statusOf(refusal ?? "accepted"), statusOf("unauthenticated")],
          ["unauthenticated", 401, 401],
        );
      },
    );
  },
);

/** Name a refused value and its accepted neighbour. */
type LiteralCase = {
  /** Supply a value that the schema refuses. */
  readonly refused: string;

  /** Supply the closest value that the schema accepts. */
  readonly accepted: string;
};

/** Tell whether the schema of kinds accepts a value. */
function isKind(value: unknown) {
  return Result.isSuccess(S.decodeUnknownResult(EventKind)(value));
}

/** Tell whether the schema of refusals accepts a value. */
function isRefusal(value: unknown) {
  return Result.isSuccess(S.decodeUnknownResult(DeliveryRefusal)(value));
}

describe(
  "EventKind",
  /** Name the kinds that a subscription can allow. */ function describeEventKind() {
    test(
      "declare exactly four kinds",
      /** No further literal is accepted. */
      function declareKinds() {
        expectValue([...EventKind.literals].sort(), ["change", "ci", "issue", "push"]);
      },
    );

    test.each<LiteralCase>([
      {
        refused: "issues",
        accepted: "issue",
      },
      {
        refused: "pull_request",
        accepted: "change",
      },
      {
        refused: "Push",
        accepted: "push",
      },
      {
        refused: "ping",
        accepted: "ci",
      },
    ])(
      "refuse $refused and accept $accepted",
      /** A name of a host is no kind. */
      function judgeKind({ refused, accepted }) {
        expectValue([isKind(refused), isKind(accepted)], [false, true]);
      },
    );
  },
);

describe(
  "DeliveryRefusal",
  /** Name why a delivery is refused. */ function describeDeliveryRefusal() {
    test(
      "declare exactly eight refusals",
      /** No further literal is accepted. */
      function declareRefusals() {
        expectValue([...DeliveryRefusal.literals].sort(), [
          "backlog",
          "conflict",
          "kind",
          "malformed",
          "oversized",
          "repository",
          "stale",
          "unauthenticated",
        ]);
      },
    );

    test.each<LiteralCase>([
      {
        refused: "accepted",
        accepted: "unauthenticated",
      },
      {
        refused: "duplicate",
        accepted: "conflict",
      },
      {
        refused: "failed",
        accepted: "backlog",
      },
      {
        refused: "unauthorized",
        accepted: "unauthenticated",
      },
    ])(
      "refuse $refused and accept $accepted",
      /** An outcome that is no refusal stays outside. */
      function judgeRefusal({ refused, accepted }) {
        expectValue([isRefusal(refused), isRefusal(accepted)], [false, true]);
      },
    );
  },
);

/** Tell whether the schema accepts the subscription of the tests with some fields replaced. */
function isSubscription(changes: object) {
  return Result.isSuccess(
    S.decodeUnknownResult(Subscription)({
      ...subscription,
      ...changes,
    }),
  );
}

/** Name the changes of the limits of the subscription of the tests. */
function withLimits(changes: Partial<Subscription["limits"]>) {
  return {
    limits: {
      ...limits,
      ...changes,
    },
  };
}

/** Name a refused subscription and its accepted neighbour. */
type ShapeCase = {
  /** Name the refused value in the case title. */
  readonly name: string;

  /** Supply the fields that the schema refuses. */
  readonly refused: object;

  /** Supply the closest fields that the schema accepts. */
  readonly accepted: object;
};

describe(
  "Subscription",
  /** Decode an adopted subscription. */ function describeSubscription() {
    test.each<ShapeCase>([
      {
        name: "an ID of 31 characters",
        refused: {
          id: "a".repeat(31),
        },
        accepted: {
          id: "a".repeat(32),
        },
      },
      {
        name: "an ID with a hyphen",
        refused: {
          id: `${"a".repeat(31)}-`,
        },
        accepted: {
          id: `${"a".repeat(31)}Z`,
        },
      },
      {
        name: "an ID with an underscore",
        refused: {
          id: `${"a".repeat(31)}_`,
        },
        accepted: {
          id: `${"a".repeat(31)}9`,
        },
      },
      {
        name: "an ID with a slash",
        refused: {
          id: `${"a".repeat(32)}/`,
        },
        accepted: {
          id: "a".repeat(64),
        },
      },
      {
        name: "an ID with a letter outside ASCII",
        refused: {
          id: `${"a".repeat(31)}é`,
        },
        accepted: {
          id: `${"a".repeat(31)}e`,
        },
      },
      {
        name: "three secrets",
        refused: {
          secrets: [
            keyUntil(newSecret, null),
            keyUntil(oldSecret, now),
            keyUntil(
              {
                owner: "harness",
                id: "webhook-first",
              },
              now,
            ),
          ],
        },
        accepted: {
          secrets: [keyUntil(newSecret, null), keyUntil(oldSecret, now)],
        },
      },
      {
        name: "no secret",
        refused: {
          secrets: [],
        },
        accepted: {
          secrets: [keyUntil(newSecret, null)],
        },
      },
      {
        name: "an old secret without an end",
        refused: {
          secrets: [keyUntil(newSecret, null), keyUntil(oldSecret, null)],
        },
        accepted: {
          secrets: [keyUntil(newSecret, null), keyUntil(oldSecret, now)],
        },
      },
      {
        name: "one alias in both places of a rotation",
        refused: {
          secrets: [keyUntil(newSecret, null), keyUntil(newSecret, now)],
        },
        accepted: {
          secrets: [keyUntil(newSecret, null), keyUntil(oldSecret, now)],
        },
      },
      {
        name: "a value in place of a secret alias",
        refused: {
          secrets: [
            keyUntil(
              {
                owner: "harness",
                id: "whsec_SAMPLE-VALUE",
              },
              null,
            ),
          ],
        },
        accepted: {
          secrets: [keyUntil(newSecret, null)],
        },
      },
      {
        name: "a secret that the runtime owns, whose value nobody here can read",
        refused: {
          secrets: [
            keyUntil(
              {
                owner: "runtime",
                id: "webhook-zulu",
              },
              null,
            ),
          ],
        },
        accepted: {
          secrets: [keyUntil(newSecret, null)],
        },
      },
      {
        name: "a body limit of zero",
        refused: withLimits({
          bodyBytes: 0,
        }),
        accepted: withLimits({
          bodyBytes: 1,
        }),
      },
      {
        name: "a backlog limit of zero",
        refused: withLimits({
          backlog: 0,
        }),
        accepted: withLimits({
          backlog: 1,
        }),
      },
      {
        name: "a retention of zero",
        refused: withLimits({
          retentionMs: 0,
        }),
        accepted: withLimits({
          retentionMs: 1,
        }),
      },
      {
        name: "a freshness of zero",
        refused: withLimits({
          freshnessMs: 0,
        }),
        accepted: withLimits({
          freshnessMs: 1,
        }),
      },
      {
        name: "a negative limit",
        refused: withLimits({
          backlog: -1,
        }),
        accepted: withLimits({
          backlog: 1,
        }),
      },
      {
        name: "a fractional limit",
        refused: withLimits({
          backlog: 1.5,
        }),
        accepted: withLimits({
          backlog: 2,
        }),
      },
      {
        name: "a body of more than 25 MiB",
        refused: withLimits({
          bodyBytes: 26_214_401,
        }),
        accepted: withLimits({
          bodyBytes: 26_214_400,
        }),
      },
      {
        name: "an API root with a user and a password",
        refused: {
          apiRoot: "https://user:password@git.example.test/api/v4",
        },
        accepted: {
          apiRoot: "https://git.example.test/api/v4",
        },
      },
      {
        name: "an API root with a user",
        refused: {
          apiRoot: "https://user@git.example.test/api/v4",
        },
        accepted: {
          apiRoot: "https://git.example.test/api/v4",
        },
      },
      {
        name: "an API root with a query",
        refused: {
          apiRoot: "https://git.example.test/api/v4?page=1",
        },
        accepted: {
          apiRoot: "https://git.example.test/api/v4",
        },
      },
      {
        name: "another provider",
        refused: {
          provider: "gitea",
        },
        accepted: {
          provider: "gitlab",
        },
      },
      {
        name: "an unknown kind",
        refused: {
          kinds: ["issue", "ping"],
        },
        accepted: {
          kinds: ["issue"],
        },
      },
    ])(
      "refuse $name",
      /** The neighbour differs only in the refused value. */
      function judgeShape({ refused, accepted }) {
        expectValue([isSubscription(refused), isSubscription(accepted)], [false, true]);
      },
    );

    test(
      "accept a subscription that allows no kind",
      /** Such a subscription admits no event but stays valid. */
      function acceptNoKind() {
        expectValue(
          isSubscription({
            kinds: [],
          }),
          true,
        );
      },
    );
  },
);
