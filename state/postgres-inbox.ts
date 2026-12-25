import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import type { Blocked } from "../core/guided.ts";
import type { RepositoryBinding, RepositoryMapping } from "../core/repository.ts";
import { sha256 } from "../digest.ts";
import { AccessDenied } from "../policies/access.ts";
import { authorizeScope } from "../policies/repository-access.ts";
import type {
  DeliveryRefusal,
  EventKind,
  InboxEntry,
  InboxVerdict,
  ReceivedEvent,
  Subscription,
} from "../policies/subscription.ts";
import type { StoreStep } from "./host-receipts.ts";
import { recoveryClient, requireDatabase } from "./restore-hold.ts";

/** Supply who asks for the inbox of a subscription and what proves the permission. */
export type InboxAccess = {
  /** Identify the actor who asks. */
  readonly actorId: string;

  /** Supply the configured repository. Its binding must name the repository of the subscription. */
  readonly mapping: {
    /** Name the repository as access policy knows it. */
    readonly alias: RepositoryMapping["alias"];

    /** Identify the repository across all hosts. */
    readonly binding: Pick<
      RepositoryBinding,
      /** The address of the API names the installation. */
      | "apiRoot"
      /** The immutable ID names the repository within the installation. */
      | "repositoryId"
    >;
  };

  /** Resolve the current access facts. Every check runs this again. */
  readonly facts: Effect.Effect<unknown, AccessDenied>;
};

/** Receive one entry that nobody handled yet. */
export type InboxRow = {
  /** Receive the ID that settles the entry. */
  readonly id: string;

  /** Receive what the delivery reported. */
  readonly kind: EventKind;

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

  /** Receive what happened to the object. */
  readonly action:
    /** The host reported this action. */
    | string
    /** The event names no action, or a rescan found the object. */
    | null;

  /** Say whether the entry can be used. */
  readonly state:
    /** The entry waits to be handled. */
    | "accepted"
    /** The entry reused the delivery ID of another content, so it needs a decision. */
    | "quarantined";

  /** Receive the time of arrival in epoch milliseconds. */
  readonly receivedAt: number;
};

/** Receive one period in which events can be missing. It does not say which ones. */
export type InboxGap = {
  /** Receive the ID that closes the gap. */
  readonly id: string;

  /** Say what caused the gap. */
  readonly reason:
    /** Nothing received the deliveries. */
    | "offline"
    /** Too many entries waited, so deliveries were refused. */
    | "backlog"
    /** Entries ended before somebody handled them. */
    | "expired";

  /** Receive the start of the period in epoch milliseconds. */
  readonly since: number;

  /** Receive the latest known loss in epoch milliseconds. */
  readonly until:
    /** The loss is known up to this time. */
    | number
    /** No end is known. */
    | null;
};

/** Receive what waits in the inbox of one subscription. */
export type InboxView = {
  /** Receive the entries that nobody handled, the oldest first. */
  readonly entries: readonly InboxRow[];

  /** Receive the open gaps, the oldest first. */
  readonly gaps: readonly InboxGap[];
};

/** Supply one object that a rescan of the host found. */
export type RescanReference = {
  /** Say what the object belongs to. */
  readonly kind: EventKind;

  /** Name the object, such as `issue/7`. */
  readonly object: string;

  /** Supply the commit of the object. */
  readonly revision:
    /** The object is at this commit. */
    | string
    /** The object has no commit. */
    | null;
};

/** Supply the result of reading the present state of the host. */
export type Rescan = {
  /** Say whether the host was read completely. Otherwise the gap stays open. */
  readonly complete: boolean;

  /** List the objects that were found. */
  readonly references: readonly RescanReference[];
};

/** Run one step for an authorized reader in a transaction of its own. */
export type AuthorizedStep<A> = Effect.Effect<
  A,
  /** The reader has no permission. The refusal does not tell whether anything exists. */
  | AccessDenied
  /** The database fails, so nothing is known to be committed. */
  | SqlError
  /** The step runs inside a transaction or on a restored copy. */
  | Blocked,
  SqlClient.SqlClient
>;

/** Supply the columns of a new row that do not come from the subscription. */
type NewRow = Pick<
  ReceivedEvent,
  /** The ID is the one of the host or names a rescan. */
  | "deliveryId"
  /** The kind is one that the subscription allows. */
  | "kind"
  /** The object can be missing. */
  | "object"
  /** The commit can be missing. */
  | "revision"
  /** The action can be missing. */
  | "action"
> & {
  /** Supply the digest that recognizes a repeat. */
  readonly digest: string;

  /** Supply the first state of the row. */
  readonly state: InboxRow["state"];
};

/** Compare an entry with what the inbox of its subscription holds. */
type Standing = {
  /** The inbox accepted this content before, even if its row ended since. */
  readonly known: boolean;

  /** The inbox holds this content under this ID in quarantine. */
  readonly quarantined: boolean;

  /** The inbox accepted some content under this delivery ID before, even if its row ended since. */
  readonly used: boolean;

  /** As many accepted rows wait as the subscription permits. */
  readonly full: boolean;
};

/** Commit a step on its own. A caller's transaction and a restored copy both block it. */
const commitStep = Effect.fn(function* <A, E>(step: Effect.Effect<A, E, SqlClient.SqlClient>) {
  const sql = yield* recoveryClient;

  return yield* sql.withTransaction(Effect.andThen(requireDatabase("live"), step));
});

/** Serialize the writers of one subscription until the end of the transaction. */
const lockSubscription = Effect.fn(function* ({ id }: Subscription) {
  const sql = yield* SqlClient.SqlClient;

  const key = `webhook-inbox/${id}`;

  yield* sql`select pg_advisory_xact_lock(hashtextextended(${key},0))`;
});

/** Add one row that ends after the retention of its subscription. */
const insertRow = Effect.fn(function* (subscription: Subscription, row: NewRow) {
  const sql = yield* SqlClient.SqlClient;

  const { id, projectId, limits } = subscription;

  const { deliveryId, digest, kind, object, revision, action, state } = row;

  yield* sql`insert into tessera_webhook_inbox(
      subscription_id,project_id,delivery_id,content_digest,
      kind,object,revision,action,state,expires_at)
    values(${id},${projectId},${deliveryId},${digest},
      ${kind},${object},${revision},${action},${state},
      clock_timestamp()+make_interval(secs => ${limits.retentionMs / 1000}::float8))`;
});

/** Open the gap of one reason up to now, or extend the one that is still open. */
const noteLoss = Effect.fn(function* (
  { id, projectId }: Subscription,
  reason: InboxGap["reason"],
  since:
    /** The loss started at this time, as the database printed it. */
    | string
    /** The loss starts now. */
    | null,
) {
  const sql = yield* SqlClient.SqlClient;

  // The end also moves for a repeated loss, so that a rescan cannot close what it did not cover.
  yield* sql`insert into tessera_webhook_gaps(subscription_id,project_id,reason,since,until)
    select ${id}::text,${projectId}::text,${reason}::text,
      coalesce(${since}::timestamptz,moment),moment
    from clock_timestamp() as moment
    on conflict(subscription_id,reason) where closed_at is null do update
    set since=least(tessera_webhook_gaps.since,excluded.since),
      until=greatest(tessera_webhook_gaps.until,excluded.until)`;
});

/** End the accepted rows whose retention is over and name the loss once. */
const endExpiredRows = Effect.fn(function* (subscription: Subscription) {
  const sql = yield* SqlClient.SqlClient;

  const [ended] = yield* sql<{
    /** Receive the arrival of the oldest ended row. */
    readonly since:
      /** At least one row ended. */
      | string
      /** No row ended. */
      | null;
  }>`with ended as (
      update tessera_webhook_inbox set state='expired'
      where subscription_id=${subscription.id} and state='accepted'
        and expires_at<=clock_timestamp()
      returning received_at)
    select min(received_at)::text as since from ended`;

  const since = ended?.since ?? null;

  if (since !== null) {
    yield* noteLoss(subscription, "expired", since);
  }
});

/** Read everything that decides about an entry. The caller holds the lock of the subscription. */
const readStanding = Effect.fn(function* ({ subscription, event, digest }: InboxEntry) {
  const sql = yield* SqlClient.SqlClient;

  const { id, limits } = subscription;

  const [standing] = yield* sql<Standing>`select
    exists(select 1 from tessera_webhook_inbox
      where subscription_id=${id} and content_digest=${digest}
        and state<>'quarantined') as known,
    exists(select 1 from tessera_webhook_inbox
      where subscription_id=${id} and content_digest=${digest}
        and delivery_id=${event.deliveryId} and state='quarantined') as quarantined,
    exists(select 1 from tessera_webhook_inbox
      where subscription_id=${id} and delivery_id=${event.deliveryId}
        and state<>'quarantined') as used,
    (select count(*) from tessera_webhook_inbox
      where subscription_id=${id} and state='accepted')>=${limits.backlog}::bigint as "full"`;

  if (standing === undefined) {
    return yield* Effect.die(Error("The inbox did not answer."));
  }

  return standing;
});

/** Judge an entry. A repeat and a conflict need no room, so both come before the backlog. */
function judgeEntry({ known, used, full }: Standing): InboxVerdict {
  if (known) {
    return "duplicate";
  }

  if (used) {
    return "conflict";
  }

  return full ? "backlog" : "accepted";
}

/** Build the row of a delivered event. */
function deliveredRow({ event, digest }: InboxEntry, state: NewRow["state"]): NewRow {
  const { deliveryId, kind, object, revision, action } = event;

  return {
    deliveryId,
    digest,
    kind,
    object,
    revision,
    action,
    state,
  };
}

/** Write what a verdict leaves behind. A duplicate and a repeated conflict leave nothing. */
const recordVerdict = Effect.fn(function* (
  entry: InboxEntry,
  { quarantined }: Standing,
  verdict: InboxVerdict,
) {
  const { subscription } = entry;

  const isNewConflict = verdict === "conflict" && !quarantined;

  if (verdict === "accepted") {
    yield* insertRow(subscription, deliveredRow(entry, "accepted"));
  }

  if (isNewConflict) {
    yield* insertRow(subscription, deliveredRow(entry, "quarantined"));
  }

  if (verdict === "backlog") {
    yield* noteLoss(subscription, "backlog", null);
  }
});

/** Decide about one entry while no other delivery of its subscription can. */
const storeEntry = Effect.fn(function* (entry: InboxEntry) {
  yield* lockSubscription(entry.subscription);

  // Expired rows leave first, so that a full backlog recovers by time.
  yield* endExpiredRows(entry.subscription);

  const standing = yield* readStanding(entry);

  const verdict = judgeEntry(standing);

  yield* recordVerdict(entry, standing, verdict);

  return verdict;
});

/**
 * Store one admitted event. The verdict arrives only after the commit, so the host can be answered
 * with it. After a failure the same delivery can be stored again.
 */
export function acceptEntry(entry: InboxEntry): StoreStep<InboxVerdict> {
  return commitStep(storeEntry(entry));
}

// A subscription ID has at least 32 characters, so none can have this name.
const unknownSubscription = "unknown";

/** Raise the count of one reason within the present hour. */
const incrementRefusals = Effect.fn(function* (subscriptionId: string, reason: DeliveryRefusal) {
  const sql = yield* SqlClient.SqlClient;

  // The fixed zone gives every session the same hour, also where a zone is off by half an hour.
  yield* sql`insert into tessera_webhook_refusals(subscription_id,reason,hour,count)
    values(${subscriptionId},${reason},date_trunc('hour',clock_timestamp(),'UTC'),1)
    on conflict(subscription_id,reason,hour) do update
    set count=tessera_webhook_refusals.count+1`;
});

/**
 * Count one refused delivery. Refusals of one subscription, reason and hour share a row, so a
 * stranger cannot fill the database.
 * @param subscriptionId ID of a known subscription, or null. Never pass the text of a caller.
 * @param reason Why the delivery was refused.
 */
export function countRefusal(
  subscriptionId:
    /** The delivery belongs to this known subscription. */
    | string
    /** No subscription has the ID of the delivery. */
    | null,
  reason: DeliveryRefusal,
): StoreStep<void> {
  return commitStep(incrementRefusals(subscriptionId ?? unknownSubscription, reason));
}

/** Set the last served time to now. */
const moveMark = Effect.fn(function* ({ id }: Subscription) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`insert into tessera_webhook_receivers(subscription_id,served_at)
    values(${id},clock_timestamp())
    on conflict(subscription_id) do update set served_at=excluded.served_at`;
});

/** Name the loss since the last served time if the pause is longer than tolerated. */
const notePause = Effect.fn(function* (subscription: Subscription, toleratedMs: number) {
  const sql = yield* SqlClient.SqlClient;

  // Without a mark nothing was served before, so nothing can be missing since then.
  const [pause] = yield* sql<{
    /** Receive the last served time. */
    readonly since: string;
  }>`select served_at::text as since from tessera_webhook_receivers
    where subscription_id=${subscription.id}
      and clock_timestamp()-served_at>make_interval(secs => ${toleratedMs / 1000}::float8)`;

  if (pause !== undefined) {
    yield* noteLoss(subscription, "offline", pause.since);
  }
});

/** Compare the mark with now and move it, while no other receiver can. */
const resumeReceiver = Effect.fn(function* (subscription: Subscription, toleratedMs: number) {
  yield* lockSubscription(subscription);

  yield* notePause(subscription, toleratedMs);

  yield* moveMark(subscription);
});

/**
 * Start to serve a subscription. A longer pause since the last mark opens an offline gap or extends
 * the open one. Call this before the first `markServed` of a process, which would hide the pause.
 * @param subscription Subscription that the receiver serves from now on.
 * @param toleratedMs Longest pause in milliseconds that leaves no gap.
 */
export function openReceiver(subscription: Subscription, toleratedMs: number): StoreStep<void> {
  return commitStep(resumeReceiver(subscription, toleratedMs));
}

/** Record that a subscription is served now. Call this at a fixed interval and at a clean stop. */
export function markServed(subscription: Subscription): StoreStep<void> {
  return commitStep(moveMark(subscription));
}

/** Detect a mapping that names the repository of the subscription at the same installation. */
function namesRepository({ binding }: InboxAccess["mapping"], subscription: Subscription) {
  return (
    binding.apiRoot === subscription.apiRoot && binding.repositoryId === subscription.repositoryId
  );
}

/** Check the present permission to read the repository of a subscription. */
function authorizeReader(
  subscription: Subscription,
  { actorId, mapping, facts }: InboxAccess,
): Effect.Effect<void, AccessDenied> {
  // A grant for another repository must not open this inbox.
  if (!namesRepository(mapping, subscription)) {
    return Effect.fail(
      new AccessDenied({
        reason: "identity",
      }),
    );
  }

  const scope = {
    actorId,
    projectId: subscription.projectId,
    alias: mapping.alias,
  };

  return authorizeScope(scope, facts);
}

/** Commit a step directly after a fresh check. A refusal does not ask the database at all. */
function commitAuthorized<A>(
  subscription: Subscription,
  access: InboxAccess,
  step: Effect.Effect<A, SqlError, SqlClient.SqlClient>,
): AuthorizedStep<A> {
  return Effect.andThen(authorizeReader(subscription, access), commitStep(step));
}

/** Read the entries that nobody handled, the oldest first. */
const selectRows = Effect.fn(function* ({ id, projectId }: Subscription) {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql<InboxRow>`select id::text as id,kind,object,revision,action,state,
      floor(extract(epoch from received_at)*1000)::float8 as "receivedAt"
    from tessera_webhook_inbox
    where subscription_id=${id} and project_id=${projectId}
      and state in ('accepted','quarantined')
    order by tessera_webhook_inbox.id`;
});

/** Read the open gaps, the oldest first. */
const selectGaps = Effect.fn(function* ({ id, projectId }: Subscription) {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql<InboxGap>`select id::text as id,reason,
      floor(extract(epoch from since)*1000)::float8 as since,
      floor(extract(epoch from until)*1000)::float8 as until
    from tessera_webhook_gaps
    where subscription_id=${id} and project_id=${projectId} and closed_at is null
    order by tessera_webhook_gaps.id`;
});

/** Read the gaps and then the entries of one subscription. */
const selectInbox = Effect.fn(function* (subscription: Subscription) {
  // A gap closes together with its rows. In this order a reader can see both, but never neither.
  const gaps = yield* selectGaps(subscription);

  const entries = yield* selectRows(subscription);

  const view: InboxView = {
    entries,
    gaps,
  };

  return view;
});

/**
 * Show an authorized reader what waits in the inbox of a subscription. A revoked subscription still
 * shows its rows, because a revocation only stops deliveries.
 */
export function readInbox(
  subscription: Subscription,
  access: InboxAccess,
): AuthorizedStep<InboxView> {
  return commitAuthorized(subscription, access, selectInbox(subscription));
}

/** Add the audit row of one change. It names the row by its own ID and holds no text of a host. */
const auditChange = Effect.fn(function* (
  { projectId }: Subscription,
  { actorId, mapping }: InboxAccess,
  event:
    /** The actor marked an entry as handled. */
    | "settle"
    /** The actor closed a gap. */
    | "close",
  id: string,
) {
  const sql = yield* SqlClient.SqlClient;

  // No command key exists. A row is settled or closed only once, so its ID makes the key unique.
  const requestId = `REQUEST-webhook-${event}-${id}`;

  const action = `webhook.${event}`;

  yield* sql`insert into tessera_audit(
      project_id,request_id,actor_id,action,target,policy,event,result,reason)
    values(${projectId},${requestId},${actorId},${action},${mapping.alias},
      'repository.read',${event},'allowed','allow')`;
});

/** Mark one open row of this subscription as handled and audit it. */
const handleRow = Effect.fn(function* (
  subscription: Subscription,
  entryId: string,
  access: InboxAccess,
) {
  const sql = yield* SqlClient.SqlClient;

  const { id, projectId } = subscription;

  // Compared as text, an ID of another form finds nothing instead of failing.
  const handled = yield* sql`update tessera_webhook_inbox set state='handled'
    where subscription_id=${id} and project_id=${projectId} and id::text=${entryId}
      and state in ('accepted','quarantined')
    returning id`;

  if (handled.length === 0) {
    return false;
  }

  yield* auditChange(subscription, access, "settle", entryId);

  return true;
});

/**
 * Mark one entry as handled, which makes room in the backlog. Its content stays known.
 * @param subscription Subscription that the entry belongs to.
 * @param entryId ID from `readInbox`.
 * @param access Access of the actor, checked again directly before the write.
 * @returns False if this subscription has no such open entry.
 */
export function settleEntry(
  subscription: Subscription,
  entryId: string,
  access: InboxAccess,
): AuthorizedStep<boolean> {
  return commitAuthorized(subscription, access, handleRow(subscription, entryId, access));
}

/** Remember an open gap as it was before the host was read. */
type OpenGap = {
  /** Identify the gap. */
  readonly id: string;

  /** Supply the latest known loss, as the database printed it. */
  readonly until:
    /** The loss was known up to this time. */
    | string
    /** No end was known. */
    | null;
};

/** Find one open gap of this subscription. */
const findOpenGap = Effect.fn(function* ({ id, projectId }: Subscription, gapId: string) {
  const sql = yield* SqlClient.SqlClient;

  const [gap] = yield* sql<OpenGap>`select id::text as id,until::text as until
    from tessera_webhook_gaps
    where subscription_id=${id} and project_id=${projectId} and id::text=${gapId}
      and closed_at is null`;

  return gap;
});

/** Pair a row with its delivery ID. */
function byDeliveryId(row: NewRow): [string, NewRow] {
  return [row.deliveryId, row];
}

/** Build one row for each found object, even if the host listed it twice. */
function rescanRows(gapId: string, references: Rescan["references"]) {
  /** Name the row after its gap, object and commit. No ID of a host contains a slash. */
  function foundRow({ kind, object, revision }: RescanReference): NewRow {
    const deliveryId = `rescan/${gapId}/${object}/${revision ?? "none"}`;

    return {
      deliveryId,

      // A rescan has no body. The digest of the ID is as unique as the ID.
      digest: sha256(deliveryId),
      kind,
      object,
      revision,
      action: null,
      state: "accepted",
    };
  }

  return new Map(references.map(foundRow).map(byDeliveryId)).values();
}

/** End a gap that did not grow since it was found. */
const endGap = Effect.fn(function* ({ id, until }: OpenGap, actorId: string) {
  const sql = yield* SqlClient.SqlClient;

  // A loss during the rescan moved the end, and the rescan can have missed it.
  const ended = yield* sql`update tessera_webhook_gaps
    set closed_by=${actorId},closed_at=clock_timestamp()
    where id=${id}::bigint and closed_at is null
      and until is not distinct from ${until}::timestamptz
    returning id`;

  return ended.length !== 0;
});

/** Write the end of a gap, the found objects and the audit row together. */
const replaceGap = Effect.fn(function* (
  subscription: Subscription,
  gap: OpenGap,
  access: InboxAccess,
  references: Rescan["references"],
) {
  yield* lockSubscription(subscription);

  const isEnded = yield* endGap(gap, access.actorId);

  if (!isEnded) {
    return false;
  }

  // The found objects may exceed the backlog, because a refused one would be lost again.
  for (const row of rescanRows(gap.id, references)) {
    yield* insertRow(subscription, row);
  }

  yield* auditChange(subscription, access, "close", gap.id);

  return true;
});

/**
 * Close one gap with a complete rescan of the host. The rescan runs outside of any transaction, and
 * its failure or interruption passes through unchanged. Until the last step nothing is written.
 * @param subscription Subscription that the gap belongs to.
 * @param gapId ID from `readInbox`.
 * @param access Access of the actor, checked before the rescan and again before the write.
 * @param rescan Reads the present state of the host. It runs only for an open gap.
 * @returns False if this subscription has no such open gap, if the rescan is incomplete or if the
 * gap grew during the rescan. An open gap then stays open.
 */
export function closeGap<E, R>(
  subscription: Subscription,
  gapId: string,
  access: InboxAccess,
  rescan: Effect.Effect<Rescan, E, R>,
): Effect.Effect<
  boolean,
  /** The access is refused, the database fails, or the step is blocked. */
  | Effect.Error<AuthorizedStep<boolean>>
  /** The rescan failed. */
  | E,
  /** The store needs the database. */
  | SqlClient.SqlClient
  /** The rescan needs its own services. */
  | R
> {
  /** Read the host between two checks of the access, so that a withdrawn grant counts. */
  function* rescanAndClose() {
    const gap = yield* commitAuthorized(subscription, access, findOpenGap(subscription, gapId));

    if (gap === undefined) {
      return false;
    }

    const { complete, references } = yield* rescan;

    if (!complete) {
      return false;
    }

    return yield* commitAuthorized(
      subscription,
      access,
      replaceGap(subscription, gap, access, references),
    );
  }

  return Effect.gen(rescanAndClose);
}
