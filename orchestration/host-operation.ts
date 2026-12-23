import { Effect } from "effect";
import type { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import type { Blocked } from "../core/guided.ts";
import {
  HostDenied,
  type HostConflict,
  type HostDenialReason,
  type HostEvidence,
  type HostIntent,
  type HostReceipt,
  type HostUnknown,
  type Ticket,
} from "../core/host-operation.ts";
import type { RepositoryBinding } from "../core/repository.ts";
import { sha256 } from "../digest.ts";
import type { AccessDenied } from "../policies/access.ts";
import { attribute, hostInputDigest, type HostAuthority } from "../policies/host-write.ts";
import type { RepositoryRefusal } from "../runtime/repository-host.ts";

/** Ask for one remote write. */
export type HostCommand = HostAuthority & {
  /** Supply the exact bytes to send. Their digest must equal the one in the intent. */
  readonly payload: Uint8Array;
};

/** Receive a host's answer to one request. */
export type HostReply =
  /** The host acted and reports the effect. The adapter adds the operation ID of its request. */
  | HostEvidence
  /** The host rejected this request, so this request has no effect. */
  | "refused";

/** Receive what a host shows about an operation, independently of any reply. */
export type HostObservation =
  /** The host lists effects that could belong to the operation. An empty list proves nothing. */
  | readonly HostEvidence[]
  /** No earlier request had an effect, and none can have one later. */
  | "absent";

/** Translate one kind of write for one host. It never repeats a request on its own. */
export type HostAdapter = {
  /** Name the action of the intents that this adapter accepts. */
  readonly action: string;

  /**
   * State for how many milliseconds the host answers a repeated operation ID with its first effect.
   * The value already excludes the time that one request can take.
   */
  readonly idempotencyMs:
    /** The host recognizes a repeated operation ID for this long. */
    | number
    /** The host treats every request as a new one. */
    | null;

  /** Send one request. The host itself enforces the expected revision of the intent. */
  readonly dispatch: (
    intent: HostIntent,
    operationId: string,
    payload: Uint8Array,
  ) => Effect.Effect<HostReply, HostUnknown>;

  /** Look for the effect of an operation without changing anything that others can see. */
  readonly observe: (
    intent: HostIntent,
    operationId: string,
  ) => Effect.Effect<HostObservation, HostUnknown>;
};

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

/** Keep operations across restarts. Every step commits before it returns. */
export type HostStore = {
  /** Store the intent before any request, or return the operation that the command stored. */
  readonly reserveOperation: (
    command: HostAuthority,
    digest: string,
    write: Effect.Effect<unknown, AccessDenied>,
  ) => StoreStep<
    /** The operation is stored under this command. */
    | Ticket
    /** The command stored other inputs earlier. */
    | HostConflict,
    HostDenied
  >;

  /** Take over an operation, so that every other holder of its ticket becomes stale. */
  readonly claimOperation: (ticket: Ticket) => StoreStep<Ticket, HostDenied>;

  /** Check the authority again and commit that a request is about to be sent. */
  readonly markDispatched: (
    ticket: Ticket,
    command: HostAuthority,
    write: Effect.Effect<unknown, AccessDenied>,
    idempotencyMs: HostAdapter["idempotencyMs"],
  ) => StoreStep<
    /** The caller holds the only ticket that may send. */
    | Ticket
    /** Another request could cause a second effect, so nothing changed. */
    | "unsafe",
    HostDenied
  >;

  /** Store the outcome of a request. */
  readonly settleOperation: (
    ticket: Ticket,
    outcome:
      /** One effect belongs to the operation. */
      | HostReceipt
      /** No earlier request had an effect, and none can have one later. */
      | "absent",
  ) => StoreStep<Ticket, HostDenied>;

  /** Record a refusal that no other step records. */
  readonly auditHostDenial: (intent: HostIntent, reason: HostDenialReason) => StoreStep<void>;
};

/** Supply everything that a host operation trusts. No field comes from a request. */
export type HostServices = {
  /** Supply the durable store of intents and outcomes. */
  readonly store: HostStore;

  /** Supply the adapter for the action of the intent. */
  readonly adapter: HostAdapter;

  /** Ask the host whether a saved repository and account are still the same. */
  readonly confirm: (
    saved: RepositoryBinding,
  ) => Effect.Effect<RepositoryBinding, RepositoryRefusal>;

  /** Resolve the current facts for the approval. It runs in a transaction without a network. */
  readonly write: Effect.Effect<unknown, AccessDenied>;

  /**
   * Check whether the caller may read a repository now, without a network.
   * It is asked for the source and the destination, and only once if both have the same alias.
   */
  readonly read: (alias: string) => Effect.Effect<unknown, AccessDenied>;
};

/** Receive what is known about a write after one call. */
export type HostOutcome =
  /** Exactly one reported effect is attributed to the operation. */
  | {
      /** Select a write whose effect is attributed to the operation. */
      readonly result: "observed";

      /** Identify the operation that caused the effect. */
      readonly operationId: string;

      /** Identify the effect at the host. */
      readonly receipt: HostReceipt;
    }
  /** The write has no attributed effect. */
  | {
      /** Say whether an effect can still exist or appear. */
      readonly result:
        /** No request had an effect, and none sent so far can have one later. */
        | "absent"
        /** An effect may exist or appear later. */
        | "uncertain";
    };

/** List every expected failure of a host operation. */
export type HostFailure =
  /** The command is refused, or another participant changed the operation first. */
  | HostDenied
  /** A repository could not be confirmed, so nothing was sent in this call. */
  | RepositoryRefusal
  /** The database fails. A request may have been sent if the outcome could not be stored. */
  | SqlError
  /** The store cannot be used here, so nothing was sent in this call. */
  | Blocked;

/** Name a refusal that is audited here and fails with the same reason. */
type AuditedRefusal = Exclude<
  HostDenialReason,
  /** A refused confirmation is returned with its own cause instead. */
  "repository"
>;

/** Receive what one answer of the host proves about an operation. */
type Proof =
  /** Exactly one effect belongs to the operation. */
  | HostReceipt
  /** No request had an effect, and none sent so far can have one later. */
  | "absent"
  /** The answer proves nothing, so the outcome stays open. */
  | undefined;

/** Take the steps that the state of an operation permits, and return its last version. */
type Advance = (
  ticket: Ticket,
  command: HostCommand,
  services: HostServices,
) => Effect.Effect<Ticket, HostFailure, SqlClient.SqlClient>;

/** Audit a refusal, then fail with its reason. A failed audit entry fails the call instead. */
const refuse = Effect.fn(function* (
  intent: HostIntent,
  reason: AuditedRefusal,
  { store }: HostServices,
) {
  yield* store.auditHostDenial(intent, reason);

  return yield* new HostDenied({
    reason,
  });
});

/** List the aliases of the source and the destination, and a shared alias once. */
function aliasesOf({ source, destination }: HostIntent) {
  return [...new Set([source.alias, destination.alias])];
}

/** Require read access to every alias now. The first missing access is audited as "forbidden". */
const requireRead = Effect.fn(function* (
  intent: HostIntent,
  aliases: readonly string[],
  services: HostServices,
) {
  /** Refuse each alias alike, so that the caller cannot tell which one is out of reach. */
  function refuseRead() {
    return refuse(intent, "forbidden", services);
  }

  yield* Effect.forEach(aliases, services.read).pipe(Effect.catchTag("AccessDenied", refuseRead));
});

/** Detect bytes or an adapter that the approved intent does not name. */
function differsFromIntent({ intent, payload }: HostCommand, { adapter }: HostServices) {
  return sha256(payload) !== intent.payloadDigest || adapter.action !== intent.action;
}

/** Require the bytes and the adapter that the intent names. A difference is audited. */
const requireMatch = Effect.fn(function* (command: HostCommand, services: HostServices) {
  if (differsFromIntent(command, services)) {
    yield* refuse(command.intent, "approval", services);
  }
});

/** Refuse a reused request ID, and name the conflict only to a reader of the stored write. */
const refuseConflict = Effect.fn(function* (
  intent: HostIntent,
  { conflict }: HostConflict,
  services: HostServices,
) {
  // The stored write can name other repositories, and a conflict reveals that it exists.
  yield* requireRead(intent, conflict, services);

  return yield* refuse(intent, "conflict", services);
});

/** Store the write or find its operation. Other inputs under the same request ID are refused. */
const reserve = Effect.fn(function* (command: HostCommand, services: HostServices) {
  const { intent } = command;

  const { store, write } = services;

  const reserved = yield* store.reserveOperation(command, hostInputDigest(intent), write);

  if ("conflict" in reserved) {
    return yield* refuseConflict(intent, reserved, services);
  }

  return reserved;
});

/** Ask the host for both repositories. A refusal is audited and returned unchanged. */
const confirmRepositories = Effect.fn(function* (
  intent: HostIntent,
  { store, confirm }: HostServices,
) {
  /** Audit the refusal, then fail with the cause that the host lookup gave. */
  function returnRefusal(refusal: RepositoryRefusal) {
    return Effect.andThen(store.auditHostDenial(intent, "repository"), Effect.fail(refusal));
  }

  yield* Effect.forEach([intent.source, intent.destination], confirm).pipe(
    Effect.catch(returnRefusal),
  );
});

/** Keep a missing answer as a value of its own, so that nobody takes it for a proof. */
function missingAnswer() {
  return Effect.succeed("unanswered" as const);
}

/** Detect an operation with a request that may still have an effect. */
function hasOpenRequest({ state }: Ticket) {
  return state === "dispatched";
}

/** Read what a reply proves. The ticket is the version from before this request. */
function provenByReply(
  intent: HostIntent,
  before: Ticket,
  reply:
    /** The host answered the request. */
    | HostReply
    /** The reply is missing. */
    | "unanswered",
): Proof {
  if (reply === "unanswered") {
    return undefined;
  }

  if (reply === "refused") {
    // The refusal covers this request only, and an earlier one may still have an effect.
    return hasOpenRequest(before) ? undefined : "absent";
  }

  return attribute(intent, before.operationId, [reply]);
}

/** Read what an observation proves about every request sent so far. */
function provenByObservation(
  intent: HostIntent,
  { operationId }: Ticket,
  observation: HostObservation,
): Proof {
  if (observation === "absent") {
    return "absent";
  }

  return attribute(intent, operationId, observation);
}

/** Store a proven outcome, and leave an open one as it is. */
const settle = Effect.fn(function* (ticket: Ticket, proof: Proof, { store }: HostServices) {
  if (proof === undefined) {
    return ticket;
  }

  return yield* store.settleOperation(ticket, proof);
});

/** Send one request if the store permits it, and store what the reply proves. */
const sendOnce = Effect.fn(function* (
  ticket: Ticket,
  command: HostCommand,
  services: HostServices,
) {
  const { intent, payload } = command;

  const { store, adapter, write } = services;

  const marked = yield* store.markDispatched(ticket, command, write, adapter.idempotencyMs);

  if (marked === "unsafe") {
    return ticket;
  }

  // The mark is committed first, so a stopped process never leaves an unrecorded request behind.
  const reply = yield* adapter
    .dispatch(intent, marked.operationId, payload)
    .pipe(Effect.catchTag("HostUnknown", missingAnswer));

  const proof = provenByReply(intent, ticket, reply);

  return yield* settle(marked, proof, services);
});

/** Send a write that was never sent, and leave an operation in any other state as it is. */
const sendRecorded = Effect.fn(function* (
  ticket: Ticket,
  command: HostCommand,
  services: HostServices,
) {
  if (ticket.state !== "recorded") {
    return ticket;
  }

  yield* confirmRepositories(command.intent, services);

  return yield* sendOnce(ticket, command, services);
});

/** Take over an open request and observe it. Without an effect the store decides on a repeat. */
const recoverOpen = Effect.fn(function* (
  ticket: Ticket,
  command: HostCommand,
  services: HostServices,
) {
  const { intent } = command;

  const { store, adapter } = services;

  // The claim makes the ticket of an earlier sender stale, so only one participant can settle.
  const claimed = yield* store.claimOperation(ticket);

  const observation = yield* adapter
    .observe(intent, claimed.operationId)
    .pipe(Effect.catchTag("HostUnknown", missingAnswer));

  // An unanswered observation could hide an effect, so it never leads to another request.
  if (observation === "unanswered") {
    return claimed;
  }

  const proof = provenByObservation(intent, claimed, observation);

  const settled = yield* settle(claimed, proof, services);

  if (settled.state === "observed") {
    return settled;
  }

  return yield* sendOnce(settled, command, services);
});

/** Recover an open request, send a write without one, and leave an observed write as it is. */
const settleOrSend = Effect.fn(function* (
  ticket: Ticket,
  command: HostCommand,
  services: HostServices,
) {
  if (ticket.state === "observed") {
    return ticket;
  }

  yield* confirmRepositories(command.intent, services);

  if (hasOpenRequest(ticket)) {
    return yield* recoverOpen(ticket, command, services);
  }

  return yield* sendOnce(ticket, command, services);
});

/** Describe the last version of an operation for the caller. */
function outcomeOf({ operationId, state, receipt }: Ticket): HostOutcome {
  if (receipt !== null) {
    return {
      result: "observed",
      operationId,
      receipt,
    };
  }

  return {
    result: state === "absent" ? "absent" : "uncertain",
  };
}

/** Check a command, advance its operation, and check access again before the outcome returns. */
const perform = Effect.fn(function* (
  command: HostCommand,
  services: HostServices,
  advance: Advance,
) {
  const { intent } = command;

  const aliases = aliasesOf(intent);

  // Every later answer depends on stored operations, so access comes before the lookup.
  yield* requireRead(intent, aliases, services);

  yield* requireMatch(command, services);

  const reserved = yield* reserve(command, services);

  const latest = yield* advance(reserved, command, services);

  // The caller can lose access while the host or the store works.
  yield* requireRead(intent, aliases, services);

  return outcomeOf(latest);
});

/**
 * Perform one approved write, or return what is known about it.
 *
 * It sends at most one request, and only while the operation is "recorded". In every other state
 * it sends nothing: "dispatched" gives "uncertain", "absent" gives "absent", and "observed" gives
 * the stored receipt.
 *
 * Read access to the source and the destination is checked before the lookup, and again before any
 * outcome is returned.
 */
export function runHostOperation(
  command: HostCommand,
  services: HostServices,
): Effect.Effect<HostOutcome, HostFailure, SqlClient.SqlClient> {
  return perform(command, services, sendRecorded);
}

/**
 * Settle a write whose outcome is open, and send again only if a second effect is impossible.
 *
 * It may send in the states "recorded" and "absent". In the state "dispatched" it observes the host
 * first. It then sends only if the host proves absence or still recognizes the operation ID, and
 * otherwise returns "uncertain". In the state "observed" it never sends and returns the receipt.
 *
 * Each request needs the same current authority as the first one, for the original destination.
 * Read access is checked as in `runHostOperation`.
 */
export function reconcileHostOperation(
  command: HostCommand,
  services: HostServices,
): Effect.Effect<HostOutcome, HostFailure, SqlClient.SqlClient> {
  return perform(command, services, settleOrSend);
}
