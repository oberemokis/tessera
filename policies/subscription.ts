import { Schema as S } from "effect";
import { RepositoryBinding } from "../core/repository.ts";
import { Command } from "../core/vocabulary.ts";
import { SecretReference } from "./secrets.ts";

/** Identify a repository across all hosts, since two hosts can assign the same ID. */
const { apiRoot, repositoryId } = RepositoryBinding.fields;

/** Name what a delivery can report. A subscription allows each kind separately. */
export const EventKind = S.Literals([
  /** An issue changed. */
  "issue",
  /** A pull request or a merge request changed. */
  "change",
  /** A branch or a tag received commits. */
  "push",
  /** A check, a job or a run of the CI changed. */
  "ci",
]);

/** Receive what a delivery reports. */
export type EventKind = typeof EventKind.Type;

/** Limit a body to 25 MiB, whatever a subscription asks for. */
const largestBody = 26_214_400;

/** Accept a whole number above zero. A limit of zero would refuse every delivery. */
const positiveCount = S.Int.check(S.isGreaterThan(0));

/** Accept an ID that nobody can guess and that needs no escape as a part of an address. */
const subscriptionId = S.String.check(S.isPattern(/^[A-Za-z0-9]{32,}$/u));

/** Accept the same project IDs as a command, without the brand that only a decoder can give. */
function isProjectId(value: string): boolean {
  return S.is(Command.members[0].fields.projectId)(value);
}

/** Accept a secret of the harness. Nobody here can read the value of one that the runtime owns. */
function isHarnessOwned({ owner }: SecretReference) {
  return owner === "harness";
}

/** Pair a key of a subscription with the time at which it ends. */
const SubscriptionSecret = S.Struct({
  /** Name the key by an alias that nothing but this subscription uses. */
  secret: SecretReference.check(S.makeFilter(isHarnessOwned)),

  /** Supply the first epoch millisecond at which the key proves nothing, or null without an end. */
  until: S.NullOr(S.Int),
});

/** Receive a key of a subscription with its end. */
type SubscriptionSecret = typeof SubscriptionSecret.Type;

/** Detect a key that ends at some time. */
function hasEnd({ until }: SubscriptionSecret) {
  return until !== null;
}

/** Read the alias of a key. */
function aliasOf({ secret }: SubscriptionSecret) {
  return secret.id;
}

/** Accept keys of which only the newest has no end. A rotation would otherwise never finish. */
function endsReplacedSecrets(secrets: readonly SubscriptionSecret[]) {
  return secrets.slice(1).every(hasEnd);
}

/** Refuse one alias in both places. The end of the replaced key would then end nothing. */
function hasDistinctAliases(secrets: readonly SubscriptionSecret[]) {
  return new Set(secrets.map(aliasOf)).size === secrets.length;
}

/** Bind the deliveries of one repository at one installation to a project of Tessera. */
export const Subscription = S.Struct({
  /** Supply the random ID, which is a part of the address that the host calls. */
  id: subscriptionId,

  /** Identify the project that receives the events. */
  projectId: S.String.check(S.makeFilter(isProjectId)),

  /** Select the host, and with it the scheme that signs a delivery. */
  provider: S.Literals([
    /** GitHub signs the body only. */
    "github",
    /** GitLab signs the ID, the time and the body. */
    "gitlab",
  ]),

  /** Name the installation by the address of its API. */
  apiRoot,

  /** Supply the immutable ID that the signed body has to name. */
  repositoryId,

  /** List the allowed kinds. An empty list admits no event. */
  kinds: S.Array(EventKind),

  /** List one key, or two during a rotation, the newest first. */
  secrets: S.Array(SubscriptionSecret).check(
    S.isMinLength(1),
    S.isMaxLength(2),
    S.makeFilter(endsReplacedSecrets),
    S.makeFilter(hasDistinctAliases),
  ),

  /** Say whether the subscription ended. It then admits nothing, whatever its keys are. */
  revoked: S.Boolean,

  /** Limit what the deliveries can use. */
  limits: S.Struct({
    /** Limit the raw body in bytes, up to 25 MiB. */
    bodyBytes: S.Int.check(
      S.isBetween({
        minimum: 1,
        maximum: largestBody,
      }),
    ),

    /** Limit the number of accepted events that nobody handled yet. */
    backlog: positiveCount,

    /** Say for how many milliseconds an accepted event is kept. */
    retentionMs: positiveCount,

    /** Limit the milliseconds between a signed time and now, in both directions. */
    freshnessMs: positiveCount,
  }),
});

/** Receive an adopted subscription. */
export type Subscription = typeof Subscription.Type;

/** Name why a delivery is refused. No reason contains a value of the delivery. */
export const DeliveryRefusal = S.Literals([
  /** Nothing proves the sender, or the subscription is unknown or revoked. */
  "unauthenticated",
  /** The signed time is too far from now. */
  "stale",
  /** The body is larger than the subscription permits. */
  "oversized",
  /** The body does not have the form of its event. */
  "malformed",
  /** The event belongs to another repository. */
  "repository",
  /** The subscription does not allow this kind of event. */
  "kind",
  /** Too many accepted events wait to be handled. */
  "backlog",
  /** An accepted event has the same delivery ID and another content. */
  "conflict",
]);

/** Receive why a delivery is refused. */
export type DeliveryRefusal = typeof DeliveryRefusal.Type;

/** Say how a delivery ended. */
export type DeliveryOutcome =
  /** The inbox holds the event, or an authenticated ping needed no entry. */
  | "accepted"
  /** The inbox already held the same content. */
  | "duplicate"
  /** The receiver could not finish, so the host has to deliver again. */
  | "failed"
  /** The delivery is refused for this reason. */
  | DeliveryRefusal;

/** Receive what is kept of a delivery. It holds no title, text, name of a person or address. */
export type ReceivedEvent = {
  /** Receive the ID that the host gave the delivery. GitHub does not sign it. */
  readonly deliveryId: string;

  /** Receive what the delivery reports. */
  readonly kind: EventKind;

  /** Receive the immutable ID of the repository from the signed body. */
  readonly repositoryId: string;

  /** Receive the object of the event, such as `issue/7`. */
  readonly object:
    /** The event belongs to this object. */
    | string
    /** The event names no object. */
    | null;

  /** Receive the commit of the event. */
  readonly revision:
    /** The event belongs to this commit. */
    | string
    /** The event names no commit. */
    | null;

  /** Receive what happened to the object, as one word of a fixed list. */
  readonly action:
    /** The host reports this action. */
    | string
    /** The event names no action. */
    | null;

  /** Receive the signed time in epoch milliseconds. */
  readonly signedAt:
    /** The host signed this time. */
    | number
    /** The host signs no time. */
    | null;
};

/** Supply one admitted event for the inbox. */
export type InboxEntry = {
  /** Supply the subscription in the state that admitted the event. Its limits bind the inbox. */
  readonly subscription: Subscription;

  /** Supply the decoded event. */
  readonly event: ReceivedEvent;

  /** Supply the lowercase SHA-256 hex digest of the raw body. */
  readonly digest: string;
};

/** Say what the inbox did with an event. */
export type InboxVerdict =
  /** The inbox holds the event as a new entry. */
  | "accepted"
  /** The inbox already held the same content, whatever the ID of the delivery says. */
  | "duplicate"
  /** An accepted entry has the same ID and another content. That entry stays. */
  | "conflict"
  /** Too many accepted entries wait, so the event is not stored. */
  | "backlog";

/** Detect a key before its end. At the end itself the key proves nothing. */
function isCurrent({ until }: SubscriptionSecret, now: number) {
  return until === null || now < until;
}

/** Read the reference of a key without its end. */
function referenceOf({ secret }: SubscriptionSecret) {
  return secret;
}

/**
 * Choose the keys that may prove a delivery.
 * @param subscription Subscription in its present state.
 * @param now Present time in epoch milliseconds.
 * @param reserved Aliases that the API, a host or an agent use, whoever owns them.
 * @returns The references of the usable keys, the newest first. A revoked subscription has none.
 */
export function usableSecrets(
  subscription: Subscription,
  now: number,
  reserved: ReadonlySet<string>,
): readonly SecretReference[] {
  if (subscription.revoked) {
    return [];
  }

  /** Accept a current key of its own. Whoever knows a shared one could forge a delivery. */
  function isUsable(key: SubscriptionSecret) {
    return isCurrent(key, now) && !reserved.has(key.secret.id);
  }

  return subscription.secrets.filter(isUsable).map(referenceOf);
}

/** Accept a time within the limit. The limit itself is still accepted. */
function isWithinFreshness(signedAt: number, now: number, freshnessMs: number) {
  // A time that is not a number fails this comparison. The opposite one would let it pass.
  return Math.abs(now - signedAt) <= freshnessMs;
}

/**
 * Judge the signed time of a delivery. The receiver asks before it decodes the body.
 * @param limits Limits of the subscription.
 * @param signedAt Signed time in epoch milliseconds, or null if the host signs none.
 * @param now Present time in epoch milliseconds.
 * @returns The reason "stale", or nothing if the time does not speak against the delivery.
 */
export function freshnessRefusal(
  { freshnessMs }: Subscription["limits"],
  signedAt:
    /** The host signed this time. */
    | number
    /** The host signs no time. */
    | null,
  now: number,
):
  /** The time is too far from now, in the past or in the future. */
  | "stale"
  /** The time is close enough, or there is none to judge. */
  | undefined {
  // Without a signed time only the inbox can recognize a repeated delivery.
  if (signedAt === null) {
    return undefined;
  }

  return isWithinFreshness(signedAt, now, freshnessMs) ? undefined : "stale";
}

/**
 * Judge an event whose signature is already proven.
 * @param subscription Subscription in its present state.
 * @param event Decoded event.
 * @param now Present time in epoch milliseconds.
 * @returns The first reason against the event, or nothing if it may enter the inbox.
 */
export function admitEvent(
  subscription: Subscription,
  event: ReceivedEvent,
  now: number,
):
  /** The event is refused for this reason. */
  | DeliveryRefusal
  /** The event may enter the inbox. */
  | undefined {
  // A revoked subscription answers like an unknown one, so it comes before every other reason.
  if (subscription.revoked) {
    return "unauthenticated";
  }

  const staleness = freshnessRefusal(subscription.limits, event.signedAt, now);

  if (staleness !== undefined) {
    return staleness;
  }

  if (event.repositoryId !== subscription.repositoryId) {
    return "repository";
  }

  return subscription.kinds.includes(event.kind) ? undefined : "kind";
}

/** Give each outcome its HTTP status. */
const statuses: Readonly<Record<DeliveryOutcome, number>> = {
  accepted: 202,

  // The host must not deliver again what the inbox already holds.
  duplicate: 202,
  malformed: 400,
  unauthenticated: 401,
  stale: 401,
  repository: 403,
  kind: 403,
  conflict: 409,
  oversized: 413,

  // A later delivery can succeed. After a failure the event may already be stored, so it is then a
  // duplicate.
  backlog: 503,
  failed: 503,
};

/**
 * Choose the HTTP status that answers a delivery.
 * @param outcome How the delivery ended.
 * @returns The status. It is the whole answer, because a body could explain a refusal.
 */
export function statusOf(outcome: DeliveryOutcome): number {
  return statuses[outcome];
}
