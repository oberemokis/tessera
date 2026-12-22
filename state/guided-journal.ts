import { randomUUID } from "node:crypto";
import { Effect, type Result, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { Blocked, type Key, type Run } from "../core/guided.ts";
import { replaySequential } from "../core/sequential.ts";
import { decodeEvent, decodeHistory, DomainEvent } from "../core/vocabulary.ts";
import type { Approval } from "../policies/approval.ts";

/** The approval scope identifies the parties, action, target, policy, expiration, and candidate. */
type Scope = Approval["scope"];

/** Refuse to append events after the run disappears. */
function missingRun() {
  return new Blocked({
    reason: "Stale",
  });
}

/** Reject a journal that cannot prove the locked run version. */
function invalidHistory() {
  return new Blocked({
    reason: "Invalid",
  });
}

/** Lock the run before reading the workflow cursor or appending events. */
export const lockRun = Effect.fn(function* (key: Key) {
  const sql = yield* SqlClient.SqlClient;

  const [run] = yield* sql<{
    /** Callers receive the locked run's version as the expected journal event count. */
    version: number;
  }>`select version from tessera_runs
 where project_id=${key.projectId} and run_id=${key.runId} for update`;
  if (!run) {
    return yield* missingRun();
  }

  const rows = yield* sql<{
    /** Each journal row supplies an event of unknown type for decoding. */
    event: unknown;
  }>`select event from tessera_journal
 where project_id=${key.projectId} and run_id=${key.runId} order by sequence`;

  /** Extract the raw event from this journal row for history decoding. */
  function rawJournalEvent(row: NonNullable<typeof rows>[number]) {
    return row.event;
  }

  /** Decode raw journal events in stored order. */
  function journalEvents() {
    return rows.map(rawJournalEvent);
  }

  const history = yield* Effect.fromResult(decodeHistory(journalEvents()));

  /** Flag events whose sequence differs from their one-based position or whose run ID differs. */
  function hasWrongSequenceOrRun(event: NonNullable<typeof history>[number], i: number) {
    return event.sequence !== i + 1 || event.runId !== key.runId;
  }

  /** Reject a sequence gap or a row belonging to a different run. */
  function hasDiscontinuousHistory() {
    return history.some(hasWrongSequenceOrRun);
  }

  /** The event count, one-based sequence, or run ID differs from its expected value. */
  const hasInconsistentRunHistory = () =>
    history.length !== run.version || hasDiscontinuousHistory();

  if (hasInconsistentRunHistory()) {
    return yield* invalidHistory();
  }

  // Sequence numbers belong to the run; replay only this execution.

  /** Test whether this event belongs to the requested execution. */
  function matchesExecutionId(event: NonNullable<typeof history>[number]) {
    return event.executionId === key.executionId;
  }

  /** Separate the requested execution's first event from its later events in journal order. */
  function selectExecutionEvents() {
    return history.filter(matchesExecutionId);
  }

  const [start, ...rest] = selectExecutionEvents();
  if (start?._tag !== "ExecutionStarted") {
    return yield* invalidHistory();
  }

  const events = [start, ...rest] as const;

  yield* Effect.fromResult(replaySequential(events));

  return {
    events,
    start,
    version: run.version,
  };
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

/** Bind each journal fact to the same attempt as its start event. */
function workIdentity({ stageId, attemptId, operationId }: Run["start"]) {
  return {
    stageId,
    attemptId,
    operationId,
  };
}

/** Preserve the approved inputs so replay can check the original scope. */
function requestedFact(
  work: ReturnType<typeof workIdentity>,
  approvalId: Scope["approvalId"],
  candidate: Scope["candidate"],
  inputDigest: Scope["inputDigest"],
  action: Scope["action"],
  policy: Scope["policy"],
  target: Scope["target"],
) {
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
}

/** A grant refers to the pending request by its approval identity. */
function grantedFact(approvalId: Scope["approvalId"]) {
  return {
    _tag: "ApprovalGranted",
    approvalId,
  };
}

/** Link the evidence to the exact candidate whose execution was approved. */
function succeededFact(
  work: ReturnType<typeof workIdentity>,
  approvalId: Scope["approvalId"],
  candidate: Scope["candidate"],
  evidence: string,
) {
  return {
    _tag: "ExecutionSucceeded",
    ...work,
    approvalId,
    candidate,
    evidence,
  };
}

/** Keep the terminal reason available to sequential replay. */
function failedFact(reason: string) {
  return {
    _tag: "ExecutionFailed",
    reason,
  };
}

/** Record cancellation separately from failed execution. */
function cancelledFact() {
  return {
    _tag: "ExecutionCancelled",
    reason: "cancelled",
  };
}

/** Return approval or execution outcome details for current progress, otherwise return undefined. */
function fact(run: Run, scope: Scope) {
  const { progress, start } = run;

  const work = workIdentity(start);

  const { approvalId, candidate, inputDigest, action, policy, target } = scope;

  switch (progress._tag) {
    case "waiting":
      return requestedFact(work, approvalId, candidate, inputDigest, action, policy, target);
    case "ready":
      return grantedFact(approvalId);
    case "succeeded":
      return succeededFact(work, approvalId, candidate, progress.evidence);
    case "failed":
      return failedFact(progress.reason);
    case "cancelled":
      return cancelledFact();
    default:
      return undefined;
  }
}

/** Attribute only a grant to the approver; every other fact belongs to the run actor. */
function journalEntry(
  data: NonNullable<ReturnType<typeof fact>>,
  scope: Scope,
  runId: string,
  executionId: string,
  sequence: number,
) {
  const actorId = data._tag === "ApprovalGranted" ? scope.approverId : scope.actorId;

  const eventId = `EVENT-${randomUUID()}`;

  return decodeEvent({
    ...data,
    schemaVersion: 1,
    actorId,
    runId,
    executionId,
    sequence,
    eventId,
  });
}

/** Write the validated event and its projections under the caller's run lock and transaction. */
function* appendEntry(
  projectId: string,
  event: typeof DomainEvent.Type,
  status: Result.Result.Success<ReturnType<typeof replaySequential>>,
) {
  const { runId, executionId, sequence, eventId } = event;

  const sql = yield* SqlClient.SqlClient;

  yield* sql`insert into tessera_journal(project_id,run_id,execution_id,sequence,event_id,event)
 values(${projectId},${runId},${executionId},${sequence},${eventId},${JSON.stringify(event)}::jsonb)`;

  yield* sql`insert into tessera_outbox(event_id) values(${eventId})`;

  yield* sql`update tessera_runs set version=${sequence} where project_id=${projectId} and run_id=${runId}`;

  yield* sql`update tessera_executions set status=${status}
 where project_id=${projectId} and run_id=${runId} and execution_id=${executionId}`;
}

/** Publish gate and terminal facts to the existing journal, projection and outbox atomically. */
export const publish = Effect.fn(function* (
  run: Run,
  previous:
    /** Callers supply prior progress to suppress approval grants when paused runs become ready. */
    | Run["progress"]
    /** Callers indicate that no previous run progress is available. */
    | undefined,
) {
  const { projectId, runId, executionId } = run.ticket;

  const { events, version } = yield* lockRun(run.ticket);

  const scope = yield* scopeFor(run);

  const data = fact(run, scope);

  if (!data) {
    return events.at(-1)?.sequence ?? events[0].sequence;
  }

  /** Identify a return to the ready state without a new approval. */
  function resumingPausedRun() {
    return previous?._tag === "paused" && run.progress._tag === "ready";
  }

  // Resuming a paused run reuses its grant; a new approval event would misstate the audit trail.
  if (resumingPausedRun()) {
    return events.at(-1)?.sequence ?? events[0].sequence;
  }

  const sequence = version + 1;

  const event = yield* Effect.fromResult(journalEntry(data, scope, runId, executionId, sequence));

  const status = yield* Effect.fromResult(replaySequential([...events, event]));

  yield* appendEntry(projectId, event, status);

  return sequence;
});
