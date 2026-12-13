import { Effect } from "effect";
import { Migrator, SqlClient } from "effect/sql";

const journal = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`create table tessera_runs(
    project_id text, run_id text, version integer not null check(version>=0),
    primary key(project_id,run_id))`;

  yield* sql`create table tessera_executions(
    project_id text, run_id text, execution_id text, status text not null,
    primary key(project_id,run_id,execution_id),
    foreign key(project_id,run_id) references tessera_runs)`;

  yield* sql`create table tessera_journal(
    project_id text, run_id text, execution_id text not null,
    sequence integer check(sequence>0), event_id text unique not null,
    event jsonb not null, recorded_at timestamptz not null default now(),
    primary key(project_id,run_id,sequence),
    foreign key(project_id,run_id,execution_id) references tessera_executions)`;

  yield* sql`create table tessera_receipts(
    project_id text, actor_id text, request_id text, command text not null,
    digest text not null, receipt jsonb not null, event_id text unique not null references tessera_journal(event_id),
    primary key(project_id,actor_id,request_id))`;

  yield* sql`create table tessera_outbox(
    event_id text primary key references tessera_journal(event_id), delivered_at timestamptz)`;
});

const pending = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`create index tessera_pending on tessera_outbox(event_id) where delivered_at is null`;
});

const run = Migrator.make({});
const table = "tessera_migrations";
const first = { "001_journal": journal };

/** Bootstrap the original schema for upgrade verification. */
export const initialMigration = run({ table, loader: Migrator.fromRecord(first) });

/** Apply outstanding journal migrations before accepting commands. */
export const migrate = run({
  table,
  loader: Migrator.fromRecord({ ...first, "002_pending": pending }),
});
