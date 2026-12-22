import { randomUUID } from "node:crypto";
import { commandDigest, jsonDigest } from "../digest.ts";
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

/** Restrict start transactions to the journal's launch command variant. */
const Start = Command.members[0];

/** Callers supply an execution start command with the expected run version. */
type Start = typeof Start.Type;

/** A start receipt identifies the run, execution, journal sequence, and event. */
const Receipt = Schema.Struct({
  /** The run identifier links the receipt to the execution's run. */
  runId: Start.fields.runId,

  /** The execution identifier distinguishes the execution within its run. */
  executionId: Start.fields.executionId,

  /** The sequence gives the start event's position in the run journal. */
  sequence: DomainEvent.members[0].fields.sequence,

  /** The event identifier links the receipt to its journal entry. */
  eventId: DomainEvent.members[0].fields.eventId,
});

/** Identity of the committed or replayed journal start. */
export type StartReceipt = typeof Receipt.Type;

/** Callers supply a function that produces a start authorization decision for validation. */
type Authorize = (command: Start) => Effect.Effect<unknown>;

/** Callers receive this error when initial or final authorization denies the start. */
class Unauthorized extends Data.TaggedError("Unauthorized") {}

/** Callers receive this error when execution insertion conflicts with existing data. */
class ExecutionConflict extends Data.TaggedError("ExecutionConflict") {}

/** Lock the run, reject version mismatches, and return the next sequence. */
const nextSequence = Effect.fn(function* (command: Start) {
  const sql = yield* SqlClient.SqlClient;

  const { projectId, runId, executionId, expectedVersion, schemaVersion } = command;

  yield* sql`insert into tessera_runs values(${projectId},${runId},0) on conflict do nothing`;

  const [run] = yield* sql<{
    /** The query returns the locked run's current version for comparison. */
    version: number;
  }>`select version from tessera_runs
    where project_id=${projectId} and run_id=${runId} for update`;

  if (!run) {
    return yield* Effect.die("Missing locked run");
  }

  if (run.version !== expectedVersion) {
    return yield* Effect.fail({
      _tag: "VersionConflict" as const,
      schemaVersion,
      runId,
      executionId,
      expectedVersion,
      actualVersion: run.version,
    });
  }

  return run.version + 1;
});

/** Build and validate a start event with fresh event, stage, attempt, and operation identifiers. */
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

/** Store the replayed execution status, reject insertion conflicts, and advance the run version. */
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

  if (!inserted.length) {
    return yield* new ExecutionConflict();
  }

  yield* sql`update tessera_runs set version=${sequence} where project_id=${projectId} and run_id=${runId}`;
});

/** Journal the start, store its receipt, queue the event, and return the receipt. */
const recordStart = Effect.fn(function* (
  command: Start,
  hash: string,
  event: typeof DomainEvent.Type,
) {
  const sql = yield* SqlClient.SqlClient;

  const { projectId, actorId, requestId } = command;
  const { runId, executionId, sequence, eventId } = event;

  const receipt = {
    runId,
    executionId,
    sequence,
    eventId,
  };

  yield* sql`insert into tessera_journal(project_id,run_id,execution_id,sequence,event_id,event)
    values(${projectId},${runId},${executionId},${sequence},${eventId},${JSON.stringify(event)}::jsonb)`;

  yield* sql`insert into tessera_receipts(project_id,actor_id,request_id,command,digest,receipt,event_id)
    values(${projectId},${actorId},${requestId},${command._tag},${hash},${JSON.stringify(receipt)}::jsonb,${eventId})`;

  yield* sql`insert into tessera_outbox(event_id) values(${eventId})`;

  return receipt;
});

/** Verify required evidence, record the execution start, pin evidence, and return its receipt. */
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

/** Start new requests, reject conflicting retries, and revalidate evidence before replaying matching receipts. */
const replayOrStart = Effect.fn(function* (command: Start, required: readonly Reference[]) {
  const sql = yield* SqlClient.SqlClient;

  const { projectId, actorId, requestId } = command;

  /** Return the owner identifier and evidence digest in that order. */
  function evidenceOwnerDigestPair(r: NonNullable<typeof required>[number]) {
    return [r.ownerId, r.digest];
  }

  /** Pair each required evidence owner with the recorded digest. */
  function evidencePairs() {
    return required.map(evidenceOwnerDigestPair);
  }

  const hash = required.length
    ? jsonDigest([commandDigest(command), evidencePairs()])
    : commandDigest(command);

  yield* lockRequest(command);

  const [prior] = yield* sql<{
    /** The stored digest identifies the original command and any required evidence. */
    digest: string;

    /** The database returns an unvalidated start receipt for possible replay. */
    receipt: unknown;
  }>`select digest,receipt from tessera_receipts
      where project_id=${projectId} and actor_id=${actorId} and request_id=${requestId}`;

  if (!prior) {
    yield* checkClientKey(command);

    return yield* append(command, hash, required);
  }

  if (prior.digest !== hash) {
    return yield* new RequestConflict();
  }

  yield* requireEvidence(command, required);

  return yield* Schema.decodeUnknownEffect(Receipt)(prior.receipt);
});

/** Authorizers supply the actor, project, target task, policy, and start decision reason. */
const StartAccess = Schema.Struct({
  /** The actor identifier names the subject of the authorization decision. */
  actorId: Start.fields.actorId,

  /** The project identifier specifies which project the authorization decision covers. */
  projectId: Start.fields.projectId,

  /** The target identifies the task that the authorization decision covers. */
  target: Start.fields.taskId,

  /** Policy names contain 1 to 128 ASCII letters, digits, underscores, or hyphens. */
  policy: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,128}$/u)),

  /** The reason indicates approval or explains why the authorizer denies access. */
  reason: Schema.Literals([
    /** The decision permits the start when actor, project, and task match. */
    "allow",
    /** The authorizer cites invalidity as the reason for denying the start. */
    "invalid",
    /** An identity denial redacts the task and policy in the audit record. */
    "identity",
    /** The authorizer denies the start for a grant-related reason. */
    "grant",
    /** The authorizer denies the start for a profile-related reason. */
    "profile",
  ]),
});

/** Callers receive a validated decision identifying the actor, project, task, policy, and reason. */
type StartAccess = typeof StartAccess.Type;

/** Return an identity denial for mismatched actors, projects, or tasks; otherwise preserve the reason. */
function startReason(command: Start, access: StartAccess) {
  /** The command and access decision differ on actor, project, or task. */
  function hasStartIdentityMismatch() {
    return (
      command.actorId !== access.actorId ||
      command.projectId !== access.projectId ||
      command.taskId !== access.target
    );
  }

  if (hasStartIdentityMismatch()) {
    return "identity";
  }

  return access.reason;
}

/** Audit and return the outcome, hiding task and policy for identity denials. */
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

/** Request and validate a start decision, rejecting unexpected or malformed fields. */
const resolveStartAccess = Effect.fn(function* (command: Start, authorize: Authorize) {
  return yield* Schema.decodeUnknownEffect(StartAccess, {
    onExcessProperty: "error",
  })(yield* authorize(command));
});

/** Discard mismatched host facts before they can select the actor or project of a denial. */
export function bindStartAccess(
  caller: {
    /** The caller supplies the authenticated actor's identifier for matching start decisions. */
    actorId: string;
    /** The caller supplies the project identifier that start decisions must match. */
    projectId: string;
  },
  authorize: Authorize,
) {
  /** Return matching decisions or a redacted identity denial for the caller's actor and project. */
  return Effect.fn(function* (command: Start) {
    const access = yield* resolveStartAccess(command, authorize).pipe(Effect.option);

    const { actorId, projectId } = caller;

    /** Redact unverified grants so the original identity cannot enter a receipt. */
    function redactedAccess() {
      return {
        actorId,
        projectId,
        target: command.taskId,
        policy: "redacted",
        reason: "identity",
      };
    }

    if (access._tag !== "Some") {
      return redactedAccess();
    }

    /** Require both principal coordinates and the task on this command. */
    function matchesCallerAndTask(
      candidate: Extract<typeof access, Record<"_tag", "Some">>["value"],
    ) {
      return (
        candidate.actorId === actorId &&
        candidate.projectId === projectId &&
        candidate.target === command.taskId
      );
    }

    if (!matchesCallerAndTask(access.value)) {
      return redactedAccess();
    }

    return access.value;
  });
}

/** Recheck start authority before a public receipt lookup, including after a lock wait. */
export const checkStartAccess = Effect.fn(function* (
  command: Start,
  authorize: Authorize,
  purpose:
    /** Preflight checks audit denials but skip auditing approvals. */
    | "preflight"
    /** Journal conflict checks audit both approvals and denials. */
    | "journalConflict",
) {
  const access = yield* resolveStartAccess(command, authorize);

  // A journal-only conflict has no guided plan to supply a later disclosure audit.

  /** The preflight decision permits the start for the command's actor, project, and task. */
  function isAllowedPreflight() {
    return purpose === "preflight" && startReason(command, access) === "allow";
  }

  if (isAllowedPreflight()) {
    return true;
  }

  return (yield* recordAccess(command, access)) === "allowed";
});

/** The revocation error carries the final denial that halted a previously authorized start. */
class RevokedStart extends Data.TaggedError("RevokedStart")<{
  /** The error retains the exact authorization decision for auditing after rollback. */
  readonly access: StartAccess;
}> {}

/** Recheck start permission and raise a revocation error on denial. */
const confirmStart = Effect.fn(function* (command: Start, authorize: Authorize) {
  const access = yield* resolveStartAccess(command, authorize);

  // The approval lookup or a lock wait may have outlived the original grant.
  if (startReason(command, access) !== "allow") {
    return yield* new RevokedStart({
      access,
    });
  }
});

/** Audit the revoking decision after rollback, then report an unauthorized start. */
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
  const command = yield* Schema.decodeUnknownEffect(Start, {
    onExcessProperty: "error",
  })(input);

  const access = yield* resolveStartAccess(command, authorize);

  // Record before the journal transaction so a denial or version conflict remains auditable.
  if ((yield* recordAccess(command, access)) === "denied") {
    return yield* new Unauthorized();
  }

  const sql = yield* SqlClient.SqlClient;

  const required = yield* decodeEvidence(mandatory);

  /** Recheck start authorization after dependent work succeeds but before commit. */
  function reconfirmStartAccess() {
    return confirmStart(command, authorize);
  }

  const launch = replayOrStart(command, required).pipe(
    Effect.flatMap(complete),
    Effect.tap(reconfirmStartAccess),
  );

  const transaction = sql.withTransaction(launch);

  /** Only the launch's own revocation needs an audit entry after rollback. */
  function isRevokedStart<Failure>(error: Failure): error is Failure & RevokedStart {
    return error instanceof RevokedStart;
  }

  /** Audit the captured revocation after rollback and return an authorization error. */
  function rejectRevokedStart(error: RevokedStart) {
    return rejectStart(command, error);
  }

  return yield* transaction.pipe(Effect.catchIf(isRevokedStart, rejectRevokedStart));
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
  return commitStart(
    input,
    authorize,
    /** Return the new or replayed start receipt unchanged. */
    function returnStartReceipt(receipt) {
      return Effect.succeed(receipt);
    },
    mandatory,
  );
}
