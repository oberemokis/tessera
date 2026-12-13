import { randomUUID } from "node:crypto";
import { Effect, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { Blocked, type Key, type Run } from "../core/guided.ts";
import { replaySequential } from "../core/sequential.ts";
import { decodeEvent, decodeHistory, DomainEvent } from "../core/vocabulary.ts";
import type { Approval } from "../policies/approval.ts";

type Scope = Approval["scope"];

/** Lock the run before reading the workflow cursor or appending events. */
export const lockRun = Effect.fn(function* (key: Key) {
  const sql = yield* SqlClient.SqlClient;
  const [run] = yield* sql<{ version: number }>`select version from tessera_runs
 where project_id=${key.projectId} and run_id=${key.runId} for update`;
  if (!run) return yield* new Blocked({ reason: "Stale" });

  const rows = yield* sql<{ event: unknown }>`select event from tessera_journal
 where project_id=${key.projectId} and run_id=${key.runId} order by sequence`;
  const history = yield* Effect.fromResult(decodeHistory(rows.map((row) => row.event)));
  if (
    history.length !== run.version ||
    history.some((event, i) => event.sequence !== i + 1 || event.runId !== key.runId)
  )
    return yield* new Blocked({ reason: "Invalid" });

  // Sequence numbers belong to the run; replay only this execution.
  const [start, ...rest] = history.filter((event) => event.executionId === key.executionId);
  if (start?._tag !== "ExecutionStarted") return yield* new Blocked({ reason: "Invalid" });

  const events = [start, ...rest] as const;
  yield* Effect.fromResult(replaySequential(events));

  return { events, start, version: run.version };
});

/** Bind approval to the plan, route, base, check list and original identities. */
export const scopeFor = Effect.fn(function* (run: Run) {
  const { start, definition, ticket } = run;
  const { approverId, policy, expiresAt, command } = definition;
  const { projectId, requestId, actorId } = command;
  const approvalId = yield* S.decodeUnknownEffect(DomainEvent.members[1].fields.approvalId)(
    `APPROVAL-${start.eventId}`,
  );

  return {
    projectId,
    requestId,
    actorId,
    approverId,
    approvalId,
    policy,
    expiresAt,
    action: "repository.write",
    target: start.executionId,
    stageId: start.stageId,
    environment: "local",
    inputDigest: ticket.digest,
    candidate: ticket.digest,
  } satisfies Scope;
});

function fact(run: Run, scope: Scope) {
  const { progress, start } = run;
  const { stageId, attemptId, operationId } = start;
  const work = { stageId, attemptId, operationId };
  const { approvalId, candidate, inputDigest, action, policy, target } = scope;

  switch (progress._tag) {
    case "waiting":
      return {
        _tag: "ApprovalRequested",
        ...work,
        approvalId,
        candidate,
        inputDigest,
        action,
        policy,
        target,
      };
    case "ready":
      return { _tag: "ApprovalGranted", approvalId };
    case "succeeded":
      return {
        _tag: "ExecutionSucceeded",
        ...work,
        approvalId,
        candidate,
        evidence: progress.evidence,
      };
    case "failed":
      return { _tag: "ExecutionFailed", reason: progress.reason };
    case "cancelled":
      return { _tag: "ExecutionCancelled", reason: "cancelled" };
    default:
      return undefined;
  }
}

/** Publish gate and terminal facts to the existing journal, projection and outbox atomically. */
export const publish = Effect.fn(function* (run: Run, previous: Run["progress"] | undefined) {
  const { projectId, runId, executionId } = run.ticket;
  const { events, version } = yield* lockRun(run.ticket);
  const scope = yield* scopeFor(run);
  const data = fact(run, scope);
  if (!data || (previous?._tag === "paused" && run.progress._tag === "ready"))
    return events.at(-1)?.sequence ?? events[0].sequence;

  const sequence = version + 1;
  const actorId = data._tag === "ApprovalGranted" ? scope.approverId : scope.actorId;
  const eventId = `EVENT-${randomUUID()}`;
  const event = yield* Effect.fromResult(
    decodeEvent({
      ...data,
      schemaVersion: 1,
      actorId,
      runId,
      executionId,
      sequence,
      eventId,
    }),
  );
  const status = yield* Effect.fromResult(replaySequential([...events, event]));

  const sql = yield* SqlClient.SqlClient;
  yield* sql`insert into tessera_journal(project_id,run_id,execution_id,sequence,event_id,event)
 values(${projectId},${runId},${executionId},${sequence},${eventId},${JSON.stringify(event)}::jsonb)`;
  yield* sql`insert into tessera_outbox(event_id) values(${eventId})`;
  yield* sql`update tessera_runs set version=${sequence} where project_id=${projectId} and run_id=${runId}`;
  yield* sql`update tessera_executions set status=${status}
 where project_id=${projectId} and run_id=${runId} and execution_id=${executionId}`;

  return sequence;
});
