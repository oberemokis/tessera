import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { HostIntent, HostReceipt, Ticket } from "../core/host-operation.ts";

/** Name the step that decides about an attempt. */
export type AttemptStep =
  /** Mark that a request is about to be sent. */
  | "dispatch"
  /** Store the outcome of a request. */
  | "settle"
  /** Check a marked request again. */
  | "confirm";

/** Describe one decision about an attempt with the only fields that the audit trail may show. */
type AttemptEntry = {
  /** Supply the ticket that the participant held. It names the operation and its command. */
  readonly held: Ticket;

  /** Supply the write that the operation stores. */
  readonly stored:
    /** The operation exists, whether or not the ticket is current. */
    | HostIntent
    /** No operation is stored under the command of the ticket. */
    | undefined;

  /** Name the step that was decided. */
  readonly step: AttemptStep;

  /** Name the decision. */
  readonly result:
    /** The request may be sent. */
    | "accepted"
    /** The stored outcome names one effect. */
    | "observed"
    /** The stored outcome says that there is no effect. */
    | "absent"
    /** The ticket lost its place. */
    | "denied";
};

/** Name what the write does and where, or withhold both if nothing stored says it. */
function shownWrite(stored: AttemptEntry["stored"]) {
  if (!stored) {
    return {
      action: "redacted",
      target: "redacted",
    };
  }

  return {
    action: stored.action,
    target: stored.destination.alias,
  };
}

/** Number the attempt that a step is about. */
function attemptNumber({ fence }: Ticket, step: AttemptStep) {
  // A mark creates the next version, and its request carries the number of that version.
  return step === "dispatch" ? fence + 1 : fence;
}

/** Name the attempt, and say whether its ticket lost its place. */
function attemptReason({ held, step, result }: AttemptEntry) {
  const attempt = `attempt ${attemptNumber(held, step)}`;

  return result === "denied" ? `stale ${attempt}` : attempt;
}

/** Add one decision to the audit trail, in the transaction of the step that decides. */
const insertAttempt = Effect.fn(function* (entry: AttemptEntry) {
  const sql = yield* SqlClient.SqlClient;

  const { held, stored, step, result } = entry;

  const { projectId, requestId, actorId, operationId } = held;

  const { action, target } = shownWrite(stored);

  // The policy is withheld, because the decision about an attempt does not verify it.
  yield* sql`insert into tessera_audit(
    project_id,request_id,actor_id,action,target,policy,event,result,reason,operation_id)
    values(${projectId},${requestId},${actorId},${action},${target},'redacted',${step},
    ${result},${attemptReason(entry)},${operationId})`;
});

/**
 * Record an accepted mark, whether it is the first one or a repeated one.
 * @param held Ticket from before the mark.
 * @param stored Write that the operation stores.
 */
export function recordMark(held: Ticket, stored: HostIntent) {
  return insertAttempt({
    held,
    stored,
    step: "dispatch",
    result: "accepted",
  });
}

/**
 * Record an accepted settlement without the identity of its effect.
 * @param held Ticket of the request that the outcome ends.
 * @param stored Write that the operation stores.
 * @param outcome Outcome that was stored.
 */
export function recordSettlement(
  held: Ticket,
  stored: HostIntent,
  outcome:
    /** One effect belongs to the operation. */
    | HostReceipt
    /** No earlier request had an effect, and none can have one later. */
    | "absent",
) {
  return insertAttempt({
    held,
    stored,
    step: "settle",
    result: outcome === "absent" ? "absent" : "observed",
  });
}

/**
 * Record a step whose ticket is no longer current or has no open request that the step needs.
 * @param held Ticket that lost its place. A stale mark gets the number it would have received.
 * @param stored Write that the operation stores, or nothing without a stored operation.
 * @param step Step that was refused.
 */
export function recordStale(held: Ticket, stored: AttemptEntry["stored"], step: AttemptStep) {
  return insertAttempt({
    held,
    stored,
    step,
    result: "denied",
  });
}
