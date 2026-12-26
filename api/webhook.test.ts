import { createHash, createHmac } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { posix } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { localSecrets } from "../policies/local-secrets.ts";
import type { EventKind, ReceivedEvent, Subscription } from "../policies/subscription.ts";
import { githubFormat } from "./github-webhook.ts";
import { gitlabFormat } from "./gitlab-webhook.ts";
import { bearer, fixture, stop, tcpPort } from "./local-fixture.ts";
import { serveLocal } from "./local-server.ts";
import {
  githubBody,
  githubDelivery,
  githubEvents,
  gitlabBody,
  gitlabDelivery,
  gitlabEvents,
  subscriptionFor,
  webhookKeys,
  webhookSample,
  webhookSecret,
  webhookServices,
  type HeaderChanges,
  type SampleBody,
  type WebhookChanges,
} from "./webhook-fixture.ts";
import {
  receiveDelivery,
  serveWebhooks,
  type RawDelivery,
  type WebhookSecretBoundary,
  type WebhookServices,
} from "./webhook.ts";

/** Select the host of a case. */
type Provider = Subscription["provider"];

// A whole second, so that the timestamp header of GitLab loses nothing.
const now = 1_800_000_000_000;

const marker = webhookSample.marker;

const siblingId = "Sample0SiblingWebhook0000000000000000";

const unknownId = `${marker}-unknown-subscription-0000000000`;

/** Choose what differs from a valid issue delivery of a host. */
type Terms = {
  /** Name another event in the header. */
  readonly event?: string;

  /** Send another object, or exactly these bytes. */
  readonly body?:
    /** The delivery carries this object as JSON. */
    | SampleBody
    /** The delivery carries these bytes. */
    | Uint8Array;

  /** Sign with another key. */
  readonly key?: string;

  /** Give the delivery another ID. */
  readonly deliveryId?: string;

  /** Replace headers after the signature. */
  readonly headers?: HeaderChanges;

  /** Sign another time in epoch milliseconds. GitHub signs none. */
  readonly signedAt?: number;
};

/** Sign an issue delivery of GitHub unless the terms say otherwise. */
function githubSampleDelivery({
  event = githubEvents.issue,
  body = githubBody("issue"),
  key = webhookKeys.github.first,
  ...rest
}: Terms = {}) {
  return githubDelivery({
    ...rest,
    event,
    body,
    key,
  });
}

/** Sign an issue delivery of GitLab at the time of the test clock unless the terms say otherwise. */
function gitlabSampleDelivery({
  event = gitlabEvents.issue,
  body = gitlabBody("issue"),
  key = webhookKeys.gitlab.first,
  signedAt = now,
  ...rest
}: Terms = {}) {
  return gitlabDelivery({
    ...rest,
    event,
    body,
    key,
    signedAt,
  });
}

/** Describe what a case needs to know about one host. */
type Host = {
  /** Name the host in the titles of the tests. */
  readonly name: string;

  /** Select the subscription and the keys. */
  readonly provider: Provider;

  /** Give the event name of each kind. */
  readonly events: Readonly<Record<EventKind, string>>;

  /** Build the sample body of a kind. */
  readonly body: (kind: EventKind) => SampleBody;

  /** Sign a delivery, by default a valid one. */
  readonly delivery: (terms?: Terms) => RawDelivery;

  /** Name another repository in an otherwise valid body. */
  readonly foreignRepository: SampleBody;

  /** Name an event that no kind covers. */
  readonly unlistedEvent: string;

  /** Name the header that authenticates. */
  readonly signatureHeader: string;

  /** Name the header that identifies the delivery. */
  readonly deliveryHeader: string;
};

const github: Host = {
  name: "GitHub",
  provider: "github",
  events: githubEvents,
  body: githubBody,
  delivery: githubSampleDelivery,
  foreignRepository: {
    ...githubBody("issue"),
    repository: {
      id: 102,
    },
  },
  unlistedEvent: "issue_comment",
  signatureHeader: "x-hub-signature-256",
  deliveryHeader: "x-github-delivery",
};

const gitlab: Host = {
  name: "GitLab",
  provider: "gitlab",
  events: gitlabEvents,
  body: gitlabBody,
  delivery: gitlabSampleDelivery,
  foreignRepository: {
    ...gitlabBody("issue"),
    project: {
      id: 202,
    },
  },
  unlistedEvent: "Note Hook",
  signatureHeader: "webhook-signature",
  deliveryHeader: "webhook-id",
};

const hosts: readonly Host[] = [github, gitlab];

/** Build the services with the formats of the product. */
function receiver(changes: WebhookChanges = {}) {
  return webhookServices({
    formats: [githubFormat, gitlabFormat],
    ...changes,
  });
}

/** Receive one delivery at a time of the test clock. */
const receiveAt = Effect.fn(
  /** Set the clock before the receiver reads it. */
  function* receiveAtTime(time: number, delivery: RawDelivery, services: WebhookServices) {
    yield* TestClock.setTime(time);

    return yield* receiveDelivery(delivery, services);
  },
);

/** Receive one delivery at the sample time. */
function receive(delivery: RawDelivery, services: WebhookServices) {
  return receiveAt(now, delivery, services);
}

/** Encode a text as the raw bytes of a body. */
function encode(text: string) {
  return new TextEncoder().encode(text);
}

/** Read every value of a header of a delivery. */
function headerValues(delivery: RawDelivery, name: string) {
  return delivery.headers.get(name) ?? [];
}

/** Replace headers of the valid delivery after it was signed. */
function withHeaders(host: Host, headers: HeaderChanges) {
  return host.delivery({
    headers,
  });
}

/** Replace the body of the valid delivery after it was signed. */
function withBody(host: Host, change: (body: Uint8Array) => Uint8Array) {
  const delivery = host.delivery();

  return {
    ...delivery,
    body: change(delivery.body),
  };
}

/** Append a space, so that the text stays the same JSON. */
function addByte(body: Uint8Array) {
  return Uint8Array.from([...body, 0x20]);
}

/** Cut the last byte off. */
function removeByte(body: Uint8Array) {
  return body.slice(0, -1);
}

/** Turn the first letter p into q, so that the text stays JSON. */
function changeByte(body: Uint8Array) {
  const changed = Uint8Array.from(body);

  changed[body.indexOf(0x70)] = 0x71;

  return changed;
}

/** Write the same JSON with other spaces. */
function respace(body: Uint8Array) {
  return encode(JSON.stringify(JSON.parse(new TextDecoder().decode(body)), null, 2));
}

/** Name one delivery that nothing proves. */
type Forgery = {
  /** Name the defect. */
  readonly name: string;

  /** Build the delivery with this one defect. */
  readonly forge: () => RawDelivery;
};

/** List the defects that both hosts have to refuse. */
function sharedForgeries(host: Host): Forgery[] {
  const { signatureHeader, deliveryHeader } = host;

  const signature = headerValues(host.delivery(), signatureHeader);

  const deliveryId = headerValues(host.delivery(), deliveryHeader);

  return [
    {
      name: "a byte added to the body",
      forge: /** Alter the signed bytes. */ () => withBody(host, addByte),
    },
    {
      name: "a byte removed from the body",
      forge: /** Alter the signed bytes. */ () => withBody(host, removeByte),
    },
    {
      name: "a byte changed in the body",
      forge: /** Alter the signed bytes. */ () => withBody(host, changeByte),
    },
    {
      name: "the same JSON with other spaces",
      forge: /** Serialize the signed object again. */ () => withBody(host, respace),
    },
    {
      name: "the key of the other subscription",
      forge: /** Sign with the key of the sibling. */ () =>
        host.delivery({
          key: webhookKeys[host.provider].second,
        }),
    },
    {
      name: "a missing signature header",
      forge: /** Remove the signature. */ () =>
        withHeaders(host, {
          [signatureHeader]: null,
        }),
    },
    {
      name: "an empty signature header",
      forge: /** Empty the signature. */ () =>
        withHeaders(host, {
          [signatureHeader]: [""],
        }),
    },
    {
      name: "a repeated signature header",
      forge: /** Send the valid signature twice. */ () =>
        withHeaders(host, {
          [signatureHeader]: [...signature, ...signature],
        }),
    },
    {
      name: "a missing delivery ID",
      forge: /** Remove the ID. */ () =>
        withHeaders(host, {
          [deliveryHeader]: null,
        }),
    },
    {
      name: "a repeated delivery ID",
      forge: /** Send the ID twice. */ () =>
        withHeaders(host, {
          [deliveryHeader]: [...deliveryId, ...deliveryId],
        }),
    },
  ];
}

/** Compute the HMAC of the body as an older scheme of GitHub would. */
function githubHmac(algorithm: "sha1" | "sha256", body: Uint8Array) {
  return createHmac(algorithm, webhookKeys.github.first).update(body).digest("hex");
}

/** List the unsupported schemes of GitHub. */
function githubForgeries(): Forgery[] {
  const { body } = github.delivery();

  return [
    {
      name: "a SHA-1 signature",
      forge: /** Sign with the right key and the old algorithm. */ () =>
        withHeaders(github, {
          "x-hub-signature-256": [`sha1=${githubHmac("sha1", body)}`],
        }),
    },
    {
      name: "upper-case hex",
      forge: /** Spell the valid digest in upper case. */ () =>
        withHeaders(github, {
          "x-hub-signature-256": [`sha256=${githubHmac("sha256", body).toUpperCase()}`],
        }),
    },
  ];
}

/** List the defects that only the scheme of GitLab has. */
function gitlabForgeries(): Forgery[] {
  const signed = gitlab.delivery();

  const signature = headerValues(signed, "webhook-signature").join();

  const timestamp = headerValues(signed, "webhook-timestamp");

  return [
    {
      name: "the version v1a alone",
      forge: /** Relabel the valid digest. */ () =>
        withHeaders(gitlab, {
          "webhook-signature": [signature.replace("v1,", "v1a,")],
        }),
    },
    {
      name: "a changed webhook-id",
      forge: /** Replace the signed ID. */ () =>
        withHeaders(gitlab, {
          "webhook-id": ["00000000-0000-4000-8000-000000000299"],
        }),
    },
    {
      name: "a changed webhook-timestamp",
      forge: /** Move the signed time by one second, which is still fresh. */ () =>
        withHeaders(gitlab, {
          "webhook-timestamp": [String(now / 1000 + 1)],
        }),
    },
    {
      name: "a repeated webhook-timestamp",
      forge: /** Send the time twice. */ () =>
        withHeaders(gitlab, {
          "webhook-timestamp": [...timestamp, ...timestamp],
        }),
    },
    {
      name: "only the plain token",
      forge: /** Send the right key as a token and no signature. */ () =>
        withHeaders(gitlab, {
          "webhook-signature": null,
          "x-gitlab-token": [webhookKeys.gitlab.first],
        }),
    },
  ];
}

/** Add a second subscription of the same host, which holds the other key. */
function withSibling(host: Host) {
  const sibling = subscriptionFor(host.provider, {
    id: siblingId,
    secrets: [
      {
        secret: webhookSecret(host.provider, "second"),
        until: null,
      },
    ],
  });

  return receiver({
    subscriptions: [subscriptionFor(host.provider), sibling],
  });
}

/** Refuse a forged delivery, count it once and accept the intact one. */
function refusesForgery(host: Host, forgery: Forgery) {
  return Effect.gen(
    /** Send the forgery first, so that nothing is stored before it. */
    function* compareForgery() {
      const { services, inbox } = withSibling(host);

      const forged = yield* receive(forgery.forge(), services);
      const stored = inbox.entries().length;
      const refusals = inbox.refusals();
      const intact = yield* receive(host.delivery(), services);

      expect({
        forged,
        stored,
        refusals,
        intact,
      }).toEqual({
        forged: "unauthenticated",
        stored: 0,
        refusals: [
          {
            subscriptionId: subscriptionFor(host.provider).id,
            reason: "unauthenticated",
          },
        ],
        intact: "accepted",
      });
    },
  );
}

describe.each(hosts)(
  "the signature of $name",
  /** Judge the signature over the exact bytes. */
  function describeSignature(host) {
    it.effect.each(sharedForgeries(host))(
      "refuses $name",
      /** Run one shared defect. */
      function refuseSharedForgery(forgery) {
        return refusesForgery(host, forgery);
      },
    );

    it.effect(
      "judges bytes that are no UTF-8 text",
      /** A decoded text would hide the change from one invalid byte to another. */
      function judgeRawBytes() {
        return Effect.gen(
          /** Change one invalid byte into another one. */
          function* compareInvalidBytes() {
            const { services } = receiver();
            const signed = host.delivery({
              body: Uint8Array.from([0x7b, 0x22, 0xff, 0x22, 0x7d]),
            });
            const changed = {
              ...signed,
              body: Uint8Array.from([0x7b, 0x22, 0xfe, 0x22, 0x7d]),
            };

            const outcomes = [
              yield* receive(changed, services),
              yield* receive(signed, services),
              yield* receive(host.delivery(), services),
            ];

            expect(outcomes).toEqual(["unauthenticated", "malformed", "accepted"]);
          },
        );
      },
    );
  },
);

describe(
  "the scheme of each host",
  /** Refuse what only one host could send. */
  function describeSchemes() {
    it.effect.each(githubForgeries())(
      "refuses $name of GitHub",
      /** Run one defect of GitHub. */
      function refuseGithubScheme(forgery) {
        return refusesForgery(github, forgery);
      },
    );

    it.effect.each(gitlabForgeries())(
      "refuses $name of GitLab",
      /** Run one defect of GitLab. */
      function refuseGitlabScheme(forgery) {
        return refusesForgery(gitlab, forgery);
      },
    );

    it.effect(
      "accepts a valid signature beside an unknown one of GitLab",
      /** GitLab can send several signatures in one header. */
      function acceptOneOfSeveral() {
        return Effect.gen(
          /** Put the unknown signature first. */
          function* sendTwoSignatures() {
            const { services } = receiver();
            const signature = headerValues(gitlab.delivery(), "webhook-signature").join();
            const unknown = `v1,${Buffer.alloc(32).toString("base64")}`;
            const delivery = withHeaders(gitlab, {
              "webhook-signature": [`${unknown} ${signature}`],
            });

            const outcome = yield* receive(delivery, services);

            expect(outcome).toBe("accepted");
          },
        );
      },
    );
  },
);

/** Record which keys the receiver takes for a check. */
function recordingSecrets(services: WebhookServices) {
  const used: string[] = [];

  /** Keep the alias before the receiver gets the value. */
  function secrets({ authorize, consume }: WebhookSecretBoundary) {
    return services.secrets({
      authorize,
      consume: /** Record the use of one key. */ function recordUse(reference, value, signal) {
        used.push(reference.id);

        return consume(reference, value, signal);
      },
    });
  }

  return {
    services: {
      ...services,
      secrets,
    },
    used: /** List the aliases in the order of their use. */ () => [...used],
  };
}

/** Name a time around the end of the first key and what both keys then do. */
type RotationCase = {
  /** Name the moment. */
  readonly name: string;

  /** Count the milliseconds from the end of the old key. */
  readonly offset: number;

  /** Expect these outcomes for the old and the new key. */
  readonly outcomes: readonly string[];
};

const rotationCases: readonly RotationCase[] = [
  {
    name: "one millisecond before the end",
    offset: -1,
    outcomes: ["accepted", "accepted"],
  },
  {
    name: "at the end",
    offset: 0,
    outcomes: ["unauthenticated", "accepted"],
  },
];

/** Sign a delivery with the second key and another content, so that it is no duplicate. */
function secondKeyDelivery(host: Host, signedAt: number) {
  return host.delivery({
    event: host.events.change,
    body: host.body("change"),
    key: webhookKeys[host.provider].second,
    deliveryId: "00000000-0000-4000-8000-000000000302",
    signedAt,
  });
}

describe.each(hosts)(
  "the rotation and revocation of $name",
  /** Apply the present state of the subscription to every delivery. */
  function describeRotation(host) {
    const { id } = subscriptionFor(host.provider);

    it.effect.each(rotationCases)(
      "judges both keys $name of the old one",
      /** The old key stops at its end and the new one stays. */
      function rotateKeys({ offset, outcomes }) {
        return Effect.gen(
          /** Rotate and send one delivery under each key. */
          function* sendUnderBothKeys() {
            const { services, rotate } = receiver();
            const until = now + 60_000;
            const time = until + offset;
            const first = host.delivery({
              signedAt: time,
            });

            rotate(id, until);
            const observed = [
              yield* receiveAt(time, first, services),
              yield* receiveAt(time, secondKeyDelivery(host, time), services),
            ];

            expect(observed).toEqual(outcomes);
          },
        );
      },
    );

    it.effect(
      "never takes a key that is reserved for the API",
      /** A shared key would let its other holder forge a delivery. */
      function skipReservedKey() {
        return Effect.gen(
          /** Reserve the old alias during a rotation. */
          function* sendUnderReservedKey() {
            const reservedAlias = webhookSecret(host.provider, "first").id;
            const guarded = receiver({
              reserved: new Set([reservedAlias]),
            });
            guarded.rotate(id, now + 60_000);
            const recorded = recordingSecrets(guarded.services);

            const reserved = yield* receive(host.delivery(), recorded.services);
            const other = yield* receive(secondKeyDelivery(host, now), recorded.services);
            const unreserved = yield* receive(host.delivery(), receiver().services);
            const tookReserved = recorded.used().includes(reservedAlias);

            expect({
              reserved,
              other,
              unreserved,
              tookReserved,
            }).toEqual({
              reserved: "unauthenticated",
              other: "accepted",
              unreserved: "accepted",
              tookReserved: false,
            });
          },
        );
      },
    );

    it.effect(
      "answers a revoked and an unknown subscription like a wrong key",
      /** A caller learns nothing about which subscriptions exist. */
      function hideSubscriptions() {
        return Effect.gen(
          /** Send the accepted neighbor before the three refusals. */
          function* compareRefusals() {
            const { services, revoke } = receiver();
            const delivery = host.delivery();
            const wrongKey = host.delivery({
              key: webhookKeys[host.provider].second,
            });
            const unknown = {
              ...delivery,
              subscriptionId: unknownId,
            };

            const outcomes = [
              yield* receive(delivery, services),
              yield* receive(wrongKey, services),
              yield* receive(unknown, services),
            ];
            revoke(id);
            outcomes.push(yield* receive(delivery, services));

            expect(outcomes).toEqual([
              "accepted",
              "unauthenticated",
              "unauthenticated",
              "unauthenticated",
            ]);
          },
        );
      },
    );

    it.effect(
      "counts and logs an unknown subscription under null",
      /** The text of the caller reaches neither the storage nor the log. */
      function countUnknown() {
        return Effect.gen(
          /** Send one delivery to an ID that nobody adopted. */
          function* sendToUnknown() {
            const { services, inbox, lines } = receiver();
            const delivery = {
              ...host.delivery(),
              subscriptionId: unknownId,
            };

            yield* receive(delivery, services);

            expect({
              refusals: inbox.refusals(),
              lines: lines(),
            }).toEqual({
              refusals: [
                {
                  subscriptionId: null,
                  reason: "unauthenticated",
                },
              ],
              lines: [
                {
                  subscriptionId: null,
                  outcome: "unauthenticated",
                  bytes: delivery.body.byteLength,
                },
              ],
            });
          },
        );
      },
    );
  },
);

const notJson = encode("this is not JSON");

/** Name a proven delivery that the receiver refuses, and the difference that causes it. */
type ProvenRefusal = {
  /** Name the cause. */
  readonly name: string;

  /** Expect this refusal. */
  readonly reason: string;

  /** Change the signed delivery. */
  readonly terms: (host: Host) => Terms;

  /** Change the subscription. */
  readonly changes: Partial<Subscription>;
};

const provenRefusals: readonly ProvenRefusal[] = [
  {
    name: "another repository",
    reason: "repository",
    terms: /** Name another repository in the signed body. */ (host) => ({
      body: host.foreignRepository,
    }),
    changes: {},
  },
  {
    name: "a kind that is not listed",
    reason: "kind",
    terms: /** Keep the valid delivery. */ () => ({}),
    changes: {
      kinds: ["change", "push", "ci"],
    },
  },
  {
    name: "an event that no kind covers",
    reason: "kind",
    terms: /** Name an event outside of the four kinds. */ (host) => ({
      event: host.unlistedEvent,
    }),
    changes: {},
  },
  {
    name: "a body that is no JSON",
    reason: "malformed",
    terms: /** Sign a plain text. */ () => ({
      body: notJson,
    }),
    changes: {},
  },
];

/** Name a signed time outside of the limit and the accepted limit on the same side. */
type StaleCase = {
  /** Name the side of the limit. */
  readonly name: string;

  /** Count the milliseconds to a time outside of the limit. */
  readonly stale: number;

  /** Count the milliseconds to the limit itself. */
  readonly fresh: number;
};

const staleCases: readonly StaleCase[] = [
  {
    name: "in the past",
    stale: -301_000,
    fresh: -300_000,
  },
  {
    name: "in the future",
    stale: 301_000,
    fresh: 300_000,
  },
];

describe.each(hosts)(
  "the order of the checks for $name",
  /** Report the first cause of the binding order. */
  function describeOrder(host) {
    const { id } = subscriptionFor(host.provider);

    it.effect(
      "judges the signature before it decodes",
      /** A wrong signature on a body that is no JSON is not malformed. */
      function signatureBeforeDecode() {
        return Effect.gen(
          /** Send the same broken body with a wrong and a right key. */
          function* compareKeys() {
            const { services } = receiver();
            const forged = host.delivery({
              body: notJson,
              key: webhookKeys[host.provider].second,
            });
            const signed = host.delivery({
              body: notJson,
            });

            const outcomes = [
              yield* receive(forged, services),
              yield* receive(signed, services),
              yield* receive(host.delivery(), services),
            ];

            expect(outcomes).toEqual(["unauthenticated", "malformed", "accepted"]);
          },
        );
      },
    );

    it.effect.each(provenRefusals)(
      "refuses $name after a valid signature",
      /** One difference turns the accepted delivery into a refused one. */
      function refuseProven({ reason, terms, changes }) {
        return Effect.gen(
          /** Send the defective delivery and then its neighbor. */
          function* compareNeighbor() {
            const { services, inbox } = receiver({
              subscriptions: [subscriptionFor(host.provider, changes)],
            });

            const refused = yield* receive(host.delivery(terms(host)), services);
            const stored = inbox.entries().length;
            const refusals = inbox.refusals();
            const intact = yield* receive(host.delivery(), receiver().services);

            expect({
              refused,
              stored,
              refusals,
              intact,
            }).toEqual({
              refused: reason,
              stored: 0,
              refusals: [
                {
                  subscriptionId: id,
                  reason,
                },
              ],
              intact: "accepted",
            });
          },
        );
      },
    );
  },
);

describe(
  "the freshness of GitLab",
  /** Judge the signed time between the signature and the decoding. */
  function describeFreshness() {
    it.effect.each(staleCases)(
      "refuses a time too far $name before it decodes",
      /** The limit itself is accepted and one second more is stale. */
      function refuseStale({ stale, fresh }) {
        return Effect.gen(
          /** Send a broken body at both times and a valid one at the limit. */
          function* compareTimes() {
            const { services } = receiver();
            const old = gitlab.delivery({
              body: notJson,
              signedAt: now + stale,
            });
            const recent = gitlab.delivery({
              body: notJson,
              signedAt: now + fresh,
            });
            const valid = gitlab.delivery({
              signedAt: now + fresh,
            });

            const outcomes = [
              yield* receive(old, services),
              yield* receive(recent, services),
              yield* receive(valid, services),
            ];

            expect(outcomes).toEqual(["stale", "malformed", "accepted"]);
          },
        );
      },
    );

    it.effect(
      "judges the signature before the time",
      /** A stale time of an unproven delivery tells nothing. */
      function signatureBeforeTime() {
        return Effect.gen(
          /** Send a stale time with a wrong and a right key. */
          function* compareStaleKeys() {
            const { services } = receiver();
            const signedAt = now - 301_000;
            const forged = gitlab.delivery({
              key: webhookKeys.gitlab.second,
              signedAt,
            });
            const signed = gitlab.delivery({
              signedAt,
            });

            const outcomes = [
              yield* receive(forged, services),
              yield* receive(signed, services),
              yield* receive(gitlab.delivery(), services),
            ];

            expect(outcomes).toEqual(["unauthenticated", "stale", "accepted"]);
          },
        );
      },
    );
  },
);

/** Name the fields of an event that depend on its kind. */
type Reported = Pick<ReceivedEvent, "object" | "revision" | "action">;

const { revision, runId, number } = webhookSample;

const reported: Readonly<Record<Provider, Readonly<Record<EventKind, Reported>>>> = {
  github: {
    issue: {
      object: `issue/${number}`,
      revision: null,
      action: "opened",
    },
    change: {
      object: `change/${number}`,
      revision,
      action: "opened",
    },
    push: {
      object: null,
      revision,
      action: null,
    },
    ci: {
      object: `run/${runId}`,
      revision,
      action: "completed",
    },
  },
  gitlab: {
    issue: {
      object: `issue/${number}`,
      revision: null,
      action: "open",
    },
    change: {
      object: `change/${number}`,
      revision,
      action: "open",
    },
    push: {
      object: null,
      revision,
      action: null,
    },
    // A pipeline has no action, so its status says what happened.
    ci: {
      object: `run/${runId}`,
      revision,
      action: "success",
    },
  },
};

const stamps: Readonly<
  Record<Provider, Pick<ReceivedEvent, "deliveryId" | "repositoryId" | "signedAt">>
> = {
  github: {
    deliveryId: "00000000-0000-4000-8000-000000000101",
    repositoryId: "101",
    signedAt: null,
  },
  gitlab: {
    deliveryId: "00000000-0000-4000-8000-000000000201",
    repositoryId: "201",
    signedAt: now,
  },
};

const kinds: readonly EventKind[] = ["issue", "change", "push", "ci"];

const followingKind: Readonly<Record<EventKind, EventKind>> = {
  issue: "change",
  change: "push",
  push: "ci",
  ci: "issue",
};

const kindDeliveryIds: Readonly<Record<EventKind, string>> = {
  issue: "00000000-0000-4000-8000-000000000401",
  change: "00000000-0000-4000-8000-000000000402",
  push: "00000000-0000-4000-8000-000000000403",
  ci: "00000000-0000-4000-8000-000000000404",
};

/** Sign the sample delivery of one kind under an ID of its own. */
function kindDelivery(host: Host, kind: EventKind) {
  return host.delivery({
    event: host.events[kind],
    body: host.body(kind),
    deliveryId: kindDeliveryIds[kind],
  });
}

/** Compute the digest that the inbox has to receive. */
function sha256(body: Uint8Array) {
  return createHash("sha256").update(body).digest("hex");
}

/** Keep the projects for which the receiver asked to handle the inbox. */
function wakeRecorder() {
  const projects: string[] = [];

  /** Note one call of the receiver. */
  function accepted(projectId: string) {
    projects.push(projectId);
  }

  return {
    projects,
    accepted,
  };
}

/** List the verdicts of the inbox that refuse a delivery. */
const refusingVerdicts = ["conflict", "backlog"] as const;

describe.each(hosts)(
  "the wake after a delivery of $name",
  /** The receiver only reports the project. It waits for nothing that happens afterwards. */
  function describeWake(host) {
    const { projectId } = subscriptionFor(host.provider);

    it.effect(
      "reports the project once for a new and once for a repeated delivery",
      /** A repeat can follow a crash between the commit and the handling. */
      function reportAccepted() {
        return Effect.gen(
          /** Deliver the same bytes twice. */
          function* deliverTwice() {
            const { services } = receiver();
            const wake = wakeRecorder();
            const delivery = host.delivery();

            const woken: WebhookServices = {
              ...services,
              accepted: wake.accepted,
            };

            const first = yield* receive(delivery, woken);
            const afterFirst = [...wake.projects];
            const second = yield* receive(delivery, woken);

            expect({
              outcomes: [first, second],
              afterFirst,
              projects: wake.projects,
            }).toEqual({
              outcomes: ["accepted", "duplicate"],
              afterFirst: [projectId],
              projects: [projectId, projectId],
            });
          },
        );
      },
    );

    it.effect(
      "reports only after the inbox committed",
      /** A worker that is woken earlier would not find the entry. */
      function reportAfterCommit() {
        return Effect.gen(
          /** Note the order of the commit and the wake. */
          function* noteOrder() {
            const { services } = receiver();
            const order: string[] = [];

            /** Note the end of the write. */
            function noteCommit() {
              order.push("committed");
            }

            /** Note the end of the write as an effect. */
            function noteCommitted() {
              return Effect.sync(noteCommit);
            }

            /** Note the call of the receiver. */
            function noteWake() {
              order.push("woken");
            }

            yield* receive(host.delivery(), {
              ...services,
              inbox: {
                ...services.inbox,
                /** Finish the write one step later, as a database does. */
                accept: (entry) =>
                  Effect.yieldNow.pipe(
                    Effect.andThen(services.inbox.accept(entry)),
                    Effect.tap(noteCommitted),
                  ),
              },
              accepted: noteWake,
            });

            expect(order).toEqual(["committed", "woken"]);
          },
        );
      },
    );

    it.effect(
      "reports nothing for a forged delivery or a failed write",
      /** The same services report the valid delivery that follows. */
      function reportNoRefusal() {
        return Effect.gen(
          /** Refuse, fail and then accept. */
          function* refuseThenAccept() {
            const { services, inbox } = receiver();
            const wake = wakeRecorder();

            const woken: WebhookServices = {
              ...services,
              accepted: wake.accepted,
            };

            const forged = withHeaders(host, {
              [host.signatureHeader]: null,
            });

            const refused = yield* receive(forged, woken);

            inbox.control("fail");

            const failed = yield* receive(host.delivery(), woken);
            const before = [...wake.projects];
            const accepted = yield* receive(host.delivery(), woken);

            expect({
              outcomes: [refused, failed, accepted],
              before,
              projects: wake.projects,
            }).toEqual({
              outcomes: ["unauthenticated", "failed", "accepted"],
              before: [],
              projects: [projectId],
            });
          },
        );
      },
    );

    it.effect.each(refusingVerdicts)(
      "reports nothing for the verdict %s of the inbox",
      /** The inbox stored no new entry, so nothing waits for a worker. */
      function reportNoVerdict(verdict) {
        return Effect.gen(
          /** Let the inbox refuse the entry. */
          function* refuseEntry() {
            const { services } = receiver();
            const wake = wakeRecorder();

            const outcome = yield* receive(host.delivery(), {
              ...services,
              inbox: {
                ...services.inbox,
                /** Refuse every entry with this verdict. */
                accept: () => Effect.succeed(verdict),
              },
              accepted: wake.accepted,
            });

            expect({
              outcome,
              projects: wake.projects,
            }).toEqual({
              outcome: verdict,
              projects: [],
            });
          },
        );
      },
    );

    it.effect(
      "keeps every answer when the report throws",
      /** The host must not deliver again what the inbox holds. */
      function ignoreThrow() {
        return Effect.gen(
          /** Deliver twice with a report that always throws. */
          function* deliverWithThrow() {
            const { services, inbox } = receiver();
            const delivery = host.delivery();
            let calls = 0;

            /** Count the call and fail. */
            function accepted() {
              calls += 1;

              throw Error("The worker is gone");
            }

            const woken: WebhookServices = {
              ...services,
              accepted,
            };

            const outcomes = [yield* receive(delivery, woken), yield* receive(delivery, woken)];

            expect({
              outcomes,
              calls,
              entries: inbox.entries().length,
            }).toEqual({
              outcomes: ["accepted", "duplicate"],
              calls: 2,
              entries: 1,
            });
          },
        );
      },
    );
  },
);

describe.each(hosts)(
  "what gets through from $name",
  /** Keep only the fields of a received event. */
  function describeAdmission(host) {
    const subscription = subscriptionFor(host.provider);

    it.effect.each(kinds)(
      "stores exactly the event of the kind %s",
      /** The digest covers the raw bytes, not a second serialization. */
      function storeEvent(kind) {
        return Effect.gen(
          /** Sign a body with spaces that a serializer would not repeat. */
          function* storeSpacedBody() {
            const { services, inbox } = receiver();
            const delivery = host.delivery({
              event: host.events[kind],
              body: encode(JSON.stringify(host.body(kind), null, 2)),
            });

            yield* receive(delivery, services);

            expect(inbox.entries()).toStrictEqual([
              {
                state: "accepted",
                subscription,
                event: {
                  ...stamps[host.provider],
                  ...reported[host.provider][kind],
                  kind,
                },
                digest: sha256(delivery.body),
              },
            ]);
          },
        );
      },
    );

    it.effect(
      "keeps every private text out of the inbox, the log and the refusals",
      /** Every sample body marks its titles, names, branches and addresses. */
      function hidePrivateTexts() {
        return Effect.gen(
          /** Accept all four kinds and refuse one delivery. */
          function* recordEverything() {
            const { services, inbox, lines } = receiver();

            const outcomes: string[] = [];
            for (const kind of kinds) {
              outcomes.push(yield* receive(kindDelivery(host, kind), services));
            }
            const foreign = host.delivery({
              body: host.foreignRepository,
            });
            outcomes.push(yield* receive(foreign, services));
            const recorded = JSON.stringify([inbox.entries(), inbox.refusals(), lines()]);

            expect({
              outcomes,
              leaked: recorded.includes(marker),
            }).toEqual({
              outcomes: ["accepted", "accepted", "accepted", "accepted", "repository"],
              leaked: false,
            });
          },
        );
      },
    );

    it.effect(
      "logs one line with the subscription, the outcome and the bytes",
      /** A line has no other field. */
      function logDelivery() {
        return Effect.gen(
          /** Accept one delivery. */
          function* logOneDelivery() {
            const { services, lines } = receiver();
            const delivery = host.delivery();

            yield* receive(delivery, services);

            expect(lines()).toStrictEqual([
              {
                subscriptionId: subscription.id,
                outcome: "accepted",
                bytes: delivery.body.byteLength,
              },
            ]);
          },
        );
      },
    );

    it.effect.each(kinds)(
      "refuses the body of another event under the name of the kind %s",
      /** No host signs the event name, so the body has to fit it. */
      function refuseMisnamedBody(kind) {
        return Effect.gen(
          /** Send the body of the following kind under this name. */
          function* compareBodies() {
            const { services } = receiver();
            const misnamed = host.delivery({
              event: host.events[kind],
              body: host.body(followingKind[kind]),
            });

            const outcomes = [
              yield* receive(misnamed, services),
              yield* receive(kindDelivery(host, kind), services),
            ];

            expect(outcomes).toEqual(["malformed", "accepted"]);
          },
        );
      },
    );
  },
);

/** Name a body with a text of the sender in a field that the event keeps. */
type TextCase = {
  /** Name the field that holds the text. */
  readonly name: string;

  /** Select the host. */
  readonly host: Host;

  /** Select the kind of the event. */
  readonly kind: EventKind;

  /** Hold the text in this field and valid values elsewhere. */
  readonly body: SampleBody;
};

const unknownActions: readonly TextCase[] = [
  {
    name: "an issue action of GitHub",
    host: github,
    kind: "issue",
    body: {
      ...githubBody("issue"),
      action: marker,
    },
  },
  {
    name: "an issue action of GitLab",
    host: gitlab,
    kind: "issue",
    body: {
      ...gitlabBody("issue"),
      object_attributes: {
        id: 9007,
        iid: number,
        action: marker,
      },
    },
  },
  {
    name: "a pipeline status of GitLab",
    host: gitlab,
    kind: "ci",
    body: {
      ...gitlabBody("ci"),
      object_attributes: {
        id: runId,
        sha: revision,
        status: marker,
      },
    },
  },
];

const foreignTexts: readonly TextCase[] = [
  {
    name: "a commit of GitHub",
    host: github,
    kind: "push",
    body: {
      ...githubBody("push"),
      after: marker,
    },
  },
  {
    name: "a commit of GitLab",
    host: gitlab,
    kind: "push",
    body: {
      ...gitlabBody("push"),
      after: marker,
      checkout_sha: marker,
    },
  },
  {
    name: "an issue number of GitHub",
    host: github,
    kind: "issue",
    body: {
      ...githubBody("issue"),
      issue: {
        id: 9007,
        number: marker,
      },
    },
  },
  {
    name: "an issue number of GitLab",
    host: gitlab,
    kind: "issue",
    body: {
      ...gitlabBody("issue"),
      object_attributes: {
        id: 9007,
        iid: marker,
        action: "open",
      },
    },
  },
];

describe(
  "the texts of a sender",
  /** Let no free text pass as a field of an event. */
  function describeSenderTexts() {
    it.effect.each(unknownActions)(
      "names $name other if the list lacks it",
      /** The action is one word of a fixed list. */
      function replaceUnknownAction({ host, kind, body }) {
        return Effect.gen(
          /** Accept the delivery and read the stored action. */
          function* storeUnknownAction() {
            const { services, inbox } = receiver();
            const delivery = host.delivery({
              event: host.events[kind],
              body,
            });

            yield* receive(delivery, services);
            const actions = inbox.entries().map(
              /** Read the stored action. */
              function actionOf({ event }) {
                return event.action;
              },
            );

            expect(actions).toEqual(["other"]);
          },
        );
      },
    );

    it.effect.each(foreignTexts)(
      "refuses a text in place of $name",
      /** A number or a commit has a fixed form. */
      function refuseForeignText({ host, kind, body }) {
        return Effect.gen(
          /** Send the defective delivery and then its neighbor. */
          function* compareForms() {
            const { services } = receiver();
            const defective = host.delivery({
              event: host.events[kind],
              body,
            });

            const outcomes = [
              yield* receive(defective, services),
              yield* receive(kindDelivery(host, kind), services),
            ];

            expect(outcomes).toEqual(["malformed", "accepted"]);
          },
        );
      },
    );
  },
);

/** Name a further event of the CI with its smallest body. */
type CiCase = {
  /** Select the host. */
  readonly host: Host;

  /** Name the event. */
  readonly event: string;

  /** Hold the smallest valid body. */
  readonly body: SampleBody;

  /** Expect this object. */
  readonly object: ReceivedEvent["object"];
};

const githubRepository = {
  repository: githubBody("ci").repository,
  sender: githubBody("ci").sender,
};

const checkRun = {
  id: runId,
  head_sha: revision,
  status: "completed",
  conclusion: "success",
  name: `${marker} check`,
};

const ciCases: readonly CiCase[] = [
  {
    host: github,
    event: "check_run",
    body: {
      ...githubRepository,
      action: "completed",
      check_run: checkRun,
    },
    object: `run/${runId}`,
  },
  {
    host: github,
    event: "check_suite",
    body: {
      ...githubRepository,
      action: "completed",
      check_suite: checkRun,
    },
    object: `run/${runId}`,
  },
  {
    host: github,
    event: "status",
    body: {
      ...githubRepository,
      id: runId,
      sha: revision,
      state: "success",
      context: `${marker} context`,
    },
    object: null,
  },
  {
    host: gitlab,
    event: "Job Hook",
    body: {
      object_kind: "build",
      project: gitlabBody("ci").project,
      project_id: 201,
      build_id: runId,
      build_name: `${marker} job`,
      build_status: "success",
      ref: `${marker}-branch`,
      sha: revision,
    },
    object: `run/${runId}`,
  },
];

describe(
  "the further events of the CI",
  /** Report each of them as the kind ci. */
  function describeCiEvents() {
    it.effect.each(ciCases)(
      "stores $event as ci",
      /** The object is a run, or nothing for a commit status. */
      function storeCiEvent({ host, event, body, object }) {
        return Effect.gen(
          /** Accept the delivery and read what was kept. */
          function* storeRun() {
            const { services, inbox } = receiver();
            const delivery = host.delivery({
              event,
              body,
            });

            yield* receive(delivery, services);
            const stored = inbox.entries().map(
              /** Read the fields that name the run. */
              function runOf({ event: kept }) {
                return {
                  kind: kept.kind,
                  object: kept.object,
                  revision: kept.revision,
                };
              },
            );

            expect(stored).toEqual([
              {
                kind: "ci",
                object,
                revision,
              },
            ]);
          },
        );
      },
    );
  },
);

/** Sign a ping of GitHub with one of its keys. */
function pingDelivery(key: string) {
  return githubDelivery({
    event: "ping",
    body: {
      ...githubRepository,
      zen: `${marker} zen`,
      hook_id: 1001,
    },
    key,
  });
}

describe(
  "the events that only GitHub has",
  /** Judge a ping and the reviews of a pull request. */
  function describeGithubEvents() {
    it.effect(
      "accepts an authenticated ping without writing",
      /** The failing next write proves that a ping makes none. */
      function acceptPing() {
        return Effect.gen(
          /** Send a forged ping and then a signed one. */
          function* sendPings() {
            const { services, inbox } = receiver();
            const forged = yield* receive(pingDelivery(webhookKeys.github.second), services);

            inbox.control("fail");
            const signed = yield* receive(pingDelivery(webhookKeys.github.first), services);

            expect({
              forged,
              signed,
              entries: inbox.entries(),
            }).toEqual({
              forged: "unauthenticated",
              signed: "accepted",
              entries: [],
            });
          },
        );
      },
    );

    it.effect.each(["review", "comment", "thread"])(
      "refuses a change with the field %s",
      /** This field belongs to a review event, which has other rules. */
      function refuseReviewBody(field) {
        return Effect.gen(
          /** Send the review body and then the plain change. */
          function* compareChangeBodies() {
            const { services } = receiver();
            const review = github.delivery({
              event: "pull_request",
              body: {
                ...githubBody("change"),
                [field]: {
                  id: 9007,
                },
              },
            });

            const outcomes = [
              yield* receive(review, services),
              yield* receive(kindDelivery(github, "change"), services),
            ];

            expect(outcomes).toEqual(["malformed", "accepted"]);
          },
        );
      },
    );
  },
);

/** Name a second delivery, the room of the backlog and what the inbox then holds. */
type InboxCase = {
  /** Name the case. */
  readonly name: string;

  /** Allow this many open rows. */
  readonly backlog: number;

  /** Build the second delivery. */
  readonly second: (host: Host) => RawDelivery;

  /** Expect these outcomes in the order of the deliveries. */
  readonly outcomes: readonly string[];

  /** Expect rows in these states. */
  readonly states: readonly string[];

  /** Expect these counted refusals. */
  readonly refused: readonly string[];
};

const inboxCases: readonly InboxCase[] = [
  {
    name: "a duplicate",
    backlog: 100,
    second: /** Send the first delivery again. */ (host) => kindDelivery(host, "issue"),
    outcomes: ["accepted", "duplicate"],
    states: ["accepted"],
    refused: [],
  },
  {
    name: "a conflict",
    backlog: 100,
    second: /** Reuse the ID of the first delivery for another content. */ (host) =>
      host.delivery({
        event: host.events.change,
        body: host.body("change"),
        deliveryId: kindDeliveryIds.issue,
      }),
    outcomes: ["accepted", "conflict"],
    states: ["accepted", "quarantined"],
    refused: ["conflict"],
  },
  {
    name: "a full backlog",
    backlog: 1,
    second: /** Send another event. */ (host) => kindDelivery(host, "change"),
    outcomes: ["accepted", "backlog"],
    states: ["accepted"],
    refused: ["backlog"],
  },
  {
    name: "a backlog with room",
    backlog: 2,
    second: /** Send another event. */ (host) => kindDelivery(host, "change"),
    outcomes: ["accepted", "accepted"],
    states: ["accepted", "accepted"],
    refused: [],
  },
];

/** Name a refusal whose count cannot be written. */
type UncountedCase = {
  /** Name the cause. */
  readonly name: string;

  /** Expect this refusal. */
  readonly reason: string;

  /** Change the signed delivery. */
  readonly terms: (host: Host) => Terms;
};

const uncountedCases: readonly UncountedCase[] = [
  {
    name: "a wrong key",
    reason: "unauthenticated",
    terms: /** Sign with the other key. */ (host) => ({
      key: webhookKeys[host.provider].second,
    }),
  },
  {
    name: "another repository",
    reason: "repository",
    terms: /** Name another repository. */ (host) => ({
      body: host.foreignRepository,
    }),
  },
];

/** Answer that the keychain holds nothing. */
function emptyKeychain() {
  return Promise.resolve(undefined);
}

/** Know no alias, so that no key can be read. */
function unboundSecrets({ authorize, consume }: WebhookSecretBoundary) {
  return localSecrets({
    bindings: new Map(),
    environment: {},
    keychain: emptyKeychain,
    authorize,
    consume,
  });
}

/** Fail to read a subscription, as an unreachable store would. */
function unreachableSubscription() {
  return Effect.die(Error("The store is unreachable"));
}

/** Name a service that never answers. */
type SilentCase = {
  /** Name the service. */
  readonly name: string;

  /** Replace the working service with one that waits for good. */
  readonly silence: (services: WebhookServices, wait: Effect.Effect<never>) => WebhookServices;
};

const silentCases: readonly SilentCase[] = [
  {
    name: "the store of the subscriptions",
    silence: /** Read no subscription. */ (services, wait) => ({
      ...services,
      subscription: /** Wait instead of reading. */ () => wait,
    }),
  },
  {
    name: "the inbox",
    silence: /** Store no event. */ (services, wait) => ({
      ...services,
      inbox: {
        ...services.inbox,
        accept: /** Wait instead of storing. */ () => wait,
      },
    }),
  },
];

/** Name a service that fails before the inbox is reached. */
type BrokenCase = {
  /** Name the failure. */
  readonly name: string;

  /** Replace the working service. */
  readonly broken: Partial<WebhookServices>;
};

const brokenCases: readonly BrokenCase[] = [
  {
    name: "a key that cannot be read",
    broken: {
      secrets: unboundSecrets,
    },
  },
  {
    name: "a subscription that cannot be read",
    broken: {
      subscription: unreachableSubscription,
    },
  },
];

describe.each(hosts)(
  "the inbox behind $name",
  /** Keep the verdict of the inbox and survive its failures. */
  function describeInbox(host) {
    it.effect.each(inboxCases)(
      "keeps the outcome of $name",
      /** The second delivery meets the row of the first one. A refusal is counted once. */
      function keepVerdict({ backlog, second, outcomes, states, refused }) {
        return Effect.gen(
          /** Send two deliveries to one inbox. */
          function* sendTwice() {
            const subscription = subscriptionFor(host.provider);
            const { services, inbox } = receiver({
              subscriptions: [
                {
                  ...subscription,
                  limits: {
                    ...subscription.limits,
                    backlog,
                  },
                },
              ],
            });

            const observed = [
              yield* receive(kindDelivery(host, "issue"), services),
              yield* receive(second(host), services),
            ];
            const stored = inbox.entries().map(
              /** Read the state of a row. */
              function stateOf({ state }) {
                return state;
              },
            );
            const counted = inbox.refusals().map(
              /** Read the reason of a counted refusal. */
              function reasonOf({ reason }) {
                return reason;
              },
            );

            expect({
              observed,
              stored,
              counted,
            }).toEqual({
              observed: outcomes,
              stored: states,
              counted: refused,
            });
          },
        );
      },
    );

    it.effect(
      "accepts a delivery once after the inbox failed",
      /** A failed write stores nothing and asks for another delivery. */
      function recoverDelivery() {
        return Effect.gen(
          /** Deliver three times around one failure. */
          function* deliverAgain() {
            const { services, inbox } = receiver();
            const delivery = host.delivery();
            inbox.control("fail");

            const outcomes = [
              yield* receive(delivery, services),
              yield* receive(delivery, services),
              yield* receive(delivery, services),
            ];

            expect({
              outcomes,
              entries: inbox.entries().length,
            }).toEqual({
              outcomes: ["failed", "accepted", "duplicate"],
              entries: 1,
            });
          },
        );
      },
    );

    it.effect.each(uncountedCases)(
      "still refuses $name if the count fails",
      /** The failing write is used up by the count, so the next delivery is stored. */
      function refuseWithoutCount({ reason, terms }) {
        return Effect.gen(
          /** Fail the count of the refusal. */
          function* failCount() {
            const { services, inbox } = receiver();
            inbox.control("fail");

            const outcomes = [
              yield* receive(host.delivery(terms(host)), services),
              yield* receive(host.delivery(), services),
            ];

            expect(outcomes).toEqual([reason, "accepted"]);
          },
        );
      },
    );

    it.effect.each(silentCases)(
      "fails after ten seconds without an answer of $name",
      /** A hung service must not hold one of the few places of the listener. */
      function endSilence({ silence }) {
        return Effect.gen(
          /** Look at the delivery just before and at the end of its time. */
          function* waitForSilence() {
            const { services } = receiver();
            const delivery = host.delivery();
            const asked = yield* Deferred.make<void>();
            const wait = Deferred.succeed(asked, undefined).pipe(Effect.andThen(Effect.never));

            yield* TestClock.setTime(now);

            const pending = yield* receiveDelivery(delivery, silence(services, wait)).pipe(
              Effect.forkChild,
            );

            yield* Deferred.await(asked);
            yield* TestClock.adjust(9999);

            const early = pending.pollUnsafe();

            yield* TestClock.adjust(1);

            const outcome = yield* Fiber.join(pending);
            const intact = yield* receive(delivery, services);

            expect({
              early,
              outcome,
              intact,
            }).toEqual({
              early: undefined,
              outcome: "failed",
              intact: "accepted",
            });
          },
        );
      },
    );

    it.effect.each(brokenCases)(
      "fails for $name",
      /** The host has to deliver again. */
      function failDelivery({ broken }) {
        return Effect.gen(
          /** Send one delivery to broken and to whole services. */
          function* compareServices() {
            const { services, inbox } = receiver();
            const delivery = host.delivery();

            const failed = yield* receive(delivery, {
              ...services,
              ...broken,
            });
            const stored = inbox.entries().length;
            const intact = yield* receive(delivery, services);

            expect({
              failed,
              stored,
              intact,
            }).toEqual({
              failed: "failed",
              stored: 0,
              intact: "accepted",
            });
          },
        );
      },
    );
  },
);

/** Reserve no port: take a free one of the loopback interface and release it. */
async function freePort() {
  const probe = createServer().listen(0, "127.0.0.1");

  await once(probe, "listening");

  const port = tcpPort(probe.address());

  await stop(probe);

  return port;
}

/** Open the listener for the scope of the test. */
const listen = Effect.fn(
  /** Choose a port and serve on it. */
  function* listenOnFreePort(services: WebhookServices) {
    const port = yield* Effect.promise(freePort);

    const { origin } = yield* serveWebhooks(
      {
        host: "127.0.0.1",
        port,
      },
      services,
    );

    return {
      origin,
      port,
    };
  },
);

/** Sign a delivery at the real time, which the listener reads. */
function liveDelivery(host: Host, terms: Terms = {}) {
  return host.delivery({
    signedAt: Date.now(),
    ...terms,
  });
}

/** List one pair for each value of each header. */
function headerPairs({ headers }: RawDelivery): [string, string][] {
  return [...headers].flatMap(
    /** Repeat the name for every value. */
    function pairsOfHeader([name, values]) {
      return values.map(
        /** Pair the name with one value. */
        function pairOfValue(value): [string, string] {
          return [name, value];
        },
      );
    },
  );
}

/** Ask with fetch and read the status with the whole body. */
function send(url: string, init: RequestInit) {
  return Effect.promise(
    /** Collect the answer. */
    async function readAnswer(signal) {
      const response = await fetch(url, {
        ...init,
        signal,
      });

      return {
        status: response.status,
        body: await response.text(),
      };
    },
  );
}

/** Send a delivery to the route of its subscription. */
function post(origin: string, delivery: RawDelivery) {
  return send(`${origin}/v1/webhooks/${delivery.subscriptionId}`, {
    method: "POST",
    headers: headerPairs(delivery),
    body: new Uint8Array(delivery.body),
  });
}

/** Read every status of a connection, also of an interim answer. */
function statusesOf(text: string) {
  return [...text.matchAll(/^HTTP\/1\.1 (\d{3})/gmu)].map(
    /** Read the number of a status line. */
    function statusOfLine(match) {
      return Number(match[1]);
    },
  );
}

/** Collect the statuses until the connection closes. A connection that stays open fails. */
function answerOf(socket: ReturnType<typeof createConnection>) {
  return new Promise<readonly number[]>(
    /** Listen before anything is sent. */
    function awaitClose(resolve, reject) {
      let text = "";

      socket.on(
        "data",
        /** Keep the received bytes. */
        function keep(chunk) {
          text += chunk.toString("latin1");
        },
      );

      // A reset closes the connection too, so only the close decides.
      socket.on("error", /** Ignore a reset. */ function ignoreReset() {});

      socket.once(
        "timeout",
        /** Give up on a silent server. */
        function abandon() {
          reject(Error("The server keeps the connection open"));

          socket.destroy();
        },
      );

      socket.once(
        "close",
        /** Report what arrived. */
        function report() {
          resolve(statusesOf(text));
        },
      );
    },
  );
}

/** Wait until the server asks for the body, or closes without asking. */
function continuationOf(socket: ReturnType<typeof createConnection>) {
  return new Promise<void>(
    /** Watch for the interim status. */
    function awaitContinue(resolve) {
      let text = "";

      socket.on(
        "data",
        /** Resolve at the interim status. */
        function watch(chunk) {
          text += chunk.toString("latin1");

          if (statusesOf(text).includes(100)) {
            resolve();
          }
        },
      );

      socket.once(
        "close",
        /** Never leave the test waiting. */
        function giveUp() {
          resolve();
        },
      );
    },
  );
}

/** Connect to the listener for requests that fetch cannot send. */
async function connectRaw(origin: string) {
  const socket = createConnection({
    host: "127.0.0.1",
    port: Number(new URL(origin).port),
  });

  const answer = answerOf(socket);

  const continued = continuationOf(socket);

  socket.setTimeout(3000);

  await once(socket, "connect");

  return {
    socket,
    answer,
    continued,
  };
}

/** Open a raw connection that the scope of the test destroys. */
function rawConnection(origin: string) {
  /** Connect when the effect runs. */
  function connectOnce() {
    return connectRaw(origin);
  }

  /** Drop the connection at the end of the test. */
  function dropConnection({ socket }: Awaited<ReturnType<typeof connectRaw>>) {
    return Effect.sync(
      /** Destroy the socket. */
      function destroySocket() {
        socket.destroy();
      },
    );
  }

  return Effect.acquireRelease(Effect.promise(connectOnce), dropConnection);
}

/** Frame the head of a delivery by hand. */
function requestHead(origin: string, delivery: RawDelivery, framing: readonly string[]) {
  const headers = headerPairs(delivery).map(
    /** Write one header line. */
    function headerLine([name, value]) {
      return `${name}: ${value}`;
    },
  );

  const lines = [
    `POST /v1/webhooks/${delivery.subscriptionId} HTTP/1.1`,
    `Host: ${new URL(origin).host}`,
    "Connection: close",
    ...headers,
    ...framing,
  ];

  return `${lines.join("\r\n")}\r\n\r\n`;
}

/** Send bytes by hand and collect the statuses of the connection. */
const exchangeRaw = Effect.fn(
  /** Write every part and wait for the close. */
  function* writeParts(origin: string, parts: readonly (string | Uint8Array)[]) {
    const { socket, answer } = yield* rawConnection(origin);

    for (const part of parts) {
      socket.write(part);
    }

    return yield* Effect.promise(
      /** Wait for the server to close. */
      function awaitAnswer() {
        return answer;
      },
    );
  },
);

/** Send a whole delivery by hand, so that a repeated header stays repeated. */
function postRaw(origin: string, delivery: RawDelivery) {
  const head = requestHead(origin, delivery, [`Content-Length: ${delivery.body.byteLength}`]);

  return exchangeRaw(origin, [head, delivery.body]);
}

/** Frame one chunk of a chunked body. */
function chunk(bytes: Uint8Array) {
  return Buffer.concat([
    Buffer.from(`${bytes.byteLength.toString(16)}\r\n`),
    bytes,
    Buffer.from("\r\n"),
  ]);
}

/** Allow the sample subscription exactly the bytes of this body. */
function limitedTo(host: Host, bodyBytes: number) {
  const subscription = subscriptionFor(host.provider);

  return receiver({
    subscriptions: [
      {
        ...subscription,
        limits: {
          ...subscription.limits,
          bodyBytes,
        },
      },
    ],
  });
}

/** Send a head alone and wait until the server asks for the body. */
const holdRequest = Effect.fn(
  /** Keep the request open. */
  function* holdWithoutBody(origin: string, head: string) {
    const connection = yield* rawConnection(origin);

    connection.socket.write(head);

    yield* Effect.promise(
      /** Wait for the interim status. */
      function awaitContinue() {
        return connection.continued;
      },
    );

    return connection;
  },
);

/** Send the waiting body and read the final status. */
function finishRequest(
  { socket, answer }: Awaited<ReturnType<typeof connectRaw>>,
  body: Uint8Array,
) {
  return Effect.promise(
    /** Write the body and wait for the close. */
    async function sendBody() {
      socket.write(body);

      const statuses = await answer;

      return statuses.at(-1);
    },
  );
}

/** Name a delivery, the state of the inbox and the status that answers it. */
type AnswerCase = {
  /** Name the delivery. */
  readonly name: string;

  /** Expect this status. */
  readonly status: number;

  /** Let the next write succeed or fail. */
  readonly mode:
    /** The write succeeds. */
    | "answer"
    /** The write fails once and stores nothing. */
    | "fail";

  /** Build the delivery. */
  readonly send: (host: Host) => RawDelivery;
};

const answerCases: readonly AnswerCase[] = [
  {
    name: "an accepted delivery",
    status: 202,
    mode: "answer",
    send: /** Send the valid delivery. */ (host) => liveDelivery(host),
  },
  {
    name: "a wrong signature",
    status: 401,
    mode: "answer",
    send: /** Sign with the other key. */ (host) =>
      liveDelivery(host, {
        key: webhookKeys[host.provider].second,
      }),
  },
  {
    name: "an unknown subscription",
    status: 401,
    mode: "answer",
    send: /** Address nobody. */ (host) => ({
      ...liveDelivery(host),
      subscriptionId: unknownId,
    }),
  },
  {
    name: "a body that is no JSON",
    status: 400,
    mode: "answer",
    send: /** Sign a plain text. */ (host) =>
      liveDelivery(host, {
        body: notJson,
      }),
  },
  {
    name: "another repository",
    status: 403,
    mode: "answer",
    send: /** Name another repository. */ (host) =>
      liveDelivery(host, {
        body: host.foreignRepository,
      }),
  },
  {
    name: "a failed write",
    status: 503,
    mode: "fail",
    send: /** Send the valid delivery. */ (host) => liveDelivery(host),
  },
];

describe.each(hosts)(
  "the listener for $name",
  /** Answer with a status alone and keep the limits. */
  function describeListener(host) {
    const { id } = subscriptionFor(host.provider);

    it.live.each(answerCases)(
      "answers $name with $status and no body",
      /** The valid delivery is accepted afterwards. */
      function answerStatus({ status, mode, send: build }) {
        return Effect.gen(
          /** Send the case and then the valid delivery. */
          function* compareAnswers() {
            const { services, inbox } = receiver();
            const { origin } = yield* listen(services);
            inbox.control(mode);

            const answer = yield* post(origin, build(host));
            const intact = yield* post(origin, liveDelivery(host));

            expect({
              answer,
              intact: intact.status,
            }).toEqual({
              answer: {
                status,
                body: "",
              },
              intact: 202,
            });
          },
        );
      },
    );

    it.live(
      "answers a conflict with 409 and no body",
      /** Another content reuses the ID of an accepted delivery. */
      function answerConflict() {
        return Effect.gen(
          /** Send two contents under one ID. */
          function* sendConflict() {
            const { origin } = yield* listen(receiver().services);
            const other = liveDelivery(host, {
              event: host.events.change,
              body: host.body("change"),
            });

            const answers = [yield* post(origin, liveDelivery(host)), yield* post(origin, other)];

            expect(answers).toEqual([
              {
                status: 202,
                body: "",
              },
              {
                status: 409,
                body: "",
              },
            ]);
          },
        );
      },
    );

    it.live.each([
      {
        header: host.signatureHeader,
      },
      {
        header: host.deliveryHeader,
      },
    ])(
      "answers a repeated $header line with 401",
      /** The listener must not join or drop the second line. */
      function refuseRepeatedLine({ header }) {
        return Effect.gen(
          /** Send the same line twice and then once. */
          function* sendRepeatedLine() {
            const { origin } = yield* listen(receiver().services);
            const delivery = liveDelivery(host);
            const values = headerValues(delivery, header);
            const repeated = {
              ...delivery,
              headers: new Map(delivery.headers).set(header, [...values, ...values]),
            };

            const statuses = [yield* postRaw(origin, repeated), yield* postRaw(origin, delivery)];

            expect(statuses).toEqual([[401], [202]]);
          },
        );
      },
    );

    it.live.each([
      {
        method: "GET",
        path: `/v1/webhooks/${id}`,
      },
      {
        method: "PUT",
        path: `/v1/webhooks/${id}`,
      },
      {
        method: "POST",
        path: "/",
      },
      {
        method: "POST",
        path: "/v1/webhooks",
      },
      {
        method: "POST",
        path: `/v1/other/${id}`,
      },
      {
        method: "POST",
        path: `/v1/webhooks/${id}/more`,
      },
    ])(
      "answers $method $path with 404",
      /** The listener has one route. */
      function hideOtherRoutes({ method, path }) {
        return Effect.gen(
          /** Ask the other route and then the one of the subscription. */
          function* askRoutes() {
            const { origin } = yield* listen(receiver().services);

            const other = yield* send(`${origin}${path}`, {
              method,
            });
            const route = yield* post(origin, liveDelivery(host));

            expect([other.status, route.status]).toEqual([404, 202]);
          },
        );
      },
    );

    it.live(
      "refuses a larger declared length without asking for the body",
      /** The declared length of exactly the limit passes. */
      function refuseDeclaredLength() {
        return Effect.gen(
          /** Declare one byte too much and send nothing. */
          function* declareLengths() {
            const delivery = liveDelivery(host);
            const limit = delivery.body.byteLength;
            const { services, inbox } = limitedTo(host, limit);
            const { origin } = yield* listen(services);
            const over = requestHead(origin, delivery, [
              `Content-Length: ${limit + 1}`,
              "Expect: 100-continue",
            ]);
            const within = requestHead(origin, delivery, [
              `Content-Length: ${limit}`,
              "Expect: 100-continue",
            ]);

            const refused = yield* exchangeRaw(origin, [over]);
            const accepted = yield* exchangeRaw(origin, [within, delivery.body]);

            expect({
              refused,
              accepted: accepted.at(-1),
              entries: inbox.entries().length,
            }).toEqual({
              refused: [413],
              accepted: 202,
              entries: 1,
            });
          },
        );
      },
    );

    it.live(
      "closes a chunked body that grows past the limit",
      /** No last chunk is sent, so only the limit can end the request. */
      function closeGrowingBody() {
        return Effect.gen(
          /** Send one byte more than allowed and then exactly the limit. */
          function* sendChunks() {
            const delivery = liveDelivery(host);
            const { services, inbox } = limitedTo(host, delivery.body.byteLength);
            const { origin } = yield* listen(services);
            const head = requestHead(origin, delivery, ["Transfer-Encoding: chunked"]);

            const over = yield* exchangeRaw(origin, [
              head,
              chunk(delivery.body),
              chunk(encode(" ")),
            ]);
            const stored = inbox.entries().length;
            const within = yield* exchangeRaw(origin, [head, chunk(delivery.body), "0\r\n\r\n"]);

            expect({
              taken: over.includes(202),
              stored,
              within: within.at(-1),
            }).toEqual({
              taken: false,
              stored: 0,
              within: 202,
            });
          },
        );
      },
    );

    it.live(
      "answers more than sixteen requests at once with 503",
      /** Sixteen requests wait for their bodies and hold every place. */
      function limitConcurrency() {
        return Effect.gen(
          /** Fill the listener, ask twice more and release it. */
          function* holdSixteen() {
            const { origin } = yield* listen(receiver().services);
            const delivery = liveDelivery(host);
            const head = requestHead(origin, delivery, [
              `Content-Length: ${delivery.body.byteLength}`,
              "Expect: 100-continue",
            ]);
            const sixteen = Array.from<string>({
              length: 16,
            }).fill(head);
            const held = yield* Effect.forEach(
              sixteen,
              /** Hold one place of the listener. */
              function holdPlace(request) {
                return holdRequest(origin, request);
              },
            );

            const excess = [
              (yield* post(origin, delivery)).status,
              (yield* post(origin, delivery)).status,
            ];
            const released = yield* Effect.forEach(
              held,
              /** Release one place. */
              function releasePlace(connection) {
                return finishRequest(connection, delivery.body);
              },
              {
                concurrency: "unbounded",
              },
            );
            const after = (yield* post(origin, delivery)).status;

            expect({
              excess,
              released,
              after,
            }).toEqual({
              excess: [503, 503],
              released: Array.from<number>({
                length: 16,
              }).fill(202),
              after: 202,
            });
          },
        );
      },
    );
  },
);

describe(
  "the address of the listener",
  /** Bind the loopback interface and bound a length before any lookup. */
  function describeAddress() {
    it.live(
      "listens on 127.0.0.1 at its own port",
      /** The origin names the loopback address. */
      function bindLoopback() {
        return Effect.gen(
          /** Open one listener. */
          function* openListener() {
            const { origin, port } = yield* listen(receiver().services);

            expect(origin).toBe(`http://127.0.0.1:${port}`);
          },
        );
      },
    );

    it.live.each([
      {
        host: "0.0.0.0",
      },
      {
        host: "::1",
      },
      {
        host: "localhost",
      },
      {
        port: 80,
      },
    ])(
      "opens no listener for $host $port",
      /** Only the loopback address and an unprivileged port are valid. */
      function refuseAddress(changes) {
        return Effect.gen(
          /** Open the wrong address and then the valid one. */
          function* openBothAddresses() {
            const valid = {
              host: "127.0.0.1",
              port: yield* Effect.promise(freePort),
            };
            const { services } = receiver();

            const refused = yield* Effect.flip(
              serveWebhooks(
                {
                  ...valid,
                  ...changes,
                },
                services,
              ),
            );
            const { origin } = yield* serveWebhooks(valid, services);

            expect([refused.reason, origin]).toEqual(["invalid", `http://127.0.0.1:${valid.port}`]);
          },
        );
      },
    );

    it.live(
      "refuses more than 16 KiB of headers",
      /** The limit covers all headers together. */
      function refuseLargeHeaders() {
        return Effect.gen(
          /** Pad a valid delivery beyond the limit and then well below it. */
          function* sendPaddedHeaders() {
            const { services, inbox } = receiver();
            const { origin } = yield* listen(services);
            const delivery = liveDelivery(github);

            /** Add a header that proves nothing. */
            function padded(length: number) {
              return {
                ...delivery,
                headers: new Map(delivery.headers).set("x-padding", ["a".repeat(length)]),
              };
            }

            const refused = yield* postRaw(origin, padded(16_384));
            const stored = inbox.entries().length;
            const accepted = yield* postRaw(origin, padded(8192));

            expect({
              refused,
              stored,
              accepted,
            }).toEqual({
              refused: [431],
              stored: 0,
              accepted: [202],
            });
          },
        );
      },
    );

    it.live(
      "refuses a length above 25 MiB for an unknown subscription",
      /** No subscription can allow this length. */
      function refuseHugeLength() {
        return Effect.gen(
          /** Declare the length and send nothing. */
          function* declareHugeLength() {
            const { origin } = yield* listen(receiver().services);
            const delivery = {
              ...liveDelivery(github),
              subscriptionId: unknownId,
            };
            const head = requestHead(origin, delivery, [
              "Content-Length: 26214401",
              "Expect: 100-continue",
            ]);

            const statuses = yield* exchangeRaw(origin, [head]);

            expect(statuses).toEqual([413]);
          },
        );
      },
    );
  },
);

/** Open the local API with a handler that counts what reaches it. */
const serveCommands = Effect.fn(
  /** Remove the socket directory after the listener stopped. */
  function* serveCountedCommands() {
    const { settings } = yield* Effect.acquireRelease(
      Effect.promise(fixture),
      /** Delete the temporary directory. */
      function removeDirectory({ remove }) {
        return Effect.sync(remove);
      },
    );

    let handled = 0;

    const server = yield* serveLocal(
      settings,
      /** Stand for a command that would start something. */
      function countCommand(_request, response) {
        handled += 1;

        response.end();
      },
    );

    return {
      server,
      handled: /** Count the calls of the handler. */ function countCalls() {
        return handled;
      },
    };
  },
);

describe.each(hosts)(
  "the separation of $name from the local API",
  /** Share neither an address nor a credential with the command API. */
  function describeSeparation(host) {
    const { id } = subscriptionFor(host.provider);

    it.live(
      "starts nothing through the address of the local API",
      /** A signature is no bearer. */
      function refuseAtCommandAddress() {
        return Effect.gen(
          /** Send one valid delivery to both addresses. */
          function* sendToBoth() {
            const { services, inbox } = receiver();
            const commands = yield* serveCommands();
            const { origin } = yield* listen(services);
            const delivery = liveDelivery(host);

            const command = yield* post(commands.server.origin, delivery);
            const stored = inbox.entries().length;
            const webhook = yield* post(origin, delivery);

            expect({
              command: command.status,
              handled: commands.handled(),
              stored,
              webhook: webhook.status,
            }).toEqual({
              command: 401,
              handled: 0,
              stored: 0,
              webhook: 202,
            });
          },
        );
      },
    );

    it.live(
      "gives the bearer of the local API nothing",
      /** The listener knows no bearer. */
      function ignoreBearer() {
        return Effect.gen(
          /** Present the bearer to the webhook listener. */
          function* presentBearer() {
            const commands = yield* serveCommands();
            const { origin } = yield* listen(receiver().services);
            const headers = {
              authorization: bearer(commands.server),
            };

            const root = yield* send(`${origin}/`, {
              method: "POST",
              headers,
            });
            const unsigned = yield* send(`${origin}/v1/webhooks/${id}`, {
              method: "POST",
              headers,
              body: "{}",
            });
            const signed = yield* post(origin, liveDelivery(host));

            expect([root.status, unsigned.status, signed.status]).toEqual([404, 401, 202]);
          },
        );
      },
    );
  },
);

/** Match a module that the receiver must not reach. */
const forbiddenModule = /^(?:runtime|state|orchestration)\/|^api\/operations(?:\.ts)?$/u;

/** Find the forbidden modules that the import lines of a source in `api/` name. */
function forbiddenImports(source: string) {
  const imports = source.matchAll(/(?:\bfrom|\bimport|\brequire)\s*\(?\s*["']([^"']+)["']/gu);

  const modules = [...imports].map(
    /** Resolve a specifier from the directory of the receiver. */
    function resolveSpecifier(match) {
      return posix.join("api", match[1] ?? "");
    },
  );

  return modules.filter(
    /** Keep the forbidden ones. */
    function isForbidden(path) {
      return forbiddenModule.test(path);
    },
  );
}

describe(
  "the sources of the receiver",
  /** Import nothing that could start or write. */
  function describeSources() {
    it.each([
      {
        line: 'import type { Operations } from "./operations.ts";',
        found: ["api/operations.ts"],
      },
      {
        line: 'export type { Host } from "../runtime/repository-host.ts";',
        found: ["runtime/repository-host.ts"],
      },
      {
        line: 'const inbox = await import("../state/postgres-inbox.ts");',
        found: ["state/postgres-inbox.ts"],
      },
      {
        line: 'type Tool = import("../orchestration/tools.ts").Tool;',
        found: ["orchestration/tools.ts"],
      },
      {
        line: 'import { listen } from "./local-http.ts";',
        found: [],
      },
    ])(
      "judges the line $line",
      /** The check itself has to find a forbidden import. */
      function judgeLine({ line, found }) {
        expect(forbiddenImports(line)).toEqual(found);
      },
    );

    it.each(["./webhook.ts", "./github-webhook.ts", "./gitlab-webhook.ts"])(
      "finds no forbidden import in %s",
      /** Read the source of the product. */
      function judgeSource(file) {
        const source = readFileSync(new URL(file, import.meta.url), "utf8");

        const found = forbiddenImports(source);

        expect(found).toEqual([]);
      },
    );
  },
);
