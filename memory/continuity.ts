import { Data, Effect, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { pinEvidence, readArtifact } from "../state/postgres-artifacts.ts";
import { advance, empty, Event, type Handoff } from "./handoff.ts";
import type { ContextScope } from "./retrieval.ts";

/** Supply the execution context and a read-only run identifier. */
type Scope = ContextScope & {
  /** Supply a read-only string identifying the execution's run. */
  readonly runId: string;
};

/** Trusted policy for the whole private history, including redaction and observation authority. */
export type Authority = (
  scope: Scope,
  action:
    /** The policy receives a request to restore private execution history. */
    | "restore"
    /** The policy receives the proposed handoff event for write authorization. */
    | typeof Event.Type,
) => boolean;

/** Callers receive a handoff error for denied access, invalid events, or inconsistent history. */
class InvalidHandoff extends Data.TaggedError("InvalidHandoff") {}

const invalid = Effect.fail(new InvalidHandoff());

/** Reject unexpected continuity event fields before applying the event. */
const decode = S.decodeUnknownEffect(Event, {
  onExcessProperty: "error",
});

/** Do not expose malformed handoff content in validation failures. */
function invalidEvent() {
  return new InvalidHandoff();
}

/**
 * Validate both submitted and stored events without disclosing malformed input.
 * @param value - Untrusted handoff before replay.
 * @returns A strict event or InvalidHandoff for any decoding failure.
 */
function decodeEvent(value: unknown) {
  return decode(value).pipe(Effect.mapError(invalidEvent));
}

/** Extend the state journal after its migrations. The context stream has its own sequence. */
export const migrateContinuity = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`create table if not exists tessera_handoffs(
 project_id text,run_id text,execution_id text,version integer check(version>0),
 actor_id text not null,stage text not null,role text not null,snapshot text not null,
 schema_version integer not null check(schema_version=1),
 recorded_at timestamptz not null default clock_timestamp(),event jsonb not null,
 primary key(project_id,run_id,execution_id,version),
 foreign key(project_id,run_id,execution_id) references tessera_executions)`;
});

/**
 * Ask the live policy about a private stream without reading it.
 * @param allow - Policy for the requested execution.
 * @param scope - Current actor, role and execution coordinates.
 * @param action - Restore request or the proposed event.
 * @returns An effect that fails with InvalidHandoff unless the policy answered exactly `true`.
 */
export function authorizeHistory(allow: Authority, scope: Scope, action: Parameters<Authority>[1]) {
  return allow(scope, action) === true ? Effect.void : invalid;
}

/**
 * Check the live grant before replaying a private stream.
 * @param allow - Policy for the requested execution.
 * @param scope - Current actor, role and execution coordinates.
 * @param action - Restore request or the proposed event after acquiring the write lock.
 * @returns The replayed handoff or a failure without its private content.
 */
function* readAuthorizedHistory(allow: Authority, scope: Scope, action: Parameters<Authority>[1]) {
  yield* authorizeHistory(allow, scope, action);

  return yield* history(scope);
}

/**
 * Reuse one authority across recovery reads while leaving the decision live.
 * @param allow - Trusted controller policy for the whole private history.
 * @returns A scoped read which reauthorizes on every execution.
 */
export function createHistoryReader(allow: Authority) {
  /** Restore the current execution using the bound authority. */
  function read(scope: Scope) {
    return restore(scope, allow);
  }

  return read;
}

/** Replay handoffs, rejecting nonconsecutive versions, unsupported schemas, malformed events, and invalid transitions. */
const history = Effect.fn(function* (scope: Scope) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql<{
    /** The reader receives the event's numeric version within the execution's handoff history. */
    version: number;
    /** The reader receives stored event data that still requires validation. */
    event: unknown;
    /** The reader receives the event's schema version and accepts only version one. */
    schema_version: number;
  }>`
 select version,event,schema_version from tessera_handoffs
 where project_id=${scope.projectId} and run_id=${scope.runId} and execution_id=${scope.execution}
 order by version`;

  let state: Handoff = empty;

  for (const row of rows) {
    /** The event version isn't next in sequence or the schema version isn't one. */
    function hasUnexpectedVersionOrSchema() {
      return row.version !== state.version + 1 || row.schema_version !== 1;
    }

    if (hasUnexpectedVersionOrSchema()) {
      return yield* invalid;
    }

    const event = yield* decodeEvent(row.event);

    const next = advance(state, event);
    if (!next) {
      return yield* invalid;
    }

    state = next;
  }

  return state;
});

/** Private controller read. Reauthorize the role before projecting any content. */
export const restore = Effect.fn(function* (scope: Scope, allow: Authority) {
  const state = yield* readAuthorizedHistory(allow, scope, "restore");
  if (!state.input) {
    return yield* invalid;
  }

  return {
    ...state,
    input: state.input,
  };
});

/** Lock the execution and return its earliest journal sequence, failing if none exists. */
const lockExecution = Effect.fn(function* (scope: Scope) {
  const sql = yield* SqlClient.SqlClient;

  const [start] = yield* sql<{
    /** Receive the earliest journal sequence number for the locked execution. */
    sequence: number;
  }>`select j.sequence from tessera_executions e
 join tessera_journal j using(project_id,run_id,execution_id)
 where e.project_id=${scope.projectId} and e.run_id=${scope.runId} and e.execution_id=${scope.execution}
 order by j.sequence limit 1 for update of e`;
  if (!start) {
    return yield* invalid;
  }

  return start.sequence;
});

/** Store the versioned handoff event with its actor, stage, role, and snapshot. */
const persist = Effect.fn(function* (scope: Scope, version: number, event: typeof Event.Type) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`insert into tessera_handoffs
 (project_id,run_id,execution_id,version,actor_id,stage,role,snapshot,schema_version,event)
 values(${scope.projectId},${scope.runId},${scope.execution},${version},${scope.actorId},
 ${scope.stage},${scope.role},${scope.snapshot},1,${JSON.stringify(event)}::jsonb)`;
});

/** Reject unauthorized, stale, or invalid writes; pin settlement evidence and return the committed version. */
const commit = Effect.fn(function* (
  scope: Scope,
  expected: number,
  event: typeof Event.Type,
  allow: Authority,
) {
  const sequence = yield* lockExecution(scope);

  // A grant can be revoked while the writer waits for the execution lock.
  const state = yield* readAuthorizedHistory(allow, scope, event);
  if (state.version !== expected) {
    return yield* invalid;
  }

  const next = advance(state, event);
  if (!next) {
    return yield* invalid;
  }

  if (event.kind === "settle") {
    // Hold the artifact and its grant through publication, anchored to the execution start.
    yield* readArtifact(scope, event.ref);

    yield* pinEvidence(scope, sequence, [event.ref]);
  }

  yield* persist(scope, next.version, event);

  return next.version;
});

/** Commit before acknowledging input or starting a tool. On conflict restore, never resend blindly. */
export const append = Effect.fn(function* (
  scope: Scope,
  expected: number,
  value: unknown,
  allow: Authority,
) {
  const event = yield* decodeEvent(value);

  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(commit(scope, expected, event, allow));
});
