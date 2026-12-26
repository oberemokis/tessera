import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  Clock,
  Data,
  Effect,
  Result,
  Schema as S,
  type Layer,
  type Redacted,
  type Scope,
} from "effect";
import { sha256 } from "../digest.ts";
import type { localSecrets } from "../policies/local-secrets.ts";
import { SecretProvider, type SecretReference } from "../policies/secrets.ts";
import {
  admitEvent,
  DeliveryRefusal,
  freshnessRefusal,
  statusOf,
  usableSecrets,
  type DeliveryOutcome,
  type InboxEntry,
  type InboxVerdict,
  type ReceivedEvent,
  type Subscription,
} from "../policies/subscription.ts";
import { hasCode, listen, LocalServerError, stop } from "./local-http.ts";

export type { InboxEntry, InboxVerdict, ReceivedEvent } from "../policies/subscription.ts";

/** Receive one delivery as it arrived. Nothing in it is proven yet. */
export type RawDelivery = {
  /** Receive the ID from the address. It can name a subscription that does not exist. */
  readonly subscriptionId: string;

  /** Receive every value of each header under its lowercase name. A header can occur twice. */
  readonly headers: ReadonlyMap<string, readonly string[]>;

  /** Receive the exact bytes that the host signed. Decoded text could differ from them. */
  readonly body: Uint8Array;
};

/** Receive what a valid signature establishes, before anything decodes the body. */
export type VerifiedDelivery = {
  /** Receive the ID that the host gave the delivery. GitHub does not sign it. */
  readonly deliveryId: string;

  /** Receive the signed time in epoch milliseconds. */
  readonly signedAt:
    /** The host signed this time. */
    | number
    /** The host signs no time. */
    | null;
};

/** Translate the scheme and the bodies of one host. A format reads no state and has no effect. */
export type WebhookFormat = {
  /** Name the provider whose subscriptions use this format. */
  readonly provider: string;

  /** Check the signature over the raw bytes with one key of the subscription. */
  readonly verify: (
    delivery: RawDelivery,
    key: Redacted.Redacted<string>,
  ) =>
    /** The key proves the delivery. */
    | VerifiedDelivery
    /** Nothing is proven. The reason stays unknown, because a caller could learn from it. */
    | undefined;

  /** Read the event of a proven delivery without any title, text, name of a person or address. */
  readonly decode: (delivery: RawDelivery) => Result.Result<
    /** The body reports this event. */
    | ReceivedEvent
    /** The host only tests the address, so the inbox needs no entry. */
    | "ping",
    /** The body does not have the form of its event. */
    | "malformed"
    /** No subscription can allow this event. */
    | "kind"
  >;
};

/** Report that the inbox could not finish a write. The cause stays out, as it can quote a row. */
export class InboxFailure extends Data.TaggedError("InboxFailure") {}

/** Store what the receiver decided. The inbox starts nothing and informs no host. */
export type WebhookInbox = {
  /** Store an event and return after the commit, so that an answer never promises a lost entry. */
  readonly accept: (entry: InboxEntry) => Effect.Effect<InboxVerdict, InboxFailure>;

  /** Count a refused delivery. A failure here never changes the answer to the host. */
  readonly refuse: (
    subscriptionId:
      /** The delivery named this known subscription. */
      | string
      /** The subscription is unknown. The text of the caller must not reach the storage. */
      | null,
    reason: DeliveryRefusal,
  ) => Effect.Effect<void, InboxFailure>;
};

/** Supply all that a log may say about a delivery. */
export type DeliveryLine = {
  /** Name the subscription of the delivery. */
  readonly subscriptionId:
    /** The delivery named this known subscription. */
    | string
    /** The subscription is unknown. The text of the caller must not reach the log. */
    | null;

  /** Say how the delivery ended. */
  readonly outcome: DeliveryOutcome;

  /** Count the bytes of the body that the receiver read. */
  readonly bytes: number;
};

/** Supply the callbacks through which the receiver uses one key. The host adds the storage. */
export type WebhookSecretBoundary = Pick<
  Parameters<typeof localSecrets>[0],
  /** Decide again for every use whether the key may be read. */
  | "authorize"
  /** Take the key for one check of a signature. */
  | "consume"
>;

/** Supply everything that the receiver can reach. It has no route to a command or to a host. */
export type WebhookServices = {
  /** Read the present state of a subscription. The receiver asks again for every delivery. */
  readonly subscription: (id: string) => Effect.Effect<
    /** The subscription exists. It can be revoked. */
    | Subscription
    /** No subscription has this ID. */
    | undefined
  >;

  /** List the aliases that the API, a host or an agent use. They never prove a delivery. */
  readonly reserved: ReadonlySet<string>;

  /** Build the provider of the keys around the callbacks of one check. */
  readonly secrets: (boundary: WebhookSecretBoundary) => Layer.Layer<SecretProvider>;

  /** List the supported formats, one for each provider. */
  readonly formats: readonly WebhookFormat[];

  /** Supply the only place that the receiver writes to. */
  readonly inbox: WebhookInbox;

  /** Record one line for each delivery. */
  readonly log: (line: DeliveryLine) => void;

  /**
   * Learn that the inbox of a project holds a proven delivery, for a repeated one as well. This is a
   * signal like the log: it returns at once, and the receiver ignores what it throws.
   */
  readonly accepted?: (projectId: string) => void;
};

/** Accept the number or the ID of a host. A text in its place could carry private words. */
export const HostNumber = S.Int.check(S.isGreaterThan(0));

/** Accept the full name of a commit in SHA-1 or SHA-256. */
export const CommitId = S.String.check(S.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u));

/** Receive the parsed object of a signed body. None of its fields is checked yet. */
export type HostBody = Readonly<Record<string, unknown>>;

/** Receive what a body reports. The headers of the delivery add the other two fields. */
export type HostReport = Omit<
  ReceivedEvent,
  /** The header names the delivery. */
  | "deliveryId"
  /** The header names the signed time, if the host signs one. */
  | "signedAt"
>;

/**
 * Read a header that must occur exactly once.
 * @param delivery Delivery as it arrived.
 * @param name Lowercase name of the header.
 * @returns The value, or nothing for a missing or repeated header.
 */
export function headerValue({ headers }: RawDelivery, name: string) {
  const values = headers.get(name);

  return values?.length === 1 ? values[0] : undefined;
}

/**
 * Compare two signatures without telling through the time how much of them agrees.
 * @param supplied Text of the caller.
 * @param expected Computed signature. Its length is no secret.
 * @returns True only for the same bytes.
 */
export function isSameSignature(supplied: string, expected: string) {
  const left = Buffer.from(supplied, "utf8");

  const right = Buffer.from(expected, "utf8");

  return left.byteLength === right.byteLength && timingSafeEqual(left, right);
}

/**
 * Replace every action outside of a list, since a sender could write any text there.
 * @param action Text of the body.
 * @param actions Known actions of the host.
 * @returns The action itself or "other".
 */
export function listedAction(action: string, actions: ReadonlySet<string>) {
  return actions.has(action) ? action : "other";
}

/**
 * Read the commit after a push.
 * @param after Name of the commit in the body.
 * @returns The commit, or null for the zeros that stand for a deleted reference.
 */
export function pushedCommit(after: string) {
  return /^0+$/u.test(after) ? null : after;
}

/** Accept a JSON object. A list or a single value is the body of no event. */
function isHostBody(value: unknown): value is HostBody {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse the raw bytes of a proven body.
 * @param bytes Exact bytes that the signature covers.
 * @returns The object, or nothing for bytes that are not UTF-8 or not a JSON object.
 */
export function readHostBody(bytes: Uint8Array): HostBody | undefined {
  /** Refuse a wrong byte, because its replacement would hide what the host signed. */
  function parse(): unknown {
    const text = new TextDecoder("utf-8", {
      fatal: true,
    }).decode(bytes);

    return JSON.parse(text);
  }

  const parsed = Result.try(parse);

  if (Result.isFailure(parsed)) {
    return undefined;
  }

  return isHostBody(parsed.success) ? parsed.success : undefined;
}

/** Hold what every step after the lookup of the subscription needs. */
type Reception = {
  /** Supply the delivery as it arrived. */
  readonly delivery: RawDelivery;

  /** Supply the subscription that the delivery names. */
  readonly subscription: Subscription;

  /** Supply everything that the receiver can reach. */
  readonly services: WebhookServices;
};

/** Hold how a lookup of a subscription ended. */
type Lookup =
  /** The subscription exists. It can be revoked. */
  | Subscription
  /** No subscription has this ID. */
  | undefined
  /** The store did not answer. */
  | "failed";

/** Reduce a failure or a defect to its outcome, because the details may quote private state. */
function reportFailed(): Effect.Effect<"failed"> {
  return Effect.succeed("failed");
}

/** Limit the milliseconds of one step that asks a service, so a silent one keeps no place. */
const serviceMs = 10_000;

/** Let a broken or silent service fail the delivery only. An interruption passes through. */
function orFailed<A, E>(work: Effect.Effect<A, E>) {
  return work.pipe(
    Effect.timeout(serviceMs),
    Effect.catch(reportFailed),
    Effect.catchDefect(reportFailed),
  );
}

/** Read the present state of a subscription. The generator turns a thrown error into a defect. */
const readSubscription = Effect.fn(function* (id: string, { subscription }: WebhookServices) {
  return yield* subscription(id);
});

/** Compare two references by the owner and the alias that together name a key. */
function isSameReference(left: SecretReference, right: SecretReference) {
  return left.owner === right.owner && left.id === right.id;
}

/** List the keys that may prove a delivery at this moment. */
const currentSecrets = Effect.fn(function* (
  subscription: Subscription,
  { reserved }: WebhookServices,
) {
  const now = yield* Clock.currentTimeMillis;

  return usableSecrets(subscription, now, reserved);
});

/** Ask again whether a key is usable, because a keychain can answer long after the first look. */
const isStillUsable = Effect.fn(function* (
  { delivery, services }: Reception,
  reference: SecretReference,
) {
  const subscription = yield* readSubscription(delivery.subscriptionId, services);

  if (!subscription) {
    return false;
  }

  const references = yield* currentSecrets(subscription, services);

  /** Match the key in question. */
  function isWanted(current: SecretReference) {
    return isSameReference(current, reference);
  }

  return references.some(isWanted);
});

/** Ask the secret provider of this check to deliver one key to its consumer. */
const requestSecret = Effect.fn(function* (reference: SecretReference) {
  const { use } = yield* SecretProvider;

  yield* use(reference);
});

/** Hold what happened inside the callbacks of the secret provider. */
type KeyCheck = {
  /** Receive what the key established. */
  proof:
    /** The key proves the delivery. */
    | VerifiedDelivery
    /** The key proves nothing, or it was not checked. */
    | undefined;

  /** Say whether the subscription lost the key after the check began. */
  withdrawn: boolean;
};

/**
 * Check a delivery with one key. The provider wipes the key afterwards and returns no result, so
 * the signature is checked inside its callback and the proof is kept here.
 */
const proveWithKey = Effect.fn(function* (
  reception: Reception,
  format: WebhookFormat,
  reference: SecretReference,
) {
  const check: KeyCheck = {
    proof: undefined,
    withdrawn: false,
  };

  // Each callback starts a new runtime. Without these services it would read another clock.
  const context = yield* Effect.context();

  /** Release only this key, and only while the subscription still has it. */
  async function authorize(requested: SecretReference) {
    const usable = await Effect.runPromiseWith(context)(isStillUsable(reception, requested));

    check.withdrawn = !usable;

    return usable && isSameReference(requested, reference);
  }

  /** Keep the proof before the key is wiped. */
  async function consume(_reference: SecretReference, key: Redacted.Redacted<string>) {
    check.proof = format.verify(reception.delivery, key);
  }

  const secrets = reception.services.secrets({
    authorize,
    consume,
  });

  const requested = yield* Effect.result(requestSecret(reference).pipe(Effect.provide(secrets)));

  // A key that ended meanwhile is a wrong key and no fault of the provider.
  if (check.withdrawn) {
    return undefined;
  }

  yield* Effect.fromResult(requested);

  return check.proof;
});

/** Compute one HMAC for nothing, so that the time does not tell that there is no key to try. */
function spendSignatureCheck(body: Uint8Array) {
  createHmac("sha256", randomBytes(32)).update(body).digest();
}

/** Try the current keys, the newest first, until one proves the delivery. */
const findProof = Effect.fn(function* (reception: Reception, format: WebhookFormat) {
  const { delivery, subscription, services } = reception;

  const references = yield* currentSecrets(subscription, services);

  if (references.length === 0) {
    spendSignatureCheck(delivery.body);

    return undefined;
  }

  for (const reference of references) {
    const proof = yield* proveWithKey(reception, format, reference);

    if (proof) {
      return proof;
    }
  }

  return undefined;
});

/** Find the format of the host that the subscription names. */
function formatOf({ provider }: Subscription, { formats }: WebhookServices) {
  /** Match the provider of a format. */
  function isOfProvider(format: WebhookFormat) {
    return format.provider === provider;
  }

  return formats.find(isOfProvider);
}

/** Store a decoded event unless the subscription refuses it. A ping needs no entry. */
const admit = Effect.fn(function* (
  { delivery, subscription, services }: Reception,
  event:
    /** The body reports this event. */
    | ReceivedEvent
    /** The host only tests the address. */
    | "ping",
  now: number,
) {
  if (event === "ping") {
    return "accepted";
  }

  const refusal = admitEvent(subscription, event, now);

  if (refusal) {
    return refusal;
  }

  return yield* services.inbox.accept({
    subscription,
    event,
    digest: sha256(delivery.body),
  });
});

/** Judge a delivery to a known subscription in the binding order. */
const judge = Effect.fn(function* (reception: Reception) {
  const { delivery, subscription, services } = reception;

  const format = formatOf(subscription, services);

  if (!format) {
    return "failed";
  }

  const proof = yield* findProof(reception, format);

  if (!proof) {
    return "unauthenticated";
  }

  const now = yield* Clock.currentTimeMillis;

  const staleness = freshnessRefusal(subscription.limits, proof.signedAt, now);

  if (staleness) {
    return staleness;
  }

  const decoded = format.decode(delivery);

  if (Result.isFailure(decoded)) {
    return decoded.failure;
  }

  return yield* admit(reception, decoded.success, now);
});

/** Decide a delivery by the result of the lookup. */
const decide = Effect.fn(function* (
  delivery: RawDelivery,
  subscription: Lookup,
  services: WebhookServices,
) {
  if (subscription === "failed") {
    return subscription;
  }

  if (!subscription) {
    spendSignatureCheck(delivery.body);

    return "unauthenticated";
  }

  return yield* judge({
    delivery,
    subscription,
    services,
  });
});

/** Name a subscription that exists. The text of the caller never takes its place. */
function knownId(subscription: Lookup) {
  return typeof subscription === "object" ? subscription.id : null;
}

/** Detect an outcome that the inbox has to count. */
const isRefusal = S.is(DeliveryRefusal);

/** Count a refusal. The generator turns a thrown error into a defect. */
const countRefusal = Effect.fn(function* (
  subscriptionId: DeliveryLine["subscriptionId"],
  reason: DeliveryRefusal,
  { inbox }: WebhookServices,
) {
  yield* inbox.refuse(subscriptionId, reason);
});

/** Detect an outcome after which the inbox holds the delivery, from now or from before. */
function isHeld(outcome: DeliveryOutcome) {
  return outcome === "accepted" || outcome === "duplicate";
}

/** Signal a delivery that the inbox holds. */
function signalHeld(subscription: Lookup, outcome: DeliveryOutcome, { accepted }: WebhookServices) {
  const isSignalled = typeof subscription === "object" && isHeld(outcome);

  if (!isSignalled) {
    return;
  }

  try {
    accepted?.(subscription.projectId);
  } catch {
    // The inbox has committed the delivery, so a broken signal must not change the answer.
  }
}

/** Describe how a delivery ended, before its subscription is named. */
type Ending = Omit<
  DeliveryLine,
  /** The lookup says whether the subscription may be named. */
  "subscriptionId"
>;

/**
 * End a delivery: count a refusal, signal a held delivery, write the one line of the log and hand
 * on the outcome.
 */
const conclude = Effect.fn(function* (
  subscription: Lookup,
  ending: Ending,
  services: WebhookServices,
) {
  const { outcome } = ending;

  const subscriptionId = knownId(subscription);

  if (isRefusal(outcome)) {
    // The result stays unused, because a lost count must not change the answer.
    yield* orFailed(countRefusal(subscriptionId, outcome, services));
  }

  // The signal comes before the line, because a log that throws does not undo the entry.
  signalHeld(subscription, outcome, services);

  const line: DeliveryLine = {
    subscriptionId,
    ...ending,
  };

  /** Write the line. A log that throws fails the delivery like every other broken service. */
  function writeLine() {
    services.log(line);

    return outcome;
  }

  return yield* orFailed(Effect.sync(writeLine));
});

/**
 * Judge one delivery and store its event. It starts nothing and informs no host.
 * @param delivery Delivery as it arrived.
 * @param services Everything that the receiver can reach.
 * @returns How the delivery ended. No service can make it fail, but it can be interrupted.
 */
export const receiveDelivery = Effect.fn(function* (
  delivery: RawDelivery,
  services: WebhookServices,
) {
  const subscription = yield* orFailed(readSubscription(delivery.subscriptionId, services));

  const outcome = yield* orFailed(decide(delivery, subscription, services));

  return yield* conclude(
    subscription,
    {
      outcome,
      bytes: delivery.body.byteLength,
    },
    services,
  );
});

/** Limit the body for an unknown subscription to 1 MiB, the usual limit of a known one. */
const unknownBodyBytes = 1_048_576;

/** Limit the deliveries that are read or judged at the same time. */
const largestConcurrency = 16;

/** Limit the milliseconds in which a request has to arrive completely. */
const requestMs = 10_000;

/** Match the only route. The ID can be any segment, since an unknown one gets no other answer. */
const routePattern = /^\/v1\/webhooks\/([^/?#]+)$/u;

/** Supply the address of the listener. A tunnel or a proxy in front of it faces the network. */
const ListenerSettings = S.Struct({
  /** Bind the loopback interface only. */
  host: S.Literal("127.0.0.1"),

  /** Supply an unprivileged port. */
  port: S.Int.check(
    S.isBetween({
      minimum: 1024,
      maximum: 65535,
    }),
  ),
});

/** Receive the checked address of the listener. */
type ListenerSettings = typeof ListenerSettings.Type;

/** Refuse unknown settings, because an ignored one could promise a protection. */
const decodeSettings = S.decodeUnknownEffect(ListenerSettings, {
  onExcessProperty: "error",
});

/** Receive the running listener. */
export type WebhookServer = {
  /** Receive the local origin with its host and port. */
  readonly origin: string;
};

/** Report that a body did not arrive completely. Nobody waits for an answer then. */
class UploadFailure extends Data.TaggedError("UploadFailure") {}

/** Hold one request to the route of a subscription. */
type Exchange = {
  /** Supply the ID from the address. */
  readonly id: string;

  /** Supply the request with its unread body. */
  readonly request: IncomingMessage;

  /** Supply the response, which has not started yet. */
  readonly response: ServerResponse;
};

/** Name how an exchange ends. */
type ExchangeEnd =
  /** The status of this outcome answers the host. */
  | DeliveryOutcome
  /** The connection closes without a status, because the body still arrives. */
  | undefined;

/** Take one delivery until the signal says that nobody waits for its answer. */
type TakeExchange = (exchange: Exchange, signal: AbortSignal) => Promise<ExchangeEnd>;

/** Read the ID from the address, or nothing for another method or address. */
function routeId({ method, url = "" }: IncomingMessage) {
  return method === "POST" ? routePattern.exec(url)?.[1] : undefined;
}

/** Answer with a status alone. The connection ends, because a body can still be unread. */
function answer(response: ServerResponse, status: number) {
  response.writeHead(status, {
    connection: "close",
    "content-length": 0,
  });

  response.end();
}

/** Copy the headers with every value of a repeated one. */
function headersOf({ headersDistinct }: IncomingMessage): RawDelivery["headers"] {
  const headers = new Map<string, readonly string[]>();

  for (const [name, values = []] of Object.entries(headersDistinct)) {
    headers.set(name, values);
  }

  return headers;
}

/** Read the declared length, or zero for a chunked body, which only the reader can limit. */
function declaredLength({ headers }: IncomingMessage) {
  return Number(headers["content-length"] ?? 0);
}

/** Choose the limit of the body before anything is proven. */
function bodyLimit(
  subscription:
    /** The subscription exists and has its own limit. */
    | Subscription
    /** No subscription has the ID. */
    | undefined,
) {
  return subscription?.limits.bodyBytes ?? unknownBodyBytes;
}

/** Read a body to its end or just beyond the limit. The rest of a larger one stays unread. */
async function readBody(request: IncomingMessage, limit: number) {
  const chunks: Uint8Array[] = [];

  let size = 0;

  // The default iterator would close the connection before the refusal is counted.
  const incoming = request.iterator({
    destroyOnReturn: false,
  });

  for await (const chunk of incoming) {
    const bytes: Uint8Array = chunk;

    chunks.push(bytes);

    size += bytes.byteLength;

    if (size > limit) {
      break;
    }
  }

  return Buffer.concat(chunks, size);
}

/** Read the body when the effect runs. */
function readUpload(request: IncomingMessage, limit: number) {
  /** Start the read. */
  function read() {
    return readBody(request, limit);
  }

  /** Keep the system error out. */
  function brokenUpload() {
    return new UploadFailure();
  }

  return Effect.tryPromise({
    try: read,
    catch: brokenUpload,
  });
}

/** End a delivery whose body is too large. */
function refuseOversized(subscription: Lookup, bytes: number, services: WebhookServices) {
  return conclude(
    subscription,
    {
      outcome: "oversized",
      bytes,
    },
    services,
  );
}

/** End a delivery whose subscription could not be read. Its body stays unread. */
function failUnread(services: WebhookServices) {
  return conclude(
    "failed",
    {
      outcome: "failed",
      bytes: 0,
    },
    services,
  );
}

/** Read a request within the limit of its subscription and judge it. */
const takeDelivery = Effect.fn(function* (
  { id, request, response }: Exchange,
  services: WebhookServices,
) {
  // This look only chooses the limit. The receiver looks again after the upload.
  const subscription = yield* orFailed(readSubscription(id, services));

  if (subscription === "failed") {
    return yield* failUnread(services);
  }

  const limit = bodyLimit(subscription);

  if (declaredLength(request) > limit) {
    return yield* refuseOversized(subscription, 0, services);
  }

  if (request.headers.expect) {
    response.writeContinue();
  }

  const body = yield* readUpload(request, limit);

  if (body.byteLength > limit) {
    yield* refuseOversized(subscription, body.byteLength, services);

    return undefined;
  }

  return yield* receiveDelivery(
    {
      subscriptionId: id,
      headers: headersOf(request),
      body,
    },
    services,
  );
});

/** Answer a finished exchange, or close its connection if the body still arrives. */
function finish({ request, response }: Exchange, end: ExchangeEnd) {
  if (end === undefined) {
    request.socket.destroy();

    return;
  }

  answer(response, statusOf(end));
}

/** Run one exchange. The promise never rejects, so its place is always returned. */
async function converse(exchange: Exchange, stopping: AbortSignal, take: TakeExchange) {
  const gone = new AbortController();

  exchange.response.once(
    "close",
    /** Stop the work for a caller that went away. After an answer this changes nothing. */
    function abandon() {
      gone.abort();
    },
  );

  try {
    const end = await take(exchange, AbortSignal.any([stopping, gone.signal]));

    finish(exchange, end);
  } catch {
    // The caller went away, its body broke off or the listener stops. Nobody reads a status.
    exchange.request.socket.destroy();
  }
}

/** Build the HTTP server with its limits and a close that waits for the running exchanges. */
function webhookListener(take: TakeExchange) {
  const running = new Set<Promise<void>>();

  const stopping = new AbortController();

  /** Hold one of the places until the exchange ends. */
  async function occupyPlace(exchange: Exchange) {
    const conversation = converse(exchange, stopping.signal, take);

    running.add(conversation);

    await conversation;

    running.delete(conversation);
  }

  /** Answer other addresses and a full listener at once, and take every other request. */
  function accept(request: IncomingMessage, response: ServerResponse) {
    const id = routeId(request);

    if (id === undefined) {
      return answer(response, 404);
    }

    if (running.size >= largestConcurrency) {
      return answer(response, 503);
    }

    void occupyPlace({
      id,
      request,
      response,
    });
  }

  const server = createServer(
    {
      maxHeaderSize: 16_384,
      headersTimeout: requestMs,
      requestTimeout: requestMs,

      // The runtime only notices an exceeded time at this interval, by default every 30 seconds.
      connectionsCheckingInterval: 1000,
    },
    accept,
  );

  // Without this listener the runtime asks for every body before anything limits it.
  server.on("checkContinue", accept);

  server.on(
    "error",
    /** Survive a connection that could not be accepted. `listen` reports a failed start itself. */
    function ignoreConnectionError() {},
  );

  // The runtime would drop headers beyond a count, and with them a repeated signature.
  server.maxHeadersCount = 0;

  /** Close every connection and wait, so that no exchange outlives the services of the scope. */
  async function close() {
    stopping.abort();

    await stop(server);

    await Promise.all(running);
  }

  return {
    server,
    close,
  };
}

/** Bind the address and keep the close beside the origin. */
async function startListener({ host, port }: ListenerSettings, take: TakeExchange) {
  const { server, close } = webhookListener(take);

  await listen(server, {
    host,
    port,
  });

  return {
    origin: `http://${host}:${port}`,
    close,
  };
}

/** Receive the origin of a started listener and its close. */
type StartedListener = Awaited<ReturnType<typeof startListener>>;

/** Hide the rejected settings. */
function invalidSettings() {
  return new LocalServerError({
    reason: "invalid",
  });
}

/** Tell a used port from every other failure without the system error. */
function startFailure(error: unknown) {
  return new LocalServerError({
    reason: hasCode(error, "EADDRINUSE") ? "busy" : "unavailable",
  });
}

/** Check the settings and open the listener. */
const openListener = Effect.fn(function* (input: unknown, services: WebhookServices) {
  const settings = yield* decodeSettings(input).pipe(Effect.mapError(invalidSettings));

  // Each request starts a new runtime. Without these services it would read another clock.
  const context = yield* Effect.context();

  /** Take one delivery and interrupt it when the signal aborts. */
  function take(exchange: Exchange, signal: AbortSignal) {
    return Effect.runPromiseWith(context)(takeDelivery(exchange, services), {
      signal,
    });
  }

  /** Bind the address when the effect runs. */
  function start() {
    return startListener(settings, take);
  }

  return yield* Effect.tryPromise({
    try: start,
    catch: startFailure,
  });
});

/** Close the listener at the end of its scope. A failed close is a defect. */
function closeListener({ close }: StartedListener) {
  return Effect.promise(close);
}

/** Leave the close to the scope. */
function exposeOrigin({ origin }: StartedListener): WebhookServer {
  return {
    origin,
  };
}

/**
 * Open the loopback listener for deliveries. It shares no address and no credential with the
 * command API, and it answers with a status alone.
 * @param input Host and port. The host must be 127.0.0.1 and the port at least 1024.
 * @param services Everything that the receiver can reach.
 * @returns The origin. The calling scope owns the listener and every running exchange.
 */
export function serveWebhooks(
  input: unknown,
  services: WebhookServices,
): Effect.Effect<WebhookServer, LocalServerError, Scope.Scope> {
  return Effect.acquireRelease(openListener(input, services), closeListener).pipe(
    Effect.map(exposeOrigin),
  );
}
