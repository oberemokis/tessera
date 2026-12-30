import { Effect, Result, Schema as S } from "effect";
import type { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import type { Blocked } from "../core/guided.ts";
import {
  HostUnknown,
  type HostConflict,
  type HostDenied,
  type HostEvidence,
  type HostIntent,
  type HostReceipt,
  type Ticket,
} from "../core/host-operation.ts";
import type { RepositoryBinding } from "../core/repository.ts";
import { OperationId } from "../core/vocabulary.ts";
import { AccessDenied } from "../policies/access.ts";
import { boundRepositories } from "../policies/host-write.ts";
import {
  confirmRepository,
  type ReadRefusal,
  type RepositoryCaller,
  type RepositoryHost,
  type RepositoryRefusal,
  type WriteAnswer,
  type WriteRequest,
  type WritingApi,
} from "../runtime/repository-host.ts";
import {
  checkReads,
  reconcileHostOperation,
  requireResultReads,
  runHostOperation,
  type HostAdapter,
  type HostAttempt,
  type HostCommand,
  type HostFailure,
  type HostOutcome,
  type HostReply,
  type HostServices,
  type HostStore,
  type KeepAccepted,
} from "./host-operation.ts";

/** Hold the answer to the one write of a call, so that a failure after it cannot hide it. */
export type WriteProgress = {
  /** Hold what is known about the write now. The sender replaces it while the call runs. */
  answer:
    /** The host reports this effect. */
    | HostEvidence
    /** The host refused the write. */
    | "rejected"
    /** The write waits for its last check or was sent, and no answer proves its result. */
    | "unknown"
    /** No write of this delivery has been claimed. */
    | null;
};

/** Supply the trusted services that every write to a host shares. No field comes from a request. */
export type DeliveryServices = Pick<
  HostServices,
  /** Supply the durable store of intents and outcomes. */
  | "store"
  /** Resolve the current facts for the approval. */
  | "write"
  /** Check whether the caller may read a saved repository now. */
  | "read"
> & {
  /** Supply the configuration and the credentials of the repository hosts. */
  readonly host: RepositoryHost;

  /**
   * Identify who reads one saved repository from its host, and under which limits. The source and
   * the destination have grants of their own, so the facts are asked for each of them.
   */
  readonly caller: (saved: RepositoryBinding) => RepositoryCaller;
};

/** Describe one planned write to a host. `Reason` lists why this kind of write is refused. */
export type HostWrite<Reason extends string> = {
  /** Describe the write as a host operation. */
  readonly intent: HostIntent;

  /** Supply the exact bytes that the intent names by their digest. */
  readonly payload: Uint8Array;

  /** Supply the trusted configuration, credentials and checks. */
  readonly services: DeliveryServices;

  /** Name why no route can carry the write now. It needs no request and is asked before each use. */
  readonly withheld: () =>
    /** No route can carry the write for this reason. */
    | Reason
    /** A route can carry the write. */
    | undefined;

  /** List the effects that could belong to the operation. Any failure proves nothing. */
  readonly observe: (operationId: string) => Effect.Effect<readonly HostEvidence[], unknown>;

  /**
   * Check the target, then send at most once. A failure names the reason. The progress receives the
   * answer to the write, because the answer counts even if this step fails after it. A step that
   * reads anything after an accepted answer runs `keepAccepted` first if no later look can
   * attribute the effect. A merge does not need it, because its commit names the operation.
   */
  readonly send: (
    attempt: HostAttempt,
    mayStillSend: Effect.Effect<boolean>,
    progress: WriteProgress,
    keepAccepted: KeepAccepted,
  ) => Effect.Effect<void, Reason>;
};

/** Receive the end of one delivery. */
export type DeliveryEnd<Reason extends string> =
  /** No route carries the write. Nothing was sent, and the approval stays usable. */
  | {
      /** Select a write that no route carries. */
      readonly kind: "withheld";

      /** Name why no route carries the write. */
      readonly reason: Reason;

      /**
       * Say whether an operation is stored, because the decision can be withdrawn after the
       * reservation. The same command can still send that operation once a route carries it.
       */
      readonly stored: boolean;
    }
  /** The operation has an outcome. */
  | {
      /** Select a write with a stored operation. */
      readonly kind: "settled";

      /** Say what is known about the write. */
      readonly outcome: HostOutcome;

      /** Say why this call saw no effect. */
      readonly reason:
        /** A check from before the write found this reason. */
        | Reason
        /** The host refused the write. */
        | "rejected"
        /** The approval could not be confirmed in time before the write, and nothing was sent. */
        | "unconfirmed"
        /** This call saw no reason. */
        | null;

      /** Say whether the route ended the write. Its operation is stored, as for every settled end. */
      readonly endedByRoute: boolean;
    };

/** Receive the end of a delivery that no route carries. */
export type WithheldEnd<Reason extends string> = Extract<
  DeliveryEnd<Reason>,
  {
    /** Select a write that no route carries. */
    readonly kind: "withheld";
  }
>;

/** Receive the end of a delivery whose operation has an outcome. */
type SettledEnd<Reason extends string> = Extract<
  DeliveryEnd<Reason>,
  {
    /** Select a write with a stored operation. */
    readonly kind: "settled";
  }
>;

/** Describe the part of a receipt that names a stored operation without an effect. */
export type StoredFact = {
  /**
   * State that an operation is stored, although the reason of a recorded decision ended the call.
   * The operation had no effect. A missing field means "not stated".
   */
  readonly stored?: true;
};

/** Describe the part of a receipt that the stored outcome decides. */
type SettledFacts<Reason extends string> = StoredFact & {
  /** Say what is known about the write. */
  readonly result:
    /** The write of this operation had its effect. */
    | "published"
    /** The write of this operation had no effect. */
    | "refused"
    /** The write may have had an effect. Nothing is sent again. */
    | "uncertain";

  /** Name the reason for a refusal that this call saw. */
  readonly reason:
    /** A check from before the write found this reason. */
    | Reason
    /** The host refused the write. */
    | "rejected"
    /** The approval could not be confirmed in time before the write, and nothing was sent. */
    | "unconfirmed"
    /** The write is not refused, or this call saw no reason. */
    | null;

  /** Identify the operation behind a published write. */
  readonly operationId:
    /** This operation caused the effect. */
    | typeof OperationId.Type
    /** No effect is attributed to the operation. */
    | null;

  /** Supply the stored receipt of the effect. */
  readonly effect:
    /** The store holds this receipt. */
    | HostReceipt
    /** No effect is attributed to the operation. */
    | null;
};

/** Keep why a write did not start, as far as one call learns it. */
type UnsentFacts<Reason extends string> = {
  /** Hold why the route could not carry the write. Only the judgement of the route sets it. */
  withheld:
    /** The route stopped the write for this reason. */
    | Reason
    /** The route has never stopped the write. */
    | null;

  /** Say whether the sender or its last check was too late, or the store could not complete it. */
  unconfirmed: boolean;

  /** Hold the reason against the write from before it started. Only the dispatch sets it. */
  refusal:
    /** The write did not start for this reason. */
    | Reason
    /** Nothing has refused the write. */
    | null;
};

/** Keep what one call learns, so that a failure after it cannot hide it. */
type Delivery<Reason extends string> = UnsentFacts<Reason> & {
  /** Say whether the store holds an operation for the write. Only the reservation sets it. */
  stored: boolean;

  /** Hold the answer to the write. */
  readonly progress: WriteProgress;
};

/** Hold one call that may write. */
type DeliveryCall<Reason extends string> = {
  /** Supply the planned write. */
  readonly write: HostWrite<Reason>;

  /** Receive what the call learns. */
  readonly delivery: Delivery<Reason>;
};

/** Require that the approval still covers the write. */
const requireApproval = Effect.fn(function* (mayStillSend: Effect.Effect<boolean>) {
  const allowed = yield* mayStillSend;

  if (!allowed) {
    yield* new AccessDenied({
      reason: "grant",
    });
  }
});

/** Start the one write of a delivery. A second start fails like a missing approval. */
const startUnsent = Effect.fn(function* (progress: WriteProgress) {
  // One approval covers one write, so also a refused or an unanswered one uses it up.
  if (progress.answer !== null) {
    yield* new AccessDenied({
      reason: "grant",
    });
  }

  // The check above runs in the same step, so no overlapping call can start between them. From here
  // on, only a failure of the write or an answer can prove that it had no effect.
  progress.answer = "unknown";
});

/** Read the effect from the body of an accepted write. */
type EffectReader = (body: unknown) =>
  /** The body shows this effect. */
  | HostEvidence
  /** The body has another form. */
  | undefined;

/** Read what the answer to a write proves. An answer in another form proves nothing. */
function learnedFrom(answer: WriteAnswer, learn: EffectReader): WriteProgress["answer"] {
  if (answer.outcome !== "accepted") {
    return answer.outcome;
  }

  return learn(answer.body) ?? "unknown";
}

/**
 * Send a prepared request once if the approval still covers it, and keep what the answer proves.
 * A failure means that this call sent nothing. A call for a delivery whose write has started fails,
 * asks for no approval, and leaves the answer of the first one in the progress. This includes a
 * first call that still waits for its approval. A first call that fails takes its start back, so
 * the delivery can still use its one write.
 * @param api Verified destination that receives the request. It asks for the approval last.
 * @param request Request that passed every other check.
 * @param mayStillSend Last check of the approval. For `false` nothing is sent.
 * @param progress Receives the answer to the write. It holds "unknown" from the start of the call,
 * and one that already holds an answer ends the call.
 * @param learn Reads the effect from the body of an accepted write, or nothing for another form.
 * @returns Nothing, because the answer stands in the progress.
 */
export function sendPrepared(
  api: WritingApi,
  request: WriteRequest,
  mayStillSend: Effect.Effect<boolean>,
  progress: WriteProgress,
  learn: EffectReader,
): Effect.Effect<void, ReadRefusal> {
  /**
   * Take the start back, because a write that fails was never sent. Only the start of this call can
   * stand here, since an earlier answer ends the call before its write.
   */
  function takeBack(failure: ReadRefusal) {
    progress.answer = null;

    return Effect.fail(failure);
  }

  return Effect.gen(
    /** Start the write, let the destination ask for the approval, and keep the answer. */
    function* send() {
      yield* startUnsent(progress);

      // The authority can end while the destination resolves its access facts, so the destination
      // asks for it last. A write that it refuses does not ask, because a failed check can revoke
      // the approval.
      const answer = yield* api
        .write(request, requireApproval(mayStillSend))
        .pipe(Effect.catch(takeBack));

      progress.answer = learnedFrom(answer, learn);
    },
  );
}

/** Answer for one attempt from what the call has learned. */
function replyOf({ answer }: WriteProgress): Effect.Effect<HostReply, HostUnknown> {
  if (answer === "unknown") {
    return Effect.fail(new HostUnknown());
  }

  // Without an answer no write has started, so there is no effect either.
  if (answer === null) {
    return Effect.succeed("refused");
  }

  return Effect.succeed(answer === "rejected" ? "refused" : answer);
}

/** Report a failed observation, which proves neither an effect nor its absence. */
function leaveUnknown() {
  return new HostUnknown();
}

/** Describe the part of an adapter that never writes. */
function observingPart(write: HostWrite<string>): Omit<
  HostAdapter,
  /** Leave out the part that can write. */
  "dispatch"
> {
  const { action, destination } = write.intent;

  const { apiRoot, principalId, binding } = destination;

  /** List the present effects. The list never proves that a write had none. */
  function observe({ operationId }: HostAttempt) {
    return write.observe(operationId).pipe(Effect.mapError(leaveUnknown));
  }

  return {
    action,
    // Copying the saved values is sound, because every read and write of a delivery goes through
    // `recallBinding`, which refuses another registration or changed settings.
    installation: binding.adapter,
    settings: binding.settings,
    apiRoot,
    principalId,
    idempotencyMs: null,
    observe,
  };
}

/** Translate a write for the host operation. */
function writingAdapter<Reason extends string>({
  write,
  delivery,
}: DeliveryCall<Reason>): HostAdapter {
  const { progress } = delivery;

  /** Keep the reason of a failed dispatch for the receipt. */
  function keepReason(reason: Reason) {
    delivery.refusal = reason;

    return Effect.void;
  }

  /** Read the progress only after the work has ended. */
  function reply() {
    return replyOf(progress);
  }

  /** Judge the route now, note why it cannot carry the write, and say whether it can. */
  function noteRoute() {
    const reason = write.withheld();

    if (reason === undefined) {
      return true;
    }

    delivery.withheld = reason;

    return false;
  }

  /** Judge the route after a check that passed. A check that failed has its own reason. */
  function judgePassed(allowed: boolean) {
    return allowed && noteRoute();
  }

  /** Write at most once. The answer to the write counts even if the access ends after it. */
  function dispatch(
    attempt: HostAttempt,
    _payload: Uint8Array,
    mayStillSend: Effect.Effect<boolean>,
    keepAccepted: KeepAccepted,
  ) {
    // The decision can end while the last check waits for its answer. Nothing waits between this
    // judgement and the write.
    const mayStillLeave = mayStillSend.pipe(Effect.map(judgePassed));

    /** Judge the route once more, because a decision can be withdrawn after the mark. */
    function sendRouted(): Effect.Effect<void, Reason> {
      return noteRoute() ? write.send(attempt, mayStillLeave, progress, keepAccepted) : Effect.void;
    }

    return Effect.suspend(sendRouted).pipe(Effect.catch(keepReason), Effect.flatMap(reply));
  }

  return {
    ...observingPart(write),
    dispatch,
  };
}

/** Look for the effect of an earlier write without any way to send another one. */
function recoveringAdapter(write: HostWrite<string>): HostAdapter {
  /** Send nothing. Such an attempt has no effect, which is what a refusal says. */
  function dispatch() {
    return Effect.succeed("refused" as const);
  }

  return {
    ...observingPart(write),
    dispatch,
  };
}

/** Supply the trusted services of the host operation for one adapter. */
function operationServices(services: DeliveryServices, adapter: HostAdapter): HostServices {
  const { store, write, read, host, caller } = services;

  /** Ask the host for a saved repository with the grant of that repository. */
  function confirm(saved: RepositoryBinding) {
    return confirmRepository(host, saved, caller(saved));
  }

  return {
    store,
    adapter,
    confirm,
    write,
    read,
  };
}

/**
 * Judge the route each time before the current facts for the approval are resolved.
 * A route that cannot carry the write denies the approval, and the delivery keeps the reason apart
 * from the one of a failed dispatch.
 */
function judgedWrite<Reason extends string>({
  write,
  delivery,
}: DeliveryCall<Reason>): HostServices["write"] {
  const { withheld, services } = write;

  /** Keep the reason here, because the denial of an approval cannot name it. */
  function denyApproval(reason: Reason) {
    delivery.withheld = reason;

    return Effect.fail(
      new AccessDenied({
        reason: "route",
      }),
    );
  }

  return Effect.gen(
    /** Require a route that can carry the write, then resolve the facts. */
    function* resolve() {
      const reason = withheld();

      if (reason !== undefined) {
        return yield* denyApproval(reason);
      }

      return yield* services.write;
    },
  );
}

/**
 * Tell a call when the store holds the operation of its write.
 * @param store Durable store of the call.
 * @param noteStored Runs each time a reservation returns a ticket. A conflict does not run it.
 * @returns The same store with the noted reservation.
 */
function notingStore(store: HostStore, noteStored: () => void): HostStore {
  /** Pass the answer of the reservation on after the note. */
  function note(reserved: Ticket | HostConflict) {
    // A conflict names the stored write of another command.
    if (!("conflict" in reserved)) {
      noteStored();
    }

    return reserved;
  }

  /** Reserve in the store, and note the operation. */
  function reserveOperation(...asked: Parameters<HostStore["reserveOperation"]>) {
    return store.reserveOperation(...asked).pipe(Effect.map(note));
  }

  return {
    ...store,
    reserveOperation,
  };
}

/** Keep the two facts that only the host operation can tell a delivery. */
type OperationFacts = Pick<
  Delivery<string>,
  /** Say whether the store holds an operation for the write. */
  | "stored"
  /** Say whether the approval could not be confirmed in time. */
  | "unconfirmed"
>;

/** Supply the services of the host operation that note a fact for the delivery. */
type NotingServices = Required<
  Pick<
    HostServices,
    /** Note a stored operation. */
    | "store"
    /** Note an approval that nothing confirmed. */
    | "noteUnconfirmed"
  >
>;

/**
 * Let the host operation note its two facts in a delivery.
 * @param store Durable store of the call.
 * @param delivery Receives the facts while the operation runs.
 * @returns The store and the note for the services of the host operation.
 */
export function notingServices(store: HostStore, delivery: OperationFacts): NotingServices {
  /** Remember that an operation is stored. */
  function noteStored() {
    delivery.stored = true;
  }

  /** Remember that nothing confirmed the approval in time. */
  function noteUnconfirmed() {
    delivery.unconfirmed = true;
  }

  return {
    store: notingStore(store, noteStored),
    noteUnconfirmed: Effect.sync(noteUnconfirmed),
  };
}

/** Supply the services of the call that may write. Each of them notes what the call must report. */
function writingServices<Reason extends string>(call: DeliveryCall<Reason>): HostServices {
  const { write, delivery } = call;

  return {
    ...operationServices(write.services, writingAdapter(call)),
    ...notingServices(write.services.store, delivery),
    // The lookup of an earlier operation comes before the approval, so an earlier write keeps its
    // outcome. A check before the lookup would report a write that was sent as refused.
    write: judgedWrite(call),
  };
}

/** List every failure that ends a call although its write may have been sent. */
type RecoveryFailure = Exclude<
  HostFailure,
  /**
   * A refusal only stops the look for the effect, so the outcome stays open. The operation returns
   * one only to a caller who may still read both repositories.
   */
  RepositoryRefusal
>;

/**
 * Look for the effect of a write whose outcome is open. It sends nothing. A caller who lost access
 * during the look receives the denial and not the open outcome.
 */
function recoverWrite(
  write: HostWrite<string>,
  command: HostCommand,
  open: HostOutcome,
): Effect.Effect<HostOutcome, RecoveryFailure, SqlClient.SqlClient> {
  /** Keep the open outcome, because a write may have been sent whatever stops the look for it. */
  function keepOpen() {
    return Effect.succeed(open);
  }

  // The return type names no refusal, so a new one does not compile until it is listed here. A
  // `HostDenied` is left out on purpose, because it can report that the read access has ended.
  return reconcileHostOperation(
    command,
    operationServices(write.services, recoveringAdapter(write)),
  ).pipe(
    Effect.catchTag(
      [
        "ReferenceRejected",
        "AccessDenied",
        "BindingFailure",
        "SecretFailure",
        "RepositoryDenied",
        "RepositoryFailure",
        "HostBudgetRefused",
      ],
      keepOpen,
    ),
  );
}

/** Write once, or look for the effect of an earlier write whose outcome is open. */
function runWrite<Reason extends string>(
  call: DeliveryCall<Reason>,
  command: HostCommand,
): Effect.Effect<HostOutcome, HostFailure, SqlClient.SqlClient> {
  return Effect.gen(
    /** Run the operation, and recover only an open outcome. */
    function* run() {
      const outcome = yield* runHostOperation(command, writingServices(call));

      if (outcome.result !== "uncertain") {
        return outcome;
      }

      return yield* recoverWrite(call.write, command, outcome);
    },
  );
}

/** Detect a denial of the approval from before the write started. */
function endsBeforeWrite({ reason }: HostDenied, { answer }: WriteProgress) {
  // A write that has started can have an effect, so the call must not end as if it sent nothing.
  return reason === "approval" && answer === null;
}

/** Read the reason if the route denied the approval, and null for any other denial. */
function ownReason<Reason extends string>(
  { withheld, progress }: Delivery<Reason>,
  denied: HostDenied,
): Delivery<Reason>["withheld"] {
  return endsBeforeWrite(denied, progress) ? withheld : null;
}

/** Turn a denial that the route caused into a withheld end, and keep any other denial. */
function explainDenial<Reason extends string>(
  delivery: Delivery<Reason>,
  denied: HostDenied,
): Effect.Effect<DeliveryEnd<Reason>, HostDenied> {
  const reason = ownReason(delivery, denied);

  if (reason === null) {
    return Effect.fail(denied);
  }

  return Effect.succeed({
    kind: "withheld",
    reason,
    stored: delivery.stored,
  });
}

/** Detect a write that the route stopped before it started. */
function stoppedByRoute({ withheld, progress }: Delivery<string>) {
  return withheld !== null && progress.answer === null;
}

/**
 * Name the reason for a write that did not start. A denied or an incomplete last check reaches the
 * sender as a missing approval, so the reasons that name its cause come before the refusal.
 * @param facts What the call learned. The caller handles the answer of its host first.
 * @returns The ended decision, else the unconfirmed approval, else the refusal of the check.
 */
export function unsentReason<Reason extends string>({
  withheld,
  unconfirmed,
  refusal,
}: UnsentFacts<Reason>):
  /** The route or a check gave this reason. */
  | Reason
  /** The approval could not be confirmed in time before the write, and nothing was sent. */
  | "unconfirmed"
  /** The call saw no reason. */
  | null {
  if (withheld !== null) {
    return withheld;
  }

  return unconfirmed ? "unconfirmed" : refusal;
}

/** Name the reason for a write without an effect. The answer of the host comes first. */
function seenReason<Reason extends string>(
  delivery: Delivery<Reason>,
): SettledEnd<Reason>["reason"] {
  const { answer } = delivery.progress;

  return answer === "rejected" ? answer : unsentReason(delivery);
}

/** Run a write, and withhold it like a malformed request if its route cannot carry it. */
function runRoutedWrite<Reason extends string>(
  call: DeliveryCall<Reason>,
  command: HostCommand,
): Effect.Effect<DeliveryEnd<Reason>, HostFailure, SqlClient.SqlClient> {
  const { delivery } = call;

  /** Add the reason that this call saw to the outcome. */
  function settle(outcome: HostOutcome): DeliveryEnd<Reason> {
    return {
      kind: "settled",
      outcome,
      reason: seenReason(delivery),
      endedByRoute: stoppedByRoute(delivery),
    };
  }

  /** Look for the reason that the route gave. */
  function explain(denied: HostDenied) {
    return explainDenial(delivery, denied);
  }

  return runWrite(call, command).pipe(Effect.map(settle), Effect.catchTag("HostDenied", explain));
}

/**
 * Deliver one approved write, or return what is known about an earlier attempt.
 * It sends at most one write for an operation and never repeats a write without an answer.
 *
 * A route that cannot carry the write from the start leaves no operation in the store, only an audit
 * entry that names the write, and the approval stays usable. A decision that is withdrawn after the
 * reservation leaves the stored operation, and the end says so. Before the mark the operation stays
 * "recorded", and after it the operation is settled as "absent". An earlier write keeps its outcome,
 * because its operation is found before the route is judged.
 * @param write Planned write with its route and its trusted services.
 * @param authority Terms and grant of the approval.
 * @returns The outcome of the operation, or the reason why no route carries the write.
 */
export function deliverWrite<Reason extends string>(
  write: HostWrite<Reason>,
  authority: Pick<
    HostCommand,
    /** Supply the terms of the approval. */
    | "scope"
    /** Supply the operation ID that the consumed approval created. */
    | "grant"
  >,
): Effect.Effect<DeliveryEnd<Reason>, HostFailure, SqlClient.SqlClient> {
  const { intent, payload } = write;

  const { scope, grant } = authority;

  const command: HostCommand = {
    intent,
    scope,
    grant,
    payload,
  };

  return Effect.gen(
    /** Start each run with nothing learned, because the same effect can run more than once. */
    function* deliver() {
      const call: DeliveryCall<Reason> = {
        write,
        delivery: {
          stored: false,
          withheld: null,
          unconfirmed: false,
          refusal: null,
          progress: {
            answer: null,
          },
        },
      };

      return yield* runRoutedWrite(call, command);
    },
  );
}

/** Validate an operation ID for a receipt. */
const decodeOperationId = S.decodeUnknownResult(OperationId);

/**
 * State in a receipt that an operation is stored.
 * @param stored Whether an operation is stored although the reason of a decision ended the call.
 * @returns The field of the receipt, or no field, because a receipt never denies an operation.
 */
export function storedFact(stored: boolean): StoredFact {
  if (!stored) {
    return {};
  }

  return {
    stored,
  };
}

/**
 * Describe the part of a receipt that the stored outcome decides.
 * @param end End of a delivery whose operation has an outcome.
 * @returns The result with the receipt of an effect, or with the reason for a refusal.
 */
export function settledFacts<Reason extends string>({
  outcome,
  reason,
  endedByRoute,
}: SettledEnd<Reason>): SettledFacts<Reason> {
  if (outcome.result === "observed") {
    return {
      result: "published",
      reason: null,
      // The store has validated the ID already, so another form is a defect.
      operationId: Result.getOrThrow(decodeOperationId(outcome.operationId)),
      effect: outcome.receipt,
    };
  }

  if (outcome.result === "absent") {
    return {
      result: "refused",
      reason,
      operationId: null,
      effect: null,
      ...storedFact(endedByRoute),
    };
  }

  return {
    result: "uncertain",
    reason: null,
    operationId: null,
    effect: null,
  };
}

/**
 * Return the receipt of a write that no route carries, and store it first if its operation is
 * stored.
 *
 * A merge, a start and a push need no such second check of the reads. They store no receipt here,
 * and the mark checks the reads directly before the route. Their receipt adds only the reason and
 * `stored` to what the caller sent.
 * @param intent Write whose source and destination the caller must be able to read.
 * @param services Trusted services with the read check of the caller.
 * @param stored Whether an operation is stored for the write.
 * @param receipt Receipt of the refusal.
 * @param record Stores the receipt. It commits before it returns.
 * @returns The same receipt.
 */
export function keepWithheld<Receipt>(
  intent: HostIntent,
  services: DeliveryServices,
  stored: boolean,
  receipt: Receipt,
  record: (receipt: Receipt) => Effect.Effect<
    void,
    /** The database fails, so nothing is known to be committed. */
    | SqlError
    /** The step runs inside a transaction or on a restored copy. */
    | Blocked,
    SqlClient.SqlClient
  >,
): Effect.Effect<
  Receipt,
  /** The caller may not read the source or the destination now. */
  | HostDenied
  /** The database fails, so the receipt or the denial may not be stored. */
  | SqlError
  /** The store cannot be used here. */
  | Blocked,
  SqlClient.SqlClient
> {
  return Effect.gen(
    /** Check the access, then store the receipt. */
    function* keep() {
      // Without an operation there is nothing to store, so the call can be repeated as it is.
      if (!stored) {
        return receipt;
      }

      // The denial of the approval returns without a check of the access.
      yield* requireResultReads(intent, services);

      yield* record(receipt);

      return receipt;
    },
  );
}

/** Require that the caller may read the source and the destination now. */
function requireReads(intent: HostIntent, services: DeliveryServices) {
  return checkReads(intent, boundRepositories(intent), services);
}

/**
 * Run a check between two checks of the read access, and withhold also a failure.
 * @param intent Write whose source and destination the caller must be able to read.
 * @param services Trusted services with the read check of the caller.
 * @param inspect Check that asks the host. It starts only after the first check of the access.
 * @returns The result or the failure of the check, or the denial of the access.
 */
export function inspectBetweenReads<A, E>(
  intent: HostIntent,
  services: DeliveryServices,
  inspect: Effect.Effect<A, E>,
): Effect.Effect<
  A,
  /** The check failed, and the caller may still read both repositories. */
  | E
  /** The caller may not read the source or the destination now. */
  | AccessDenied
> {
  return Effect.gen(
    /** Keep a failure as a value until the access is checked again. */
    function* inspectWithAccess() {
      yield* requireReads(intent, services);

      const inspected = yield* Effect.result(inspect);

      // The caller can lose access while the host answers, so a failure is withheld as well.
      yield* requireReads(intent, services);

      return yield* Effect.fromResult(inspected);
    },
  );
}
