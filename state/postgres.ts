import { createHash, randomUUID } from "node:crypto";
import { Data, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { checkClientKey, lockRequest, RequestConflict } from "./postgres-commands.ts";
import { replaySequential } from "../core/sequential.ts";
import { Command, DomainEvent, decodeEvent } from "../core/vocabulary.ts";

import {
  decodeEvidence,
  pinEvidence,
  requireEvidence,
  type Reference,
} from "./postgres-artifacts.ts";

const Start = Command.members[0];
type Start = typeof Start.Type;

const Receipt = Schema.Struct({
  runId: Start.fields.runId,
  executionId: Start.fields.executionId,
  sequence: DomainEvent.members[0].fields.sequence,
  eventId: DomainEvent.members[0].fields.eventId,
});

/** Identity of the committed or replayed journal start. */
export type StartReceipt = typeof Receipt.Type;

type Authorize = (command: Start) => Effect.Effect<unknown>;

class Unauthorized extends Data.TaggedError("Unauthorized") {}
class ExecutionConflict extends Data.TaggedError("ExecutionConflict") {}

function digest(command: Start) {
  // The v1 start command is flat. Ignore JSON property order across clients.
  return createHash("sha256")
    .update(JSON.stringify(command, Object.keys(command).sort()))
    .digest("hex");
}

const nextSequence = Effect.fn(function* (command: Start) {
  const sql = yield* SqlClient.SqlClient;
  const { projectId, runId, executionId, expectedVersion, schemaVersion } = command;

  yield* sql`insert into tessera_runs values(${projectId},${runId},0) on conflict do nothing`;

  const [run] = yield* sql<{ version: number }>`select version from tessera_runs
    where project_id=${projectId} and run_id=${runId} for update`;

  if (!run) return yield* Effect.die("Missing locked run");

  if (run.version !== expectedVersion)
    return yield* Effect.fail({
      _tag: "VersionConflict" as const,
      schemaVersion,
      runId,
      executionId,
      expectedVersion,
      actualVersion: run.version,
    });

  return run.version + 1;
});

function startEvent(command: Start, sequence: number) {
  const { schemaVersion, runId, executionId, actorId, taskId } = command;

  return Effect.fromResult(
    decodeEvent({
      _tag: "ExecutionStarted",
      schemaVersion,
      runId,
      executionId,
      actorId,
      taskId,
      sequence,
      eventId: `EVENT-${randomUUID()}`,
      stageId: `STAGE-${randomUUID()}`,
      attemptId: `ATTEMPT-${randomUUID()}`,
      operationId: `OP-${randomUUID()}`,
    }),
  );
}

const saveExecution = Effect.fn(function* (
  projectId: Start["projectId"],
  event: typeof DomainEvent.Type,
) {
  const sql = yield* SqlClient.SqlClient;
  const { runId, executionId, sequence } = event;
  const status = yield* Effect.fromResult(replaySequential([event]));

  const inserted =
    yield* sql`insert into tessera_executions values(${projectId},${runId},${executionId},${status})
    on conflict do nothing returning execution_id`;

  if (!inserted.length) return yield* new ExecutionConflict();

  yield* sql`update tessera_runs set version=${sequence} where project_id=${projectId} and run_id=${runId}`;
});

const recordStart = Effect.fn(function* (
  command: Start,
  hash: string,
  event: typeof DomainEvent.Type,
) {
  const sql = yield* SqlClient.SqlClient;
  const { projectId, actorId, requestId } = command;
  const { runId, executionId, sequence, eventId } = event;
  const receipt = { runId, executionId, sequence, eventId };

  yield* sql`insert into tessera_journal(project_id,run_id,execution_id,sequence,event_id,event)
    values(${projectId},${runId},${executionId},${sequence},${eventId},${JSON.stringify(event)}::jsonb)`;

  yield* sql`insert into tessera_receipts(project_id,actor_id,request_id,command,digest,receipt,event_id)
    values(${projectId},${actorId},${requestId},${command._tag},${hash},${JSON.stringify(receipt)}::jsonb,${eventId})`;

  yield* sql`insert into tessera_outbox(event_id) values(${eventId})`;

  return receipt;
});

const append = Effect.fn("Journal.appendStart")(function* (
  command: Start,
  hash: string,
  required: readonly Reference[],
) {
  const sequence = yield* nextSequence(command);
  yield* requireEvidence(command, required);

  const event = yield* startEvent(command, sequence);

  yield* saveExecution(command.projectId, event);

  const receipt = yield* recordStart(command, hash, event);
  yield* pinEvidence(command, sequence, required);

  return receipt;
});

const replayOrStart = Effect.fn(function* (command: Start, required: readonly Reference[]) {
  const sql = yield* SqlClient.SqlClient;
  const { projectId, actorId, requestId } = command;
  const hash = required.length
    ? createHash("sha256")
        .update(JSON.stringify([digest(command), required.map((r) => [r.ownerId, r.digest])]))
        .digest("hex")
    : digest(command);

  yield* lockRequest(command);

  const [prior] = yield* sql<{
    digest: string;
    receipt: unknown;
  }>`select digest,receipt from tessera_receipts
      where project_id=${projectId} and actor_id=${actorId} and request_id=${requestId}`;

  if (!prior) {
    yield* checkClientKey(command);

    return yield* append(command, hash, required);
  }

  if (prior.digest !== hash) return yield* new RequestConflict();

  yield* requireEvidence(command, required);

  return yield* Schema.decodeUnknownEffect(Receipt)(prior.receipt);
});

const StartAccess = Schema.Struct({
  actorId: Start.fields.actorId,
  projectId: Start.fields.projectId,
  target: Start.fields.taskId,
  policy: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,128}$/u)),
  reason: Schema.Literals(["allow", "invalid", "identity", "grant", "profile"]),
});

type StartAccess = typeof StartAccess.Type;

function startReason(command: Start, access: StartAccess) {
  if (
    command.actorId !== access.actorId ||
    command.projectId !== access.projectId ||
    command.taskId !== access.target
  )
    return "identity";

  return access.reason;
}

const recordAccess = Effect.fn(function* (command: Start, access: StartAccess) {
  const sql = yield* SqlClient.SqlClient;
  const reason = startReason(command, access);
  const result = reason === "allow" ? "allowed" : "denied";
  const target = reason === "identity" ? "redacted" : access.target;
  const policy = reason === "identity" ? "redacted" : access.policy;

  yield* sql`insert into tessera_audit(project_id,request_id,actor_id,action,target,policy,event,result,reason)
 values(${access.projectId},${command.requestId},${access.actorId},'execution.start',${target},${policy},'start',${result},${reason})`;

  return result;
});

const resolveStartAccess = Effect.fn(function* (command: Start, authorize: Authorize) {
  return yield* Schema.decodeUnknownEffect(StartAccess, { onExcessProperty: "error" })(
    yield* authorize(command),
  );
});

/** Discard mismatched host facts before they can select the actor or project of a denial. */
export function bindStartAccess(
  caller: { actorId: string; projectId: string },
  authorize: Authorize,
) {
  return Effect.fn(function* (command: Start) {
    const access = yield* resolveStartAccess(command, authorize).pipe(Effect.option);
    const { actorId, projectId } = caller;

    if (
      access._tag === "Some" &&
      access.value.actorId === actorId &&
      access.value.projectId === projectId &&
      access.value.target === command.taskId
    )
      return access.value;

    return { actorId, projectId, target: command.taskId, policy: "redacted", reason: "identity" };
  });
}

/** Recheck start authority before a public receipt lookup, including after a lock wait. */
export const checkStartAccess = Effect.fn(function* (
  command: Start,
  authorize: Authorize,
  purpose: "preflight" | "journalConflict",
) {
  const access = yield* resolveStartAccess(command, authorize);

  // A journal-only conflict has no guided plan to supply a later disclosure audit.
  if (purpose === "preflight" && startReason(command, access) === "allow") return true;

  return (yield* recordAccess(command, access)) === "allowed";
});

class RevokedStart extends Data.TaggedError("RevokedStart")<{
  readonly access: StartAccess;
}> {}

const confirmStart = Effect.fn(function* (command: Start, authorize: Authorize) {
  const access = yield* resolveStartAccess(command, authorize);

  // The approval lookup or a lock wait may have outlived the original grant.
  if (startReason(command, access) !== "allow") return yield* new RevokedStart({ access });
});

const rejectStart = Effect.fn(function* (command: Start, error: RevokedStart) {
  // The savepoint has rolled back. Preserve the exact decision that stopped the launch.
  yield* recordAccess(command, error.access);

  return yield* new Unauthorized();
});

/** Audit access first, then commit the journal and its dependent state as one unit. */
export const commitStart = Effect.fn("Journal.startExecution")(function* <A, E, R>(
  input: unknown,
  authorize: Authorize,
  complete: (receipt: StartReceipt) => Effect.Effect<A, E, R>,
  mandatory: readonly Reference[] = [],
) {
  const command = yield* Schema.decodeUnknownEffect(Start, { onExcessProperty: "error" })(input);

  const access = yield* resolveStartAccess(command, authorize);

  // Record before the journal transaction so a denial or version conflict remains auditable.
  if ((yield* recordAccess(command, access)) === "denied") return yield* new Unauthorized();

  const sql = yield* SqlClient.SqlClient;
  const required = yield* decodeEvidence(mandatory);
  const launch = replayOrStart(command, required).pipe(
    Effect.flatMap(complete),
    Effect.tap(() => confirmStart(command, authorize)),
  );

  return yield* sql.withTransaction(launch).pipe(
    Effect.catchIf(
      (error) => error instanceof RevokedStart,
      (error) => rejectStart(command, error),
    ),
  );
});

/** Authorize every start against the authenticated caller, including retries.
 * Trusted workflow inputs identify required evidence in this project.
 * The expected version is the run cursor; zero starts a new run.
 */
export function startExecution(
  input: unknown,
  authorize: Authorize,
  mandatory: readonly Reference[] = [],
) {
  return commitStart(input, authorize, (receipt) => Effect.succeed(receipt), mandatory);
}
