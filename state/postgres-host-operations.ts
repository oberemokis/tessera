import { Effect, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import type { Blocked } from "../core/guided.ts";
import {
  decodeHostIntent,
  HostDenied,
  Ticket,
  type HostConflict,
  type HostDenialEvent,
  type HostDenialReason,
  type HostIntent,
  type HostReceipt,
} from "../core/host-operation.ts";
import type { AccessDenied } from "../policies/access.ts";
import { approvesIntent } from "../policies/approval.ts";
import { CiAction } from "../policies/ci-control.ts";
import {
  boundRepositories,
  hostInputDigest,
  mayDispatch,
  type ExpectedCaller,
  type HostAuthority,
  type HostChecks,
  type ReadDenied,
} from "../policies/host-write.ts";
import { verifyGrant } from "./postgres-approvals.ts";
import { lockRequest } from "./postgres-commands.ts";
import {
  recordMark,
  recordSettlement,
  recordStale,
  type AttemptStep,
} from "./postgres-host-attempts.ts";
import { recoveryClient, requireDatabase } from "./restore-hold.ts";

/** Run one step in a transaction of its own. It is blocked inside a caller's transaction. */
type StoreStep<A, E = never> = Effect.Effect<
  A,
  /** The step refuses for a reason of its own. */
  | E
  /** The database fails, so nothing is known to be committed. */
  | SqlError
  /** The step runs inside a transaction or on a restored copy. */
  | Blocked,
  SqlClient.SqlClient
>;

/** Identify a stored operation by the command that created it. */
type OperationKey = Pick<
  Ticket,
  /** Select the project of the command. */
  | "projectId"
  /** Select the actor of the command. */
  | "actorId"
  /** Select the request of the command. */
  | "requestId"
>;

/** Hold the fields of a key as text. A row supplies them before they are validated. */
type KeyFields = Readonly<Record<keyof OperationKey, string>>;

/** Receive one version of an operation before it is validated. */
type VersionRow = {
  /** Receive the grant that identifies the operation. */
  operation_id: string;

  /** Receive the number of accepted changes. */
  fence: number;

  /** Receive the name of the state. */
  state: string;

  /** Receive the receipt of an observed operation, and null in every other state. */
  receipt: unknown;
};

/** Receive a version together with the write that it belongs to. */
type OperationRow = VersionRow & {
  /** Receive the stored write before it is validated. */
  intent: unknown;

  /** Receive the digest of the inputs that the command stored. */
  input_digest: string;

  /** Receive the effect that the host named in an accepted answer, and null without a proven one. */
  accepted_effect_id:
    /** The host accepted the write and named this effect. */
    | string
    /** No accepted answer is proven. */
    | null;
};

/** Receive an operation of a run together with the part of its key that the query does not fix. */
type RunOperationRow = OperationRow & {
  /** Receive the actor of the command. */
  actor_id: string;

  /** Receive the request of the command. */
  request_id: string;
};

/** Hold one stored operation. Only a step that locked its row can rely on it until the commit. */
export type StoredOperation = {
  /** Supply the current version. */
  readonly ticket: Ticket;

  /** Supply the stored write before it is validated. */
  readonly intent: unknown;

  /** Supply the digest of the inputs that the command stored. */
  readonly inputDigest: string;

  /** Supply the effect of an accepted answer. It says nothing about the outcome of the write. */
  readonly accepted:
    /** The host accepted the write and named this effect. */
    | string
    /** No accepted answer is proven. */
    | null;
};

/** Hold a locked operation together with its decoded write. */
type LockedOperation = StoredOperation & {
  /** Supply the stored write. */
  readonly intent: HostIntent;
};

/** Describe a refusal with the only fields that the audit trail may show. */
type Denial = {
  /** Identify the project of the command, or the one of a confirmed caller from elsewhere. */
  readonly projectId: string;

  /** Identify the request of the command. */
  readonly requestId: string;

  /** Identify the actor, or say that nobody could be identified. */
  readonly actorId: string;

  /** Name what was refused. */
  readonly action: string;

  /** Name the alias of the destination, or say that it is withheld. */
  readonly target: string;

  /** Name the attempt that was refused. */
  readonly event:
    /** A consumed approval was checked again. */
    | "retry"
    /** A write or its outcome was refused. */
    | HostDenialEvent;

  /** Name the category of the refusal. */
  readonly reason: HostDenialReason;
};

/** Stand in for an actor whom no check confirmed, so that no claimed name is recorded. */
const unresolvedActor = "unresolved";

/** Validate one version, and reject fields that a ticket does not declare. */
const decodeTicket = S.decodeUnknownEffect(Ticket, {
  onExcessProperty: "error",
});

/** Refuse a step for a stable reason. */
function refusal(reason: HostDenied["reason"]) {
  return new HostDenied({
    reason,
  });
}

/** Turn a committed refusal into the failure that the caller receives. */
function failOnDenial<A>(
  result:
    /** The step was accepted. */
    | A
    /** The step was refused, and its audit entry is stored. */
    | HostDenied,
): Effect.Effect<A, HostDenied> {
  if (result instanceof HostDenied) {
    return Effect.fail(result);
  }

  return Effect.succeed(result);
}

/** Commit a step on its own. A caller's transaction and a restored copy both block it. */
const commitStep = Effect.fn(function* <A, E>(step: Effect.Effect<A, E, SqlClient.SqlClient>) {
  const sql = yield* recoveryClient;

  return yield* sql.withTransaction(Effect.andThen(requireDatabase("live"), step));
});

/** Commit a step that can refuse, and fail only after the commit. */
const commitDecision = Effect.fn(function* <A, E>(
  decision: Effect.Effect<
    /** The step was accepted. */
    | A
    /** The step was refused. */
    | HostDenied,
    E,
    SqlClient.SqlClient
  >,
) {
  // A failure inside the transaction would also undo the revocation and the audit entry.
  const result = yield* commitStep(decision);

  return yield* failOnDenial(result);
});

/** Add one refusal to the audit trail. The policy is withheld, because nothing verified it. */
const insertDenial = Effect.fn(function* (denial: Denial) {
  const sql = yield* SqlClient.SqlClient;

  const { projectId, requestId, actorId, action, target, event, reason } = denial;

  yield* sql`insert into tessera_audit(
    project_id,request_id,actor_id,action,target,policy,event,result,reason)
    values(${projectId},${requestId},${actorId},${action},${target},'redacted',${event},
    'denied',${reason})`;
});

/** Select the fields of a refusal that depend on who asked. */
type DeniedParty = Pick<
  Denial,
  /** Select the project in which the refusal is recorded. */
  | "projectId"
  /** Select the actor, or nobody. */
  | "actorId"
  /** Select the alias, or its replacement. */
  | "target"
>;

/** Name who asked without read access. Only a caller whom a check confirmed is named. */
function forbiddenParty(
  { projectId, destination }: HostIntent,
  caller: ReadDenied["caller"],
): DeniedParty {
  if (caller === null) {
    return {
      projectId,
      actorId: unresolvedActor,
      target: destination.alias,
    };
  }

  if (caller.projectId !== projectId) {
    // The entry belongs to the caller's project, which must not learn an alias of this one.
    return {
      projectId: caller.projectId,
      actorId: caller.actorId,
      target: "redacted",
    };
  }

  return {
    projectId,
    actorId: caller.actorId,
    target: destination.alias,
  };
}

/** Name who was refused. Every reason except "forbidden" follows a passed read check. */
function deniedParty(
  intent: HostIntent,
  reason: HostDenialReason,
  caller: ReadDenied["caller"],
): DeniedParty {
  if (reason === "forbidden") {
    return forbiddenParty(intent, caller);
  }

  return {
    projectId: intent.projectId,
    actorId: intent.actorId,
    target: intent.destination.alias,
  };
}

/** Describe the refusal of a write without its content, its revisions or any host identifier. */
function writeDenial(
  intent: HostIntent,
  reason: HostDenialReason,
  event: HostDenialEvent = "write",
  caller: ReadDenied["caller"] = null,
): Denial {
  return {
    ...deniedParty(intent, reason, caller),
    requestId: intent.requestId,
    action: intent.action,
    event,
    reason,
  };
}

/**
 * Describe a retry whose caller could not be identified, so that no claimed name is recorded.
 * The project and the request come from the write, because undecoded terms can hold free text.
 */
function unresolvedDenial({ projectId, requestId }: HostIntent): Denial {
  return {
    projectId,
    requestId,
    actorId: unresolvedActor,
    action: "approval",
    target: "redacted",
    event: "retry",
    reason: "forbidden",
  };
}

/** Describe denied facts. Only a missing decision says nothing against the caller, who is named. */
function factsDenial(intent: HostIntent, { reason }: AccessDenied): Denial {
  // Every caller passes the read check before the facts, so the actor of the intent is confirmed.
  return reason === "route" ? writeDenial(intent, "approval") : unresolvedDenial(intent);
}

/** Check the terms, the grant, the policy and the expiry now. Every refusal is audited. */
const holdsGrant = Effect.fn(function* (
  { intent, scope }: HostAuthority,
  digest: string,
  operationId: string,
  write: Effect.Effect<unknown, AccessDenied>,
) {
  // Compare first, because the grant check writes the request of the terms to the audit trail.
  if (!approvesIntent(scope, intent, digest)) {
    yield* insertDenial(writeDenial(intent, "approval"));

    return false;
  }

  /** Audit denied facts here, because the grant check records only an identified caller. */
  function denyFacts(failure: AccessDenied) {
    return Effect.as(insertDenial(factsDenial(intent, failure)), "denied" as const);
  }

  /** Audit unreadable facts here for the same reason. */
  function denyUnreadable() {
    return Effect.as(insertDenial(unresolvedDenial(intent)), "denied" as const);
  }

  const grant = yield* verifyGrant(scope, operationId, write).pipe(
    Effect.catchTag("AccessDenied", denyFacts),
    Effect.catchTag("SchemaError", denyUnreadable),
  );

  return grant === "valid";
});

/** Check read access now. A denial leaves an audit entry and is returned as a value. */
const holdsRead = Effect.fn(function* (intent: HostIntent, read: HostChecks["read"]) {
  /** Audit the denial as a value, because a failure here would undo its entry. */
  function denyRead({ caller }: ReadDenied) {
    return Effect.as(insertDenial(writeDenial(intent, "forbidden", "write", caller)), false);
  }

  return yield* Effect.as(read, true).pipe(Effect.catchTag("ReadDenied", denyRead));
});

/** Validate one version of an operation. A row of another shape is a defect and no refusal. */
function ticketFrom({ projectId, actorId, requestId }: KeyFields, row: VersionRow) {
  return decodeTicket({
    operationId: row.operation_id,
    projectId,
    actorId,
    requestId,
    fence: row.fence,
    state: row.state,
    receipt: row.receipt,
  }).pipe(Effect.orDie);
}

/** Validate the version of a stored row. The write stays unchecked until a step needs it. */
const operationFrom = Effect.fn(function* (key: KeyFields, row: OperationRow) {
  const stored: StoredOperation = {
    ticket: yield* ticketFrom(key, row),
    intent: row.intent,
    inputDigest: row.input_digest,
    accepted: row.accepted_effect_id,
  };

  return stored;
});

/** Lock the operation of a command until the transaction ends, or return nothing without one. */
const lockOperation = Effect.fn(function* (key: OperationKey) {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* sql<OperationRow>`
    select operation_id,fence,state,receipt,intent,input_digest,accepted_effect_id
    from tessera_host_operations
    where project_id=${key.projectId} and actor_id=${key.actorId} and request_id=${key.requestId}
    for update`;

  return row ? yield* operationFrom(key, row) : undefined;
});

/** Compare the version that a participant holds with the locked one. */
function isCurrent(held: Ticket, stored: Ticket) {
  return held.operationId === stored.operationId && held.fence === stored.fence;
}

/** Say whether a ticket still has its place. Only a mark can do without an open request. */
function keepsPlace(held: Ticket, stored: Ticket, step: AttemptStep) {
  if (!isCurrent(held, stored)) {
    return false;
  }

  return step === "dispatch" || stored.state === "dispatched";
}

/** Lock the operation of a ticket for one step. A lost place leaves one entry and gives nothing. */
const lockForStep = Effect.fn(function* (held: Ticket, step: AttemptStep) {
  const stored = yield* lockOperation(held);

  if (!stored) {
    yield* recordStale(held, undefined, step);

    return undefined;
  }

  // Decode before the comparison, because the entry of a lost place names the stored write too.
  const intent = yield* intentFrom(stored.intent);

  if (!keepsPlace(held, stored.ticket, step)) {
    yield* recordStale(held, intent, step);

    return undefined;
  }

  const locked: LockedOperation = {
    ...stored,
    intent,
  };

  return locked;
});

/** Encode a receipt for its column. A JSON null would count as a receipt. */
function receiptColumn(receipt: Ticket["receipt"]) {
  return receipt === null ? null : JSON.stringify(receipt);
}

/** Count one accepted change. Another shape is a defect, so the transaction rolls back. */
function nextVersion(changed: Ticket) {
  return decodeTicket({
    ...changed,
    fence: changed.fence + 1,
  }).pipe(Effect.orDie);
}

/** Store a changed version of a locked operation, which makes every earlier ticket stale. */
const advance = Effect.fn(function* (changed: Ticket) {
  const sql = yield* SqlClient.SqlClient;

  // A stored version that cannot be read again would block its operation forever.
  const next = yield* nextVersion(changed);

  const { projectId, actorId, requestId, state } = next;

  // The first dispatch sets the time once, because the host counts its guarantee from there.
  yield* sql`update tessera_host_operations
    set fence=${next.fence},state=${state},receipt=${receiptColumn(next.receipt)}::jsonb,
    first_dispatched_at=coalesce(first_dispatched_at,
      case when ${state}='dispatched' then clock_timestamp() end)
    where project_id=${projectId} and actor_id=${actorId} and request_id=${requestId}`;

  return next;
});

/** Validate a requested or stored write. Another shape is a defect and no refusal. */
function intentFrom(value: unknown) {
  return Effect.fromResult(decodeHostIntent(value)).pipe(Effect.orDie);
}

/** Store a new write without its content, and return its first version. */
const insertOperation = Effect.fn(function* (command: HostAuthority, digest: string) {
  const sql = yield* SqlClient.SqlClient;

  const { scope, grant } = command;

  // The type allows undeclared fields, and one of them could carry the content into the row.
  const intent = yield* intentFrom(command.intent);

  const { projectId, actorId, requestId } = intent;

  yield* sql`insert into tessera_host_operations(
    project_id,actor_id,request_id,approval_id,operation_id,intent,input_digest,state)
    values(${projectId},${actorId},${requestId},${scope.approvalId},${grant},
    ${JSON.stringify(intent)}::jsonb,${digest},'recorded')`;

  return yield* ticketFrom(intent, {
    operation_id: grant,
    fence: 0,
    state: "recorded",
    receipt: null,
  });
});

/** Answer a repeated command with its operation, or with a conflict if its inputs changed. */
const replay = Effect.fn(function* (stored: StoredOperation, digest: string) {
  if (stored.inputDigest === digest) {
    return stored.ticket;
  }

  const intent = yield* intentFrom(stored.intent);

  const conflict: HostConflict = {
    conflict: boundRepositories(intent),
  };

  return conflict;
});

/** Require the digest of the write itself, then look for the command before its approval. */
const reserveLocked = Effect.fn(function* (
  command: HostAuthority,
  digest: string,
  write: Effect.Effect<unknown, AccessDenied>,
) {
  const { intent, grant } = command;

  // Compare before the lookup, so that the answer does not tell whether an operation exists.
  if (digest !== hostInputDigest(intent)) {
    yield* insertDenial(writeDenial(intent, "approval"));

    return refusal("approval");
  }

  // No row exists before the first reservation, so the request key itself needs a lock.
  yield* lockRequest(intent);

  const stored = yield* lockOperation(intent);

  if (stored) {
    return yield* replay(stored, digest);
  }

  if (!(yield* holdsGrant(command, digest, grant, write))) {
    return refusal("approval");
  }

  return yield* insertOperation(command, digest);
});

/**
 * Store the intent before any request, or return the operation that the same command stored.
 * A new intent needs an approval that covers it and a valid grant. Otherwise it is denied with the
 * reason "approval", and the denial is audited.
 *
 * A digest of other inputs than the ones of the write is denied and audited in the same way,
 * whether or not an operation is stored. The grant is not checked then, so the approval stays
 * usable.
 * @param command Write with its approval and grant.
 * @param digest Digest of the write's inputs. The store computes it again and compares both.
 * @param write Current authority of the caller. It runs inside the transaction without a network.
 */
export function reserveOperation(
  command: HostAuthority,
  digest: string,
  write: Effect.Effect<unknown, AccessDenied>,
): StoreStep<
  /** The operation is stored under this command. */
  | Ticket
  /** The command stored other inputs earlier. */
  | HostConflict,
  HostDenied
> {
  return commitDecision(reserveLocked(command, digest, write));
}

/** Read how long ago the first request was sent, by the clock of the database. */
const dispatchAge = Effect.fn(function* ({ projectId, actorId, requestId }: OperationKey) {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* sql<{
    /** Receive the age in milliseconds. */
    elapsed_ms:
      /** A request was sent this long ago. */
      | number
      /** No request was sent. */
      | null;
  }>`select (extract(epoch from clock_timestamp()-first_dispatched_at)*1000)::float8 as elapsed_ms
    from tessera_host_operations
    where project_id=${projectId} and actor_id=${actorId} and request_id=${requestId}`;

  // Without a stored time no guarantee of the host can still apply.
  return row?.elapsed_ms ?? Number.POSITIVE_INFINITY;
});

/** Compare the inputs of two writes. Parts that can change for the same target do not count. */
function describesSameWrite(requested: HostIntent, stored: HostIntent) {
  // An older row can hold a digest that nobody compared, so only digests computed here count.
  return hostInputDigest(requested) === hostInputDigest(stored);
}

/** Require that a command describes the stored write. Another write is audited and gives false. */
const matchesStored = Effect.fn(function* (requested: HostIntent, stored: HostIntent) {
  if (describesSameWrite(requested, stored)) {
    return true;
  }

  // Name the stored write, because the ticket belongs to it and not to the one in the command.
  yield* insertDenial(writeDenial(stored, "approval"));

  return false;
});

/** Check read access and then the grant of a locked operation. The first refusal is audited. */
const authorityRefusal = Effect.fn(function* (
  { ticket, inputDigest }: StoredOperation,
  command: HostAuthority,
  { read, write }: HostChecks,
) {
  // Read access comes first, because a failed grant check can revoke the approval.
  if (!(yield* holdsRead(command.intent, read))) {
    return "forbidden" as const;
  }

  // The stored digest and grant decide, so the approval of another write cannot send this one.
  if (!(yield* holdsGrant(command, inputDigest, ticket.operationId, write))) {
    return "approval" as const;
  }

  return undefined;
});

/** Check the version, the write, the risk of a second effect, read access and then the grant. */
const markLocked = Effect.fn(function* (
  held: Ticket,
  command: HostAuthority,
  checks: HostChecks,
  idempotencyMs:
    /** The host recognizes a repeated operation ID for this many milliseconds. */
    | number
    /** The host treats every request as a new one. */
    | null,
) {
  const current = yield* lockForStep(held, "dispatch");

  if (!current) {
    return refusal("stale");
  }

  const { ticket, intent } = current;

  if (!(yield* matchesStored(command.intent, intent))) {
    return refusal("approval");
  }

  // Read the age under the lock, because the wait for the lock counts as well.
  const elapsedMs = yield* dispatchAge(ticket);

  if (!mayDispatch(ticket.state, idempotencyMs, elapsedMs)) {
    return "unsafe" as const;
  }

  const denied = yield* authorityRefusal(current, command, checks);

  if (denied !== undefined) {
    return refusal(denied);
  }

  const marked = yield* advance({
    ...ticket,
    state: "dispatched",
  });

  yield* recordMark(held, intent);

  return marked;
});

/**
 * Commit that a request is about to be sent. The caller sends only after this step succeeds.
 * The command must describe the stored write. This, read access, the terms, the grant, the policy
 * and the expiry are checked in the same transaction.
 *
 * A ticket that is no longer current is denied with the reason "stale", and lost read access with
 * "forbidden". A command for another write, terms for another write and lost authority are denied
 * with "approval". Lost read access and another write in the command or the terms are audited, and
 * they change neither the operation nor the approval. For a command with another write, the entry
 * names the stored one. The entry of lost read access names the caller whom a check confirmed.
 *
 * An accepted mark and a stale one each leave one entry with the number of the attempt. If the
 * entry cannot be stored, the mark is undone as well. An unsafe mark leaves no entry.
 * @param ticket Current version of the operation.
 * @param command Stored write with its approval and grant.
 * @param checks Current authority of the caller. Both run inside the transaction without a network.
 * @param idempotencyMs Time in which the host recognizes a repeated operation ID.
 */
export function markDispatched(
  ticket: Ticket,
  command: HostAuthority,
  checks: HostChecks,
  idempotencyMs:
    /** The host recognizes a repeated operation ID for this many milliseconds. */
    | number
    /** The host treats every request as a new one. */
    | null,
): StoreStep<
  /** The caller holds the only ticket that may send. */
  | Ticket
  /** Another request could cause a second effect, so nothing changed. */
  | "unsafe",
  HostDenied
> {
  return commitDecision(markLocked(ticket, command, checks, idempotencyMs));
}

/** Check the version, the open request, the write, read access and then the grant. */
const confirmLocked = Effect.fn(function* (
  held: Ticket,
  command: HostAuthority,
  checks: HostChecks,
) {
  const current = yield* lockForStep(held, "confirm");

  // Another participant moved the operation on, which says nothing about the authority.
  if (!current) {
    return false;
  }

  if (!(yield* matchesStored(command.intent, current.intent))) {
    return false;
  }

  const denied = yield* authorityRefusal(current, command, checks);

  return denied === undefined;
});

/**
 * Check again whether a marked request may still be sent. The operation stays as it is.
 * The command must describe the stored write. Read access, the terms, the grant, the policy and the
 * expiry are checked in one transaction, and every refusal is audited as for the mark. A failed
 * check of the grant can revoke the approval.
 *
 * A ticket that is no longer current, or one without an open request, gives false and leaves one
 * entry with the number of its attempt. An accepted confirmation leaves no entry of its own.
 * @param ticket Version of the operation that the mark returned.
 * @param command Stored write with its approval and grant.
 * @param checks Current authority of the caller. Both run inside the transaction without a network.
 * @returns Whether the request may leave.
 */
export function confirmDispatched(
  ticket: Ticket,
  command: HostAuthority,
  checks: HostChecks,
): StoreStep<boolean> {
  // A refusal is a value here, because a failure would undo its audit entry and the revocation.
  return commitStep(confirmLocked(ticket, command, checks));
}

/** Fill the empty column of an open request. Any other row stays as it is, without an entry. */
const updateAccepted = Effect.fn(function* (ticket: Ticket, effectId: string) {
  const sql = yield* SqlClient.SqlClient;

  const { operationId, projectId, actorId, requestId, fence } = ticket;

  // One statement compares and stores, so no other participant can come in between.
  yield* sql`update tessera_host_operations set accepted_effect_id=${effectId}
    where project_id=${projectId} and actor_id=${actorId} and request_id=${requestId}
    and operation_id=${operationId} and fence=${fence} and state='dispatched'
    and accepted_effect_id is null`;
});

/**
 * Keep the effect that the host named in an accepted answer, before anything else is read.
 * This settles nothing: the fence, the state and the receipt stay, and so does the ticket. The
 * effect stays when the operation is settled later.
 *
 * A ticket that is no longer current, one without an open request and an operation that already
 * keeps an effect change nothing, and the step still succeeds. It leaves no audit entry.
 * @param ticket Version of the operation that the mark returned.
 * @param effectId Effect as the host named it.
 */
export function keepAccepted(ticket: Ticket, effectId: string): StoreStep<void> {
  return commitStep(updateAccepted(ticket, effectId));
}

/** Add an outcome to the version of a sent request. */
function withOutcome(
  ticket: Ticket,
  outcome:
    /** One effect belongs to the operation. */
    | HostReceipt
    /** No earlier request had an effect, and none can have one later. */
    | "absent",
): Ticket {
  if (outcome === "absent") {
    return {
      ...ticket,
      state: "absent",
    };
  }

  return {
    ...ticket,
    state: "observed",
    // Copy the declared fields only, since the value could carry more of the host's answer.
    receipt: {
      effectId: outcome.effectId,
      revision: outcome.revision,
    },
  };
}

/** Store an outcome only while one is open, so that a stored receipt never changes. */
const settleLocked = Effect.fn(function* (
  held: Ticket,
  outcome:
    /** One effect belongs to the operation. */
    | HostReceipt
    /** No earlier request had an effect, and none can have one later. */
    | "absent",
) {
  const current = yield* lockForStep(held, "settle");

  if (!current) {
    return refusal("stale");
  }

  const settled = yield* advance(withOutcome(current.ticket, outcome));

  yield* recordSettlement(held, current.intent, outcome);

  return settled;
});

/**
 * Store the outcome of a request. A ticket that is no longer current is denied as "stale", and so
 * is a ticket without an open request. Each decision leaves one entry with the number of the
 * attempt and without the effect. If the entry cannot be stored, the outcome is undone as well.
 */
export function settleOperation(
  ticket: Ticket,
  outcome:
    /** One effect belongs to the operation. */
    | HostReceipt
    /** No earlier request had an effect, and none can have one later. */
    | "absent",
): StoreStep<Ticket, HostDenied> {
  return commitDecision(settleLocked(ticket, outcome));
}

/** Read the CI operations of one run without a lock, because the reader changes nothing. */
const selectRunOperations = Effect.fn(function* (projectId: string, runId: string) {
  const sql = yield* SqlClient.SqlClient;

  // An operation has no time of its creation. Its reservation audits the first valid check of the
  // grant in the same transaction, so that entry gives the order. An operation without the entry
  // comes last and is never left out.
  const rows = yield* sql<RunOperationRow>`
    select stored.actor_id,stored.request_id,stored.operation_id,stored.fence,stored.state,
      stored.receipt,stored.intent,stored.input_digest,stored.accepted_effect_id
    from tessera_host_operations as stored
    where stored.project_id=${projectId} and stored.intent->>'runId'=${runId}
      and stored.intent->>'action' in ${sql.in(CiAction.literals)}
    order by (
      select min(entry.id) from tessera_audit as entry
      where entry.project_id=stored.project_id and entry.request_id=stored.request_id
        and entry.operation_id=stored.operation_id
        and entry.event='retry' and entry.result='valid'
    ),stored.request_id,stored.actor_id`;

  /** Validate one row under the project of the query. */
  function operationOf(row: RunOperationRow) {
    const key: KeyFields = {
      projectId,
      actorId: row.actor_id,
      requestId: row.request_id,
    };

    return operationFrom(key, row);
  }

  return yield* Effect.forEach(rows, operationOf);
});

/**
 * List the stored CI operations of one run, whatever is known about their effects.
 * The order is the one in which their grants were first confirmed. The reservation does this, so
 * it is the order of creation unless someone checked a grant before its reservation.
 * @param projectId Project of the run.
 * @param runId Run whose operations are read.
 * @returns The operations, oldest first, or an empty list. Another write of the run is left out.
 */
export function readRunOperations(
  projectId: string,
  runId: string,
): StoreStep<readonly StoredOperation[]> {
  return commitStep(selectRunOperations(projectId, runId));
}

/**
 * Record a refusal that no other step records, with safe metadata only.
 * @param intent Write that was refused.
 * @param reason Category of the refusal.
 * @param event Whether the write or its outcome was refused.
 * @param caller Caller whom a read check confirmed. It matters for "forbidden" only, and an omitted
 * one counts as nobody. A caller of another project gets the entry in that project, without the
 * alias of the destination.
 */
export function auditHostDenial(
  intent: HostIntent,
  reason: HostDenialReason,
  event: HostDenialEvent,
  caller?:
    /** A read check answered for this actor and project. */
    | ExpectedCaller
    /** No read check answered, so nobody is confirmed. */
    | null,
): StoreStep<void> {
  return commitStep(insertDenial(writeDenial(intent, reason, event, caller)));
}

/** Offer the PostgreSQL steps as the store that a host operation asks for. */
export const hostOperationStore = {
  reserveOperation,
  markDispatched,
  confirmDispatched,
  keepAccepted,
  settleOperation,
  auditHostDenial,
};
