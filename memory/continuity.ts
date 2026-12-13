import { Data, Effect, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { pinEvidence, readArtifact } from "../state/postgres-artifacts.ts";
import { advance, empty, Event, type Handoff } from "./handoff.ts";
import type { ContextScope } from "./retrieval.ts";

type Scope = ContextScope & { readonly runId: string };

/** Trusted policy for the whole private history, including redaction and observation authority. */
export type Authority = (scope: Scope, action: "restore" | typeof Event.Type) => boolean;

class InvalidHandoff extends Data.TaggedError("InvalidHandoff") {}
const invalid = Effect.fail(new InvalidHandoff());
const decode = S.decodeUnknownEffect(Event, { onExcessProperty: "error" });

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

function authorize(scope: Scope, allow: Authority, action: Parameters<Authority>[1]) {
  return allow(scope, action) === true ? Effect.void : invalid;
}

const history = Effect.fn(function* (scope: Scope) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ version: number; event: unknown; schema_version: number }>`
 select version,event,schema_version from tessera_handoffs
 where project_id=${scope.projectId} and run_id=${scope.runId} and execution_id=${scope.execution}
 order by version`;

  let state: Handoff = empty;
  for (const row of rows) {
    if (row.version !== state.version + 1 || row.schema_version !== 1) return yield* invalid;

    const event = yield* decode(row.event).pipe(Effect.mapError(() => new InvalidHandoff()));
    const next = advance(state, event);
    if (!next) return yield* invalid;

    state = next;
  }

  return state;
});

/** Private controller read. Reauthorize the role before projecting any content. */
export const restore = Effect.fn(function* (scope: Scope, allow: Authority) {
  yield* authorize(scope, allow, "restore");

  const state = yield* history(scope);
  if (!state.input) return yield* invalid;

  return { ...state, input: state.input };
});

const lockExecution = Effect.fn(function* (scope: Scope) {
  const sql = yield* SqlClient.SqlClient;
  const [start] = yield* sql<{ sequence: number }>`select j.sequence from tessera_executions e
 join tessera_journal j using(project_id,run_id,execution_id)
 where e.project_id=${scope.projectId} and e.run_id=${scope.runId} and e.execution_id=${scope.execution}
 order by j.sequence limit 1 for update of e`;
  if (!start) return yield* invalid;

  return start.sequence;
});

const persist = Effect.fn(function* (scope: Scope, version: number, event: typeof Event.Type) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`insert into tessera_handoffs
 (project_id,run_id,execution_id,version,actor_id,stage,role,snapshot,schema_version,event)
 values(${scope.projectId},${scope.runId},${scope.execution},${version},${scope.actorId},
 ${scope.stage},${scope.role},${scope.snapshot},1,${JSON.stringify(event)}::jsonb)`;
});

const commit = Effect.fn(function* (
  scope: Scope,
  expected: number,
  event: typeof Event.Type,
  allow: Authority,
) {
  const sequence = yield* lockExecution(scope);
  yield* authorize(scope, allow, event);

  const state = yield* history(scope);
  if (state.version !== expected) return yield* invalid;

  const next = advance(state, event);
  if (!next) return yield* invalid;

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
  const event = yield* decode(value).pipe(Effect.mapError(() => new InvalidHandoff()));
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(commit(scope, expected, event, allow));
});
