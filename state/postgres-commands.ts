import { randomUUID } from "node:crypto";
import { Data, Effect, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { Ticket } from "../core/guided.ts";
import { type Command, DomainEvent } from "../core/vocabulary.ts";
import type { Approval } from "../policies/approval.ts";

type Identity = Pick<typeof Command.Type, "projectId" | "actorId" | "requestId">;

type Action = "start" | "approve" | "reject" | "pause" | "resume" | "cancel";

/** The key already belongs to a different command or payload. */
export class RequestConflict extends Data.TaggedError("RequestConflict") {}

/** Serialize all writers, including the first use of a key before either receipt exists. */
export const lockRequest = Effect.fn(function* ({ projectId, actorId, requestId }: Identity) {
  const sql = yield* SqlClient.SqlClient;
  const key = JSON.stringify([projectId, actorId, requestId]);

  yield* sql`select pg_advisory_xact_lock(hashtextextended(${key},0))`;
});

/** A direct journal start cannot reuse the key of a control or approval command. */
export const checkClientKey = Effect.fn(function* ({ projectId, actorId, requestId }: Identity) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`select 1 from tessera_client_commands
 where project_id=${projectId} and actor_id=${actorId} and request_id=${requestId}`;

  if (rows.length) return yield* new RequestConflict();
});

/** Record a client denial against the authenticated session, never claimed authority. */
export const denyCommand = Effect.fn(function* (
  caller: { projectId: string; actorId: string },
  requestId: Identity["requestId"],
  event: Action,
  reason: string,
  scope?: Approval["scope"],
) {
  const sql = yield* SqlClient.SqlClient;
  const { projectId, actorId } = caller;
  const local = scope?.projectId === projectId ? scope : undefined;

  yield* sql`insert into tessera_audit(project_id,request_id,actor_id,approval_id,action,target,policy,event,result,reason)
 values(${projectId},${requestId},${actorId},${local?.approvalId ?? null},${"execution." + event},
 ${local?.target ?? "redacted"},${local?.policy ?? "redacted"},${event},'denied',${reason})`;

  return false as const;
});

/** Record a command grant or the right to see a prior outcome or conflict. */
export const auditCommandGrant = Effect.fn(function* (
  { projectId, actorId, requestId }: Identity,
  action: Action,
  { approvalId, target, policy }: Approval["scope"],
  startOperation: string,
  disclosure?: "replay" | "conflict",
) {
  const sql = yield* SqlClient.SqlClient;
  const event = disclosure ?? action;

  // A start owns the outer operation. Later commands may have a consumed approval intent.
  yield* sql`insert into tessera_audit(
 project_id,request_id,actor_id,approval_id,action,target,policy,event,result,reason,operation_id)
 values(${projectId},${requestId},${actorId},${approvalId},${"execution." + action},
 ${target},${policy},${event},'allowed','allow',
 coalesce((select operation_id from tessera_intents
 where project_id=${projectId} and approval_id=${approvalId} and ${action} <> 'start'),${startOperation}))`;
});

/** Reads have no command key. Give each decision an independent, project-scoped audit ID. */
export const auditRead = Effect.fn(function* (
  caller: { projectId: string; actorId: string },
  operation: "status" | "plan" | "configuration" | "artifact" | "progress",
  target: string,
  reason: "allow" | "forbidden" | "unavailable",
) {
  const sql = yield* SqlClient.SqlClient;
  const { projectId, actorId } = caller;
  const requestId = `REQUEST-${randomUUID()}`;
  const allowed = reason === "allow";

  yield* sql`insert into tessera_audit(project_id,request_id,actor_id,action,target,policy,event,result,reason)
 values(${projectId},${requestId},${actorId},${"read." + operation},${allowed ? target : "redacted"},
 ${allowed ? "client-v1" : "redacted"},'read',${allowed ? "allowed" : "denied"},${reason})`;
});

/** A journal start has no public receipt, but its original scope still protects the key. */
export type Previous =
  | { source: "journal"; command: unknown; guided: boolean }
  | { source: "client"; command: unknown; ticket: Ticket; identical: boolean; denied: boolean };

const journalStart = Effect.fn(function* ({ projectId, actorId, requestId }: Identity) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ event: unknown; guided: boolean }>`
    select j.event, g.digest is not null as guided
    from tessera_receipts r join tessera_journal j using(event_id,project_id)
    left join tessera_guided g using(project_id,run_id,execution_id)
    where r.project_id=${projectId} and r.actor_id=${actorId} and r.request_id=${requestId}`;
  if (!row) return undefined;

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

  return { source: "journal", command, guided: row.guided } satisfies Previous;
});

const priorCommand = Effect.fn(function* (
  { projectId, actorId, requestId }: Identity,
  digest: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const [prior] = yield* sql<{
    digest: string;
    command: unknown;
    ticket: unknown;
    denied: boolean;
  }>`select digest,command,ticket,denied from tessera_client_commands
 where project_id=${projectId} and actor_id=${actorId} and request_id=${requestId}`;

  if (!prior) return yield* journalStart({ projectId, actorId, requestId });

  const ticket = yield* S.decodeUnknownEffect(Ticket, { onExcessProperty: "error" })(prior.ticket);

  return {
    source: "client",
    command: prior.command,
    identical: prior.digest === digest,
    denied: prior.denied,
    ticket,
  } satisfies Previous;
});

type Outcome = { ticket: Ticket; denied: boolean };
type Conflict = { conflict: "request" | "version" };
type Decision = Outcome | Conflict | undefined;

const remember = Effect.fn(function* (input: Identity, digest: string, outcome: Outcome) {
  const sql = yield* SqlClient.SqlClient;
  const { projectId, actorId, requestId } = input;
  const { ticket, denied } = outcome;

  yield* sql`insert into tessera_client_commands(
 project_id,actor_id,request_id,digest,run_id,execution_id,command,ticket,denied)
 values(${projectId},${actorId},${requestId},${digest},${ticket.runId},${ticket.executionId},
 ${JSON.stringify(input)}::jsonb,${JSON.stringify(ticket)}::jsonb,${denied})`;
});

type Transaction<A, E> = Effect.Effect<A, E, SqlClient.SqlClient>;

type Submission<A, R, E> = {
  authorize: Transaction<boolean, A>;
  replay: (prior: Previous) => Transaction<boolean, R>;
  execute: Transaction<Decision, E>;
};

const issueReceipt = Effect.fn(function* <E>(
  input: Identity,
  digest: string,
  execute: Transaction<Decision, E>,
) {
  const outcome = yield* execute;
  if (!outcome || "conflict" in outcome) return outcome;

  yield* remember(input, digest, outcome);

  return outcome.denied ? undefined : outcome.ticket;
});

const perform = Effect.fn(function* <A, R, E>(
  input: Identity,
  digest: string,
  command: Submission<A, R, E>,
) {
  yield* lockRequest(input);

  // Permission may have changed while waiting for a competing writer.
  if (!(yield* command.authorize)) return undefined;

  const prior = yield* priorCommand(input, digest);
  if (!prior) return yield* issueReceipt(input, digest, command.execute);

  // Even a conflict reveals a prior operation. First authorize the original action and target.
  if (!(yield* command.replay(prior))) return undefined;
  if (prior.source === "journal" || !prior.identical) return { conflict: "request" } as const;

  return prior.denied ? undefined : prior.ticket;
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
