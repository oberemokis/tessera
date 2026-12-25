import { createHmac } from "node:crypto";
import { Effect } from "effect";
import { localSecrets } from "../policies/local-secrets.ts";
import type { SecretReference } from "../policies/secrets.ts";
import type { DeliveryRefusal, EventKind, Subscription } from "../policies/subscription.ts";
import {
  InboxFailure,
  type DeliveryLine,
  type InboxEntry,
  type InboxVerdict,
  type RawDelivery,
  type WebhookFormat,
  type WebhookSecretBoundary,
  type WebhookServices,
} from "./webhook.ts";

/** Select the host that a sample imitates. */
type Provider = Subscription["provider"];

/** Select one of the two sample keys of a host. */
export type KeyName =
  /** The subscription starts with this key. */
  | "first"
  /** A rotation replaces the first key by this one. */
  | "second";

const providers: readonly Provider[] = ["github", "gitlab"];

const keyNames: readonly KeyName[] = ["first", "second"];

const gitlabKeyPrefix = "whsec_";

/** Build a key in the form of GitLab from 32 bytes that repeat a readable text. */
function gitlabKey(text: string) {
  return gitlabKeyPrefix + Buffer.alloc(32, text).toString("base64");
}

/** Supply the text of every sample key. No real host knows one of them. */
export const webhookKeys: Readonly<Record<Provider, Readonly<Record<KeyName, string>>>> = {
  github: {
    first: "sample-github-key-first",
    second: "sample-github-key-second",
  },
  gitlab: {
    first: gitlabKey("sample-first-"),
    second: gitlabKey("sample-second-"),
  },
};

/**
 * Name a sample key without its text.
 * @param provider Host of the key.
 * @param name Key of that host.
 * @returns The reference that the local provider of the fixture resolves to the key.
 */
export function webhookSecret(provider: Provider, name: KeyName): SecretReference {
  return {
    owner: "harness",
    id: `webhook-${provider}-${name}`,
  };
}

/** Pair a sample key with the epoch millisecond at which it ends, or with no end. */
function keyUntil(
  provider: Provider,
  name: KeyName,
  until: Subscription["secrets"][number]["until"],
): Subscription["secrets"][number] {
  return {
    secret: webhookSecret(provider, name),
    until,
  };
}

/** Name what differs between the sample subscriptions, so that a mix-up is visible. */
const identities: Readonly<
  Record<
    Provider,
    Pick<
      Subscription,
      /** Supply an ID of 40 letters and digits. */
      | "id"
      /** Supply the project that receives the events. */
      | "projectId"
      /** Supply the address of the installation. */
      | "apiRoot"
      /** Supply the repository that every sample body names. */
      | "repositoryId"
    >
  >
> = {
  github: {
    id: "Sample0GithubWebhook".repeat(2),
    projectId: "PROJECT-a",
    apiRoot: "https://api.github.com",
    repositoryId: "101",
  },
  gitlab: {
    id: "Sample0GitlabWebhook".repeat(2),
    projectId: "PROJECT-b",
    apiRoot: "https://gitlab.example.test/api/v4",
    repositoryId: "201",
  },
};

/**
 * Build a valid subscription that allows every kind and uses the first sample key without an end.
 * @param provider Host of the subscription.
 * @param changes Fields to replace.
 * @returns The subscription. Nothing checks the replaced fields against the schema.
 */
export function subscriptionFor(
  provider: Provider,
  changes: Partial<Subscription> = {},
): Subscription {
  return {
    ...identities[provider],
    provider,
    kinds: ["issue", "change", "push", "ci"],
    secrets: [keyUntil(provider, "first", null)],
    revoked: false,
    limits: {
      bodyBytes: 1_048_576,
      backlog: 100,
      retentionMs: 86_400_000,
      freshnessMs: 300_000,
    },
    ...changes,
  };
}

/** Supply a JSON object as the body of a delivery. */
export type SampleBody = Readonly<Record<string, unknown>>;

/** Replace the values of a header, or remove the header with null. Names are lowercase. */
export type HeaderChanges = Readonly<
  Record<
    string,
    /** The header has exactly these values. Two values stand for a repeated header. */
    | readonly string[]
    /** The delivery has no such header. */
    | null
  >
>;

/** Describe a delivery of GitHub. */
export type GithubTerms = {
  /** Supply the name of the event, such as `issues`. GitHub does not sign it. */
  readonly event: string;

  /** Supply the content that the signature covers. */
  readonly body:
    /** Send this object as JSON. */
    | SampleBody
    /** Send exactly these bytes, which need not be JSON. */
    | Uint8Array;

  /** Supply the text of the key that signs, as `webhookKeys` spells it. */
  readonly key: string;

  /** Supply the ID of the delivery. Every delivery has the same one by default. */
  readonly deliveryId?: string;

  /** Change headers after the signature was made, as a forger could. */
  readonly headers?: HeaderChanges;
};

/** Describe a delivery of GitLab, which also signs the ID and the time. */
export type GitlabTerms = GithubTerms & {
  /** Supply the signed time in epoch milliseconds. The header rounds it down to a second. */
  readonly signedAt: number;
};

/** Encode an object as JSON and keep raw bytes as they are. */
function rawBytes(body: GithubTerms["body"]): Uint8Array {
  return body instanceof Uint8Array ? body : new TextEncoder().encode(JSON.stringify(body));
}

/** Apply the changes to a copy of the headers. The signature stays as it was made. */
function changedHeaders(headers: RawDelivery["headers"], changes: HeaderChanges) {
  const changed = new Map(headers);

  for (const [name, values] of Object.entries(changes)) {
    if (values === null) {
      changed.delete(name);
    } else {
      changed.set(name, values);
    }
  }

  return changed;
}

/** Sign the body as GitHub does, with the key as UTF-8 bytes. */
function githubSignature(key: string, body: Uint8Array) {
  const digest = createHmac("sha256", Buffer.from(key, "utf8")).update(body).digest("hex");

  return `sha256=${digest}`;
}

/**
 * Build a signed delivery of GitHub to the sample subscription.
 * @param terms Content, key and later changes of the headers.
 * @returns The delivery. Spread it to address another subscription or to alter the signed body.
 */
export function githubDelivery({
  event,
  body,
  key,
  deliveryId = "00000000-0000-4000-8000-000000000101",
  headers = {},
}: GithubTerms): RawDelivery {
  const bytes = rawBytes(body);

  const signed = new Map([
    ["content-type", ["application/json"]],
    ["user-agent", ["GitHub-Hookshot/0000000"]],
    ["x-github-delivery", [deliveryId]],
    ["x-github-event", [event]],
    ["x-github-hook-id", ["1001"]],
    ["x-hub-signature-256", [githubSignature(key, bytes)]],
  ]);

  return {
    subscriptionId: identities.github.id,
    headers: changedHeaders(signed, headers),
    body: bytes,
  };
}

/** Decode the bytes of a GitLab key. A key in another form throws, so that the test fails loudly. */
function gitlabKeyBytes(key: string) {
  if (!key.startsWith(gitlabKeyPrefix)) {
    throw Error("The key does not have the form of GitLab");
  }

  return Buffer.from(key.slice(gitlabKeyPrefix.length), "base64");
}

/** Sign the ID, the time in seconds and the body as GitLab does. */
function gitlabSignature(key: string, deliveryId: string, timestamp: string, body: Uint8Array) {
  const digest = createHmac("sha256", gitlabKeyBytes(key))
    .update(`${deliveryId}.${timestamp}.`)
    .update(body)
    .digest("base64");

  return `v1,${digest}`;
}

/**
 * Build a signed delivery of GitLab to the sample subscription.
 * @param terms Content, key, signed time and later changes of the headers.
 * @returns The delivery. Spread it to address another subscription or to alter the signed body.
 */
export function gitlabDelivery({
  event,
  body,
  key,
  signedAt,
  deliveryId = "00000000-0000-4000-8000-000000000201",
  headers = {},
}: GitlabTerms): RawDelivery {
  const bytes = rawBytes(body);

  const timestamp = String(Math.floor(signedAt / 1000));

  const signed = new Map([
    ["content-type", ["application/json"]],
    ["user-agent", ["GitLab/19.0.0"]],
    ["webhook-id", [deliveryId]],
    ["webhook-signature", [gitlabSignature(key, deliveryId, timestamp, bytes)]],
    ["webhook-timestamp", [timestamp]],
    ["x-gitlab-event", [event]],
  ]);

  return {
    subscriptionId: identities.gitlab.id,
    headers: changedHeaders(signed, headers),
    body: bytes,
  };
}

/** Supply the values that the sample bodies contain. */
export const webhookSample = {
  /** Mark every text that must not leave the receiver. */
  marker: "private-sample",

  /** Number the issue and the change within their repository. */
  number: 7,

  /** Identify the run of the CI. It is larger than 32 bits, as at GitHub today. */
  runId: 51_600_000_001,

  /** Name the commit before the push. */
  previous: "a".repeat(40),

  /** Name the commit of the change, of the push and of the run. */
  revision: "b".repeat(40),
} as const;

// Hosts also send an ID across all repositories. It must never stand in for the number.
const globalId = 9007;

const privateTitle = `${webhookSample.marker} title`;

const privatePerson = `${webhookSample.marker}-person`;

const privateBranch = `${webhookSample.marker}-branch`;

const privateAddress = `https://${webhookSample.marker}.example.test/page`;

/** Name the event of GitHub that each sample body belongs to. */
export const githubEvents: Readonly<Record<EventKind, string>> = {
  issue: "issues",
  change: "pull_request",
  push: "push",
  ci: "workflow_run",
};

/** Name the hook of GitLab that each sample body belongs to. */
export const gitlabEvents: Readonly<Record<EventKind, string>> = {
  issue: "Issue Hook",
  change: "Merge Request Hook",
  push: "Push Hook",
  ci: "Pipeline Hook",
};

/** Show a person as GitHub does. */
const githubPerson = {
  login: privatePerson,
  html_url: privateAddress,
};

/** Supply the fields that every body of GitHub has. */
const githubCommon = {
  repository: {
    id: Number(identities.github.repositoryId),
    default_branch: privateBranch,
    html_url: privateAddress,
  },
  sender: githubPerson,
};

const githubBodies: Readonly<Record<EventKind, SampleBody>> = {
  issue: {
    ...githubCommon,
    action: "opened",
    issue: {
      id: globalId,
      number: webhookSample.number,
      title: privateTitle,
      html_url: privateAddress,
      user: githubPerson,
    },
  },
  change: {
    ...githubCommon,
    action: "opened",
    number: webhookSample.number,
    pull_request: {
      id: globalId,
      number: webhookSample.number,
      title: privateTitle,
      html_url: privateAddress,
      user: githubPerson,
      head: {
        ref: privateBranch,
        sha: webhookSample.revision,
      },
    },
  },
  push: {
    ...githubCommon,
    ref: `refs/heads/${privateBranch}`,
    before: webhookSample.previous,
    after: webhookSample.revision,
    compare: privateAddress,
    head_commit: {
      id: webhookSample.revision,
      message: privateTitle,
      author: {
        name: privatePerson,
      },
    },
  },
  ci: {
    ...githubCommon,
    action: "completed",
    workflow_run: {
      id: webhookSample.runId,
      display_title: privateTitle,
      head_branch: privateBranch,
      head_sha: webhookSample.revision,
      html_url: privateAddress,
      actor: githubPerson,
    },
  },
};

/**
 * Supply the smallest realistic body of GitHub for one kind.
 * @param kind Kind of the event. `githubEvents` names the event that belongs to the body.
 * @returns The body, which names the repository of the sample subscription.
 */
export function githubBody(kind: EventKind): SampleBody {
  return githubBodies[kind];
}

/** Supply the fields that every body of GitLab has, apart from the person. */
const gitlabCommon = {
  project: {
    id: Number(identities.gitlab.repositoryId),
    default_branch: privateBranch,
    web_url: privateAddress,
  },
};

/** Show a person as GitLab does. */
const gitlabPerson = {
  name: privatePerson,
  username: privatePerson,
};

const gitlabBodies: Readonly<Record<EventKind, SampleBody>> = {
  issue: {
    ...gitlabCommon,
    object_kind: "issue",
    user: gitlabPerson,
    object_attributes: {
      id: globalId,
      iid: webhookSample.number,
      action: "open",
      title: privateTitle,
      url: privateAddress,
    },
  },
  change: {
    ...gitlabCommon,
    object_kind: "merge_request",
    user: gitlabPerson,
    object_attributes: {
      id: globalId,
      iid: webhookSample.number,
      action: "open",
      title: privateTitle,
      url: privateAddress,
      source_branch: privateBranch,
      last_commit: {
        id: webhookSample.revision,
        message: privateTitle,
      },
    },
  },
  push: {
    ...gitlabCommon,
    object_kind: "push",
    project_id: Number(identities.gitlab.repositoryId),
    ref: `refs/heads/${privateBranch}`,
    before: webhookSample.previous,
    after: webhookSample.revision,
    checkout_sha: webhookSample.revision,
    user_username: privatePerson,
    commits: [
      {
        id: webhookSample.revision,
        title: privateTitle,
        url: privateAddress,
      },
    ],
  },
  ci: {
    ...gitlabCommon,
    object_kind: "pipeline",
    user: gitlabPerson,
    object_attributes: {
      id: webhookSample.runId,
      iid: webhookSample.number,
      ref: privateBranch,
      sha: webhookSample.revision,
      status: "success",
      url: privateAddress,
    },
    commit: {
      id: webhookSample.revision,
      title: privateTitle,
    },
  },
};

/**
 * Supply the smallest realistic body of GitLab for one kind.
 * @param kind Kind of the event. `gitlabEvents` names the hook that belongs to the body.
 * @returns The body, which names the repository of the sample subscription.
 */
export function gitlabBody(kind: EventKind): SampleBody {
  return gitlabBodies[kind];
}

/** Hold one row of the recorded inbox. */
export type RecordedEntry = InboxEntry & {
  /** Say whether the row can be handled later. */
  readonly state:
    /** The event was admitted and stored. */
    | "accepted"
    /** The event reuses the ID of an accepted one with another content. */
    | "quarantined";
};

/** Hold one refusal that the receiver reported. */
export type RecordedRefusal = {
  /** Receive the subscription that the receiver named. */
  readonly subscriptionId:
    /** The delivery named this known subscription. */
    | string
    /** The subscription is unknown. */
    | null;

  /** Receive why the delivery was refused. */
  readonly reason: DeliveryRefusal;
};

/** Say what the inbox does with the next write. */
export type InboxMode =
  /** Carry out every write. */
  | "answer"
  /** Reject the next write once, of an event or of a refusal, and store nothing. */
  | "fail";

/** List the accepted rows of one subscription. Another one shares neither IDs nor a backlog. */
function acceptedRows(rows: readonly RecordedEntry[], subscriptionId: string) {
  /** Match an accepted row of the subscription. */
  function isAccepted({ state, subscription }: RecordedEntry) {
    return state === "accepted" && subscription.id === subscriptionId;
  }

  return rows.filter(isAccepted);
}

/** Detect a row with the same content, whatever the ID of its delivery is. */
function holdsContent(rows: readonly RecordedEntry[], { digest }: InboxEntry) {
  /** Compare the digest of the raw bodies. */
  function hasDigest(row: RecordedEntry) {
    return row.digest === digest;
  }

  return rows.some(hasDigest);
}

/** Detect a row with the same ID of the delivery, whatever its content is. */
function holdsDelivery(rows: readonly RecordedEntry[], { event }: InboxEntry) {
  /** Compare the ID that the host gave the delivery. */
  function hasDeliveryId(row: RecordedEntry) {
    return row.event.deliveryId === event.deliveryId;
  }

  return rows.some(hasDeliveryId);
}

/** Judge an event against the stored rows without changing them. */
function verdictOn(rows: readonly RecordedEntry[], entry: InboxEntry): InboxVerdict {
  const { id, limits } = entry.subscription;

  const accepted = acceptedRows(rows, id);

  // The content comes first, because GitHub does not sign the ID and a forger can replace it.
  if (holdsContent(accepted, entry)) {
    return "duplicate";
  }

  if (holdsDelivery(accepted, entry)) {
    return "conflict";
  }

  return accepted.length >= limits.backlog ? "backlog" : "accepted";
}

/** Detect the same conflicting delivery, which the database also keeps only once. */
function isQuarantined(rows: readonly RecordedEntry[], entry: InboxEntry) {
  /** Compare all that identifies a row. */
  function isSameRow({ state, subscription, event, digest }: RecordedEntry) {
    return (
      state === "quarantined" &&
      subscription.id === entry.subscription.id &&
      event.deliveryId === entry.event.deliveryId &&
      digest === entry.digest
    );
  }

  return rows.some(isSameRow);
}

/**
 * Keep an inbox in memory with the rules of the database for a duplicate, a conflict and a full
 * backlog. It knows no expiry and no handled entry.
 * @returns The inbox together with functions that read its rows and let a write fail.
 */
export function recordingInbox() {
  const rows: RecordedEntry[] = [];

  const refused: RecordedRefusal[] = [];

  let mode: InboxMode = "answer";

  /** Carry out one write, or reject it once before it stores anything. */
  const commit = Effect.fn(function* <A>(write: () => A) {
    if (mode === "fail") {
      mode = "answer";

      return yield* new InboxFailure();
    }

    return write();
  });

  /** Add a row in one state. */
  function addRow(entry: InboxEntry, state: RecordedEntry["state"]) {
    rows.push({
      ...entry,
      state,
    });
  }

  /** Keep a conflicting event beside the accepted one. */
  function quarantine(entry: InboxEntry) {
    if (!isQuarantined(rows, entry)) {
      addRow(entry, "quarantined");
    }
  }

  /** Judge an event and store the row that its verdict asks for. */
  function store(entry: InboxEntry) {
    const verdict = verdictOn(rows, entry);

    if (verdict === "accepted") {
      addRow(entry, "accepted");
    }

    if (verdict === "conflict") {
      quarantine(entry);
    }

    return verdict;
  }

  /** Store an event as one write. */
  function accept(entry: InboxEntry): Effect.Effect<InboxVerdict, InboxFailure> {
    /** Store the event when the write runs, not when it is described. */
    function storeEntry() {
      return store(entry);
    }

    return commit(storeEntry);
  }

  /** Record a refusal as one write. */
  function refuse(
    subscriptionId: RecordedRefusal["subscriptionId"],
    reason: DeliveryRefusal,
  ): Effect.Effect<void, InboxFailure> {
    /** Record the refusal when the write runs. */
    function keepRefusal() {
      refused.push({
        subscriptionId,
        reason,
      });
    }

    return commit(keepRefusal);
  }

  /** List every row in the order of its arrival, also a quarantined one. */
  function entries(): readonly RecordedEntry[] {
    return [...rows];
  }

  /** List every reported refusal in the order of its arrival. */
  function refusals(): readonly RecordedRefusal[] {
    return [...refused];
  }

  /** Choose what happens to the next write. */
  function control(next: InboxMode) {
    mode = next;
  }

  return {
    accept,
    refuse,
    entries,
    refusals,
    control,
  };
}

/** Receive an inbox whose rows a test can read. */
export type RecordingInbox = ReturnType<typeof recordingInbox>;

/** Point an alias at a variable of the synthetic environment. */
type EnvironmentEntry = {
  /** Select the environment and not the keychain of the machine. */
  readonly source: "environment";

  /** Name the variable. */
  readonly name: string;
};

/** Read the variable that has the same name as its alias. */
function environmentEntry(name: string): EnvironmentEntry {
  return {
    source: "environment",
    name,
  };
}

/** Collect every sample key under its alias, also the second one before any rotation. */
function sampleKeys() {
  const bindings = new Map<string, EnvironmentEntry>();

  const environment: Record<string, string> = {};

  for (const provider of providers) {
    for (const name of keyNames) {
      const { id } = webhookSecret(provider, name);

      bindings.set(id, environmentEntry(id));

      environment[id] = webhookKeys[provider][name];
    }
  }

  return {
    bindings,
    environment,
  };
}

/** Answer that the keychain holds nothing, so that no test reads the one of the machine. */
function emptyKeychain() {
  return Promise.resolve(undefined);
}

/** Deliver the sample keys through the production provider, with only the storage replaced. */
function sampleSecrets({ authorize, consume }: WebhookSecretBoundary) {
  return localSecrets({
    ...sampleKeys(),
    keychain: emptyKeychain,
    authorize,
    consume,
  });
}

/** Hold the subscriptions of one test and change them between two deliveries. */
function subscriptionStore(subscriptions: readonly Subscription[]) {
  const stored = new Map<string, Subscription>();

  for (const subscription of subscriptions) {
    stored.set(subscription.id, subscription);
  }

  /** Read a subscription that has to exist. A test that names an unknown one is wrong. */
  function present(id: string) {
    const found = stored.get(id);

    if (!found) {
      throw Error("The fixture has no such subscription");
    }

    return found;
  }

  /** Replace fields of a stored subscription. */
  function change(id: string, changes: Partial<Subscription>) {
    stored.set(id, {
      ...present(id),
      ...changes,
    });
  }

  /** Answer the receiver, also for an ID that nobody adopted. */
  function subscription(id: string) {
    /** Read the state when the receiver asks, not when the question is described. */
    function readPresent() {
      return stored.get(id);
    }

    return Effect.sync(readPresent);
  }

  /** End a subscription. Its keys stay as they are. */
  function revoke(id: string) {
    change(id, {
      revoked: true,
    });
  }

  /** Put the second sample key first and let the first one end at an epoch millisecond. */
  function rotate(id: string, until: number) {
    const { provider } = present(id);

    change(id, {
      secrets: [keyUntil(provider, "second", null), keyUntil(provider, "first", until)],
    });
  }

  return {
    subscription,
    revoke,
    rotate,
  };
}

/** Stand for a format that the test did not supply. */
function missingFormat(provider: Provider): WebhookFormat {
  /** Throw, because a silent refusal would let a test of a forged delivery pass. */
  function rejectUse(): never {
    throw Error(`The test supplies no format of ${provider}`);
  }

  return {
    provider,
    verify: rejectUse,
    decode: rejectUse,
  };
}

/** Stand for the formats of both hosts until a test supplies those of the product. */
function missingFormats() {
  return providers.map(missingFormat);
}

/** Choose what the services of one test start with. */
export type WebhookChanges = {
  /** Supply the stored subscriptions. The default is the sample one of each host. */
  readonly subscriptions?: readonly Subscription[];

  /** Supply the formats of the product. The default ones throw at their first use. */
  readonly formats?: WebhookServices["formats"];

  /** List the reserved aliases. There is none by default. */
  readonly reserved?: WebhookServices["reserved"];
};

/**
 * Build complete services around a recording inbox and both sample keys of each host.
 * @param changes State and formats that differ from the default.
 * @returns The services, their inbox, their log and the changes of a stored subscription. Spread
 * the services to replace one of them.
 */
export function webhookServices(changes: WebhookChanges = {}) {
  const {
    subscriptions = [subscriptionFor("github"), subscriptionFor("gitlab")],
    formats = missingFormats(),
    reserved = new Set<string>(),
  } = changes;

  const { subscription, revoke, rotate } = subscriptionStore(subscriptions);

  const inbox = recordingInbox();

  const logged: DeliveryLine[] = [];

  /** Keep a line of the log. */
  function log(line: DeliveryLine) {
    logged.push(line);
  }

  /** List every line in the order of its arrival. */
  function lines(): readonly DeliveryLine[] {
    return [...logged];
  }

  const services: WebhookServices = {
    subscription,
    reserved,
    secrets: sampleSecrets,
    formats,
    inbox,
    log,
  };

  return {
    services,
    inbox,
    lines,
    revoke,
    rotate,
  };
}
