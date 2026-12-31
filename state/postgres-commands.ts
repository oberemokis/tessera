import { randomUUID } from "node:crypto";
import { Data, Effect, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { type Key, Ticket } from "../core/guided.ts";
import { type Command, DomainEvent } from "../core/vocabulary.ts";
import type { Approval } from "../policies/approval.ts";

/** Project, actor, and request IDs together identify a command request. */
type Identity = Pick<
  typeof Command.Type,
  /** The project ID separates request keys across projects. */
  | "projectId"
  /** The actor ID separates callers' request keys within a project. */
  | "actorId"
  /** The request ID distinguishes one actor's requests within a project. */
  | "requestId"
>;

/** Commands can start, approve, reject, pause, resume, or cancel execution. */
type Action =
  /** The caller asks to start an execution. */
  | "start"
  /** The caller submits a decision granting approval. */
  | "approve"
  /** The caller submits a decision denying approval. */
  | "reject"
  /** The caller requests a temporary halt to execution. */
  | "pause"
  /** The caller requests continuation of a paused execution. */
  | "resume"
  /** The caller requests cancellation of an execution. */
  | "cancel";

/** The key already belongs to a different command or payload. */
export class RequestConflict extends Data.TaggedError("RequestConflict") {}

/** The same three IDs as plain strings, because a lock needs no checked identifiers. */
type RequestKey = Readonly<Record<keyof Identity, string>>;

/** Serialize all writers, including the first use of a key before either receipt exists. */
export const lockRequest = Effect.fn(function* ({ projectId, actorId, requestId }: RequestKey) {
  const sql = yield* SqlClient.SqlClient;

  const key = JSON.stringify([projectId, actorId, requestId]);

  yield* sql`select pg_advisory_xact_lock(hashtextextended(${key},0))`;
});

/** A direct journal start cannot reuse the key of a control or approval command. */
export const checkClientKey = Effect.fn(function* ({ projectId, actorId, requestId }: Identity) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql`select 1 from tessera_client_commands
 where project_id=${projectId} and actor_id=${actorId} and request_id=${requestId}`;

  if (rows.length) {
    return yield* new RequestConflict();
  }
});

/**
 * Classify a prior command for both the authorization audit and the eventual response.
 * @param prior - A journal start or a client command matched by scoped request key.
 * @returns A conflict, a committed denial or the matching client record carrying its ticket.
 */
export function replayOutcome(prior: Previous) {
  if (prior.source === "journal") {
    return "conflict";
  }

  if (prior.identical !== true) {
    return "conflict";
  }

  return prior.denied ? "revoked" : prior;
}

/**
 * Use the same execution action for grants and denials, even for replay and conflict events.
 * @param action - The original command's operation.
 * @returns The action stored in the audit journal.
 */
function executionAction(action: Action) {
  return "execution." + action;
}

/** Record a client denial against the authenticated session, never claimed authority. */
export const denyCommand = Effect.fn(function* (
  caller: {
    /** The authenticated caller's project determines which approval details the denial audit retains. */
    projectId: string;
    /** The denial audit attributes the request to the authenticated actor. */
    actorId: string;
  },
  requestId: Identity["requestId"],
  event: Action,
  reason: string,
  scope?: Approval["scope"],
) {
  const sql = yield* SqlClient.SqlClient;

  const { projectId, actorId } = caller;

  const local = scope?.projectId === projectId ? scope : undefined;

  yield* sql`insert into tessera_audit(project_id,request_id,actor_id,approval_id,action,target,policy,event,result,reason)
 values(${projectId},${requestId},${actorId},${local?.approvalId ?? null},${executionAction(event)},
 ${local?.target ?? "redacted"},${local?.policy ?? "redacted"},${event},'denied',${reason})`;

  return false as const;
});

/**
 * Record that a session may not start a workflow, or may not see the outcome of its start. The store
 * of host operations records every later refusal and the start itself, so neither belongs here.
 */
export const denyCiStart = Effect.fn(function* (
  caller: {
    /** The audit entry belongs to the project of the authenticated caller. */
    readonly projectId: string;
    /** The audit entry names the authenticated actor. */
    readonly actorId: string;
  },
  requestId: Identity["requestId"],
  reason: string,
) {
  const sql = yield* SqlClient.SqlClient;

  const { projectId, actorId } = caller;

  yield* sql`insert into tessera_audit(project_id,request_id,actor_id,action,target,policy,event,result,reason)
 values(${projectId},${requestId},${actorId},'ci.run','redacted','redacted','start','denied',${reason})`;
});

/**
 * Record that a session may not reply to a native request, or may not see the receipt of its reply.
 * The entry names no decision. The store of decisions records the claim of a reply itself.
 */
export const denyAnswer = Effect.fn(function* (
  caller: {
    /** The audit entry belongs to the project of the authenticated caller. */
    readonly projectId: string;
    /** The audit entry names the authenticated actor. */
    readonly actorId: string;
  },
  requestId: Identity["requestId"],
  reason: string,
) {
  const sql = yield* SqlClient.SqlClient;

  const { projectId, actorId } = caller;

  yield* sql`insert into tessera_audit(project_id,request_id,actor_id,action,target,policy,event,result,reason)
 values(${projectId},${requestId},${actorId},'write.answer','redacted','redacted','answer','denied',${reason})`;
});

/** Name one execution as the target of an audit entry. */
function executionTarget({ runId, executionId }: typeof Key.Encoded) {
  return `${runId}:${executionId}`;
}

/** Name the handoff of one execution together with its grant. */
type Handoff = Key & {
  /** Name the actor who started the run, whose access to its issue counts. */
  readonly actorId: string;

  /** Name the operation that the run was granted. */
  readonly operationId: string;
};

/**
 * Record that a step hands no work to the agent, because the access to the issue of the run ended.
 * Call it outside of any transaction that the refusal rolls back. A step has no request key, so the
 * row gets its own audit ID.
 */
export const denyHandoff = Effect.fn(function* (handoff: Handoff) {
  const sql = yield* SqlClient.SqlClient;

  const { projectId, actorId, operationId } = handoff;

  const requestId = `REQUEST-${randomUUID()}`;

  yield* sql`insert into tessera_audit(
 project_id,request_id,actor_id,action,target,policy,event,result,reason,operation_id)
 values(${projectId},${requestId},${actorId},'execution.handoff',${executionTarget(handoff)},'redacted',
 'handoff','denied','forbidden',${operationId})`;
});

/** Record a command grant or the right to see a prior outcome or conflict. */
export const auditCommandGrant = Effect.fn(function* (
  { projectId, actorId, requestId }: Identity,
  action: Action,
  { approvalId, target, policy }: Approval["scope"],
  startOperation: string,
  disclosure?:
    /** The audit records permission to disclose a previous command's outcome. */
    | "replay"
    /** The audit records permission to disclose a conflict with a prior request or the version. */
    | "conflict"
    /** The audit records permission to disclose a conflict about the issue of the run. */
    | "source",
) {
  const sql = yield* SqlClient.SqlClient;

  const event = disclosure ?? action;

  // A start owns the outer operation. Later commands may have a consumed approval intent.
  yield* sql`insert into tessera_audit(
 project_id,request_id,actor_id,approval_id,action,target,policy,event,result,reason,operation_id)
 values(${projectId},${requestId},${actorId},${approvalId},${executionAction(action)},
 ${target},${policy},${event},'allowed','allow',
 coalesce((select operation_id from tessera_intents
 where project_id=${projectId} and approval_id=${approvalId} and ${action} <> 'start'),${startOperation}))`;
});

/** Reads have no command key. Give each decision an independent, project-scoped audit ID. */
export const auditRead = Effect.fn(function* (
  caller: {
    /** The caller's project ID scopes the read audit entry. */
    projectId: string;
    /** The actor ID identifies who requested the read. */
    actorId: string;
  },
  operation:
    /** The caller requests the current execution status. */
    | "status"
    /** The caller requests access to an execution plan. */
    | "plan"
    /** The caller requests access to configuration settings. */
    | "configuration"
    /** The caller requests access to an artifact. */
    | "artifact"
    /** The caller asks how far execution has progressed. */
    | "progress"
    /** The caller asks which runs started from an issue. */
    | "issueRuns"
    /** The caller requests the captured issue of an execution. */
    | "runSource"
    /** The caller checks a workflow start without starting it. */
    | "ciPreview"
    /** The caller requests the CI operations of a run. */
    | "ciState"
    /** The caller requests the decisions of the triggers and their evidence. */
    | "triggerState"
    /** The caller asks the triggers to judge one object now. */
    | "triggerRefresh"
    /** The caller lists the pending decisions of an execution. */
    | "pending",
  target: string,
  reason:
    /** The audit records an allowed read with its target and policy. */
    | "allow"
    /** The audit records a permission denial and redacts the target and policy. */
    | "forbidden"
    /** The audit cites unavailability and redacts the denied read's target and policy. */
    | "unavailable",
) {
  const sql = yield* SqlClient.SqlClient;

  const { projectId, actorId } = caller;

  const requestId = `REQUEST-${randomUUID()}`;

  const allowed = reason === "allow";

  yield* sql`insert into tessera_audit(project_id,request_id,actor_id,action,target,policy,event,result,reason)
 values(${projectId},${requestId},${actorId},${"read." + operation},${allowed ? target : "redacted"},
 ${allowed ? "client-v1" : "redacted"},'read',${allowed ? "allowed" : "denied"},${reason})`;
});

/**
 * Record one decision about an import. An entry never holds the name or the size of a file.
 * @param caller Session that asked for the import.
 * @param digest Digest of the stored file. Omit it for a denial, which names no file.
 */
export const auditInputImport = Effect.fn(function* (
  caller: {
    /** The caller's project ID scopes the audit entry. */
    projectId: string;
    /** The actor ID identifies who imports the file. */
    actorId: string;
  },
  digest?: string,
) {
  const sql = yield* SqlClient.SqlClient;

  const { projectId, actorId } = caller;

  // An import has no request key, so the entry gets an audit ID of its own.
  const requestId = `REQUEST-${randomUUID()}`;

  const allowed = digest !== undefined;

  yield* sql`insert into tessera_audit(project_id,request_id,actor_id,action,target,policy,event,result,reason)
 values(${projectId},${requestId},${actorId},'write.importInput',${digest ?? "redacted"},
 ${allowed ? "client-v1" : "redacted"},'write',${allowed ? "allowed" : "denied"},
 ${allowed ? "allow" : "forbidden"})`;
});

/** Name the removal of the captured text of one execution. */
type SourceRemoval = typeof Key.Encoded & {
  /** Name who removes the text. */
  readonly actorId: string;

  /** Name the request key of the removal. */
  readonly requestId: string;
};

/** Say how a permitted request to remove a captured text ended. */
type RemovalEvent =
  /** The request removed the text now. */
  | "write"
  /** The request had removed the text before and receives its first receipt again. */
  | "replay"
  /** Another request removed the text, or the request key removed the text of another execution. */
  | "conflict"
  /** The run does not exist, or it started without an issue. */
  | "absent"
  /** The start named an issue, and its record is missing. */
  | "lost";

/**
 * Record how a permitted removal ended. The entry of a receipt belongs to the transaction that
 * removes the text. The entry of a refusal must outlast the rollback of that removal. The stated
 * reason is free text that can repeat what was removed, so no entry holds it.
 */
export const auditSourceRemoval = Effect.fn(function* (
  removal: SourceRemoval,
  event: RemovalEvent,
) {
  const sql = yield* SqlClient.SqlClient;

  const { projectId, actorId, requestId } = removal;

  yield* sql`insert into tessera_audit(project_id,request_id,actor_id,action,target,policy,event,result,reason)
 values(${projectId},${requestId},${actorId},'write.removeSource',${executionTarget(removal)},
 'client-v1',${event},'allowed','allow')`;
});

/**
 * Record that a session may not remove a captured text, or lost its grant during the removal. Call
 * it outside of the transaction that the refusal rolls back. The entry names neither the run nor
 * the request, so that a guessed run leaves the same trace as a real one.
 */
export const denySourceRemoval = Effect.fn(function* (caller: {
  /** The audit entry belongs to the project of the authenticated caller. */
  readonly projectId: string;
  /** The audit entry names the authenticated actor. */
  readonly actorId: string;
}) {
  const sql = yield* SqlClient.SqlClient;

  const { projectId, actorId } = caller;

  const requestId = `REQUEST-${randomUUID()}`;

  yield* sql`insert into tessera_audit(project_id,request_id,actor_id,action,target,policy,event,result,reason)
 values(${projectId},${requestId},${actorId},'write.removeSource','redacted','redacted','write',
 'denied','forbidden')`;
});

/** A journal start has no public receipt, but its original scope still protects the key. */
export type Previous =
  /** A journal start supplies a reconstructed command and guided status without a ticket. */
  | {
      /** The journal, not a client receipt, supplies this prior start. */
      source: "journal";
      /** The reconstructed command uses the preceding sequence number as its expected version. */
      command: unknown;
      /** The flag indicates whether the execution has a guided digest. */
      guided: boolean;
    }
  /** A client receipt supplies the prior command, ticket, digest match, and denial status. */
  | {
      /** The prior command comes from a stored client receipt. */
      source: "client";
      /** The receipt supplies the original client command without validating its contents. */
      command: unknown;
      /** The receipt supplies a validated ticket for the prior command. */
      ticket: Ticket;
      /** The flag indicates whether the stored and submitted command digests match. */
      identical: boolean;
      /** The flag indicates whether the system denied the prior command. */
      denied: boolean;
    };

/** Reconstruct a journal start, return nothing if absent, and reject malformed events. */
const journalStart = Effect.fn(function* ({ projectId, actorId, requestId }: Identity) {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* sql<{
    /** The journal supplies an unvalidated event for start command reconstruction. */
    event: unknown;
    /** The query reports whether the execution has a non-null guided digest. */
    guided: boolean;
  }>`
    select j.event, g.digest is not null as guided
    from tessera_receipts r join tessera_journal j using(event_id,project_id)
    left join tessera_guided g using(project_id,run_id,execution_id)
    where r.project_id=${projectId} and r.actor_id=${actorId} and r.request_id=${requestId}`;
  if (!row) {
    return undefined;
  }

  const start = yield* S.decodeUnknownEffect(DomainEvent.members[0])(row.event);

  const { schemaVersion, runId, executionId, taskId } = start;

  const command = {
    _tag: "StartExecution",
    schemaVersion,
    projectId,
    actorId: start.actorId,
    requestId,
    runId,
    executionId,
    taskId,
    expectedVersion: start.sequence - 1,
  };

  return {
    source: "journal",
    command,
    guided: row.guided,
  } satisfies Previous;
});

/** Stored command data before the ticket and digest have been checked. */
type ClientRow = {
  /** The stored digest supports comparison with the incoming command's digest. */
  digest: string;

  /** The database returns the original client command without validating its structure. */
  command: unknown;

  /** The stored ticket must pass validation that rejects unexpected properties. */
  ticket: unknown;

  /** The stored flag records whether the system denied the original command. */
  denied: boolean;
};

/** Bind the validated ticket to its original command and the submitted digest comparison. */
function clientRecord(prior: ClientRow, digest: string, ticket: Ticket) {
  return {
    source: "client",
    command: prior.command,
    identical: prior.digest === digest,
    denied: prior.denied,
    ticket,
  } satisfies Previous;
}

/**
 * Find the command that owns a request key, consulting the journal if no client receipt exists.
 * @param input - Project, actor and request ID that form the key.
 * @param digest - Digest of the submitted command, compared with the stored one.
 * @returns The stored command, or undefined for an unused key. An invalid stored ticket fails.
 */
export const priorCommand = Effect.fn(function* (
  { projectId, actorId, requestId }: Identity,
  digest: string,
) {
  const sql = yield* SqlClient.SqlClient;

  const [prior] =
    yield* sql<ClientRow>`select digest,command,ticket,denied from tessera_client_commands
   where project_id=${projectId} and actor_id=${actorId} and request_id=${requestId}`;

  if (!prior) {
    return yield* journalStart({
      projectId,
      actorId,
      requestId,
    });
  }

  const ticket = yield* S.decodeUnknownEffect(Ticket, {
    onExcessProperty: "error",
  })(prior.ticket);

  return clientRecord(prior, digest, ticket);
});

/**
 * Name the exact record of an issue that an approval accepts. A new approval stores both parts or
 * neither. An earlier one can hold a version without a digest.
 */
export type AcceptedContent = {
  /** Name the version of the content on the host of the issue. */
  readonly contentVersion: string;

  /** Name the stored bytes, because another record can carry the same version. */
  readonly sourceDigest: string;
};

/** A command outcome pairs an execution ticket with its denial status and the accepted content. */
type Outcome = {
  /** The ticket identifies the run and execution for the command receipt. */
  ticket: Ticket;
  /** A denial prevents the caller from receiving the stored ticket. */
  denied: boolean;
  /** Name what the command accepts, so that a record replaced later is noticed. */
  accepted:
    /** An approval of a run with an issue accepts its stored record. */
    | AcceptedContent
    /** Every other command, and an approval without an issue, accepts none. */
    | null;
};

/** A conflict signals incompatible request key reuse or a version mismatch. */
type Conflict = {
  /** The conflict reason distinguishes request key collisions from version mismatches. */
  conflict:
    /** A journal start or different client command already uses the request key. */
    | "request"
    /** The conflict concerns the execution version rather than the request key. */
    | "version";
};

/** Command execution can yield a ticket outcome, a conflict, or nothing. */
type Decision =
  /** Execution returns a ticket and denial status for storage. */
  | Outcome
  /** Execution reports a request or version conflict without creating a receipt. */
  | Conflict
  /** Execution returns nothing and creates no client receipt. */
  | undefined;

/** Store the command, digest, ticket, denial status and accepted content under the request key. */
const remember = Effect.fn(function* (input: Identity, digest: string, outcome: Outcome) {
  const sql = yield* SqlClient.SqlClient;

  const { projectId, actorId, requestId } = input;
  const { ticket, denied, accepted } = outcome;

  yield* sql`insert into tessera_client_commands(
 project_id,actor_id,request_id,digest,run_id,execution_id,command,ticket,denied,
 content_version,source_digest)
 values(${projectId},${actorId},${requestId},${digest},${ticket.runId},${ticket.executionId},
 ${JSON.stringify(input)}::jsonb,${JSON.stringify(ticket)}::jsonb,${denied},
 ${accepted?.contentVersion ?? null},${accepted?.sourceDigest ?? null})`;
});

/** Database work requires a SQL client and can return a value or fail. */
type Transaction<A, E> = Effect.Effect<A, E, SqlClient.SqlClient>;

/** Callers supply separate steps for command authorization, replay authorization, and execution. */
type Submission<A, R, E> = {
  /** The authorization step checks current permissions after acquiring the request lock. */
  authorize: Transaction<boolean, A>;

  /** The replay check determines whether callers may learn prior outcomes or conflicts. */
  replay: (prior: Previous) => Transaction<boolean, R>;

  /** The caller supplies execution logic for authorized requests with no prior command. */
  execute: Transaction<Decision, E>;
};

/** Commands without an outcome do not own a new durable receipt. */
type NoReceipt = Exclude<Decision, Outcome>;

/** Execute the command, record ticket outcomes, withhold denied tickets, and return conflicts unchanged. */
const issueReceipt = Effect.fn(function* <E>(
  input: Identity,
  digest: string,
  execute: Transaction<Decision, E>,
) {
  const outcome = yield* execute;

  /** Only an executed command with a ticket can receive a new receipt. */
  function returnsNothingOrConflict(outcome: Decision): outcome is NoReceipt {
    return !outcome || "conflict" in outcome;
  }

  if (returnsNothingOrConflict(outcome)) {
    return outcome;
  }

  yield* remember(input, digest, outcome);

  return outcome.denied ? undefined : outcome.ticket;
});

/** Reject reuse of a request ID without exposing the original ticket. */
function requestConflict(): Conflict {
  return {
    conflict: "request",
  };
}

/** Lock and authorize requests, execute new commands, and separately authorize replays and conflicts. */
const perform = Effect.fn(function* <A, R, E>(
  input: Identity,
  digest: string,
  command: Submission<A, R, E>,
) {
  yield* lockRequest(input);

  // Permission may have changed while waiting for a competing writer.
  if (!(yield* command.authorize)) {
    return undefined;
  }

  const prior = yield* priorCommand(input, digest);
  if (!prior) {
    return yield* issueReceipt(input, digest, command.execute);
  }

  // Even a conflict reveals a prior operation. First authorize the original action and target.
  if (!(yield* command.replay(prior))) {
    return undefined;
  }

  // A custom replay authorizer may allow disclosure without checking the digest or denial.
  const outcome = replayOutcome(prior);
  if (outcome === "conflict") {
    return requestConflict();
  }

  return outcome === "revoked" ? undefined : outcome.ticket;
});

/** Commit the transition and receipt together. A conflict commits only its authorization audit. */
export const submitOnce = Effect.fn(function* <A, R, E>(
  input: Identity,
  digest: string,
  command: Submission<A, R, E>,
) {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(perform(input, digest, command));
});
