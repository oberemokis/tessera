import { PgClient } from "@effect/sql-pg";
import { Config, ConfigProvider, Effect, Exit, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { hasTrustedLaunch } from "../launch.ts";
import { migrateContinuity } from "../memory/continuity.ts";
import { migrateKnowledge } from "../memory/knowledge.ts";
import { openCodeStore } from "../runtime/operations.ts";
import { migrate } from "../state/migrations.ts";
import { migrateGuided } from "../state/postgres-guided.ts";
import { migrateHarness } from "../state/postgres-harness.ts";
import { requireDatabase } from "../state/restore-hold.ts";

const journal = [
  "journal",
  "pending",
  "approvals",
  "artifacts",
  "client_commands",
  "imports",
  "host_operations",
  "run_sources",
  "review_requests",
  "feedback_receipts",
  "webhook_inbox",
  "pending_decisions",
  "triggers",
  "browser_checks",
  "source_bindings",
  "accepted_effects",
];

const tables = [
  "tessera_runs",
  "tessera_executions",
  "tessera_journal",
  "tessera_receipts",
  "tessera_outbox",
  "tessera_approvals",
  "tessera_intents",
  "tessera_audit",
  "tessera_artifacts",
  "tessera_readers",
  "tessera_evidence",
  "tessera_client_commands",
  "tessera_imports",
  "tessera_host_operations",
  "tessera_run_sources",
  "tessera_review_requests",
  "tessera_feedback_receipts",
  "tessera_webhook_inbox",
  "tessera_webhook_refusals",
  "tessera_webhook_gaps",
  "tessera_webhook_receivers",
  "tessera_decisions",
  "tessera_trigger_claims",
  "tessera_trigger_evidence",
  "tessera_trigger_decisions",
  "tessera_browser_checks",
  "tessera_guided",
  "tessera_guided_steps",
  "tessera_harness",
  ...openCodeStore.tables,
  "tessera_handoffs",
  "tessera_knowledge",
];

/** Require contiguous IDs and the original names, including on an upgrade from 004. */
function matchesMigration(index: number, id: unknown, name: unknown) {
  return id === index + 1 && name === journal[index];
}

/** Only the schemas since the artifacts, which is migration 4, can be upgraded. */
function supportedUpgrade(count: number) {
  return count >= 4 && count <= journal.length;
}

/** Bind all operations to the same transaction so a late failure rolls back the journal too. */
function useInstallation(sql: SqlClient.SqlClient) {
  /** Stop before DDL on an isolated restore or an incompatible database. */
  function* requireTarget() {
    yield* requireDatabase("live");

    const [target] = yield* sql`
      select current_setting('server_version_num') = '180007'
        and current_schema() = 'public' as compatible`;

    if (target?.compatible !== true) {
      return yield* Effect.fail("target");
    }
  }

  /** Creation requires an empty public schema, never an implicit upgrade. */
  function* requireEmpty() {
    // Namespace dependencies also cover objects without relations, such as functions and enums.
    const occupants = yield* sql`
      select 1 from pg_depend
      where refclassid = 'pg_namespace'::regclass and refobjid = 'public'::regnamespace
      limit 1`;

    if (occupants.length !== 0) {
      return yield* Effect.fail("occupied");
    }
  }

  /** Read every applied migration before allowing the migrator to trust its high-water mark. */
  function* readHistory() {
    const rows = yield* sql`
      select migration_id, name from public.tessera_migrations order by migration_id`;

    for (const [index, row] of rows.entries()) {
      if (!matchesMigration(index, row.migration_id, row.name)) {
        return yield* Effect.fail("history");
      }
    }

    return rows.length;
  }

  /** Reject an empty, partial or foreign history before changing the database. */
  function* requireUpgrade() {
    const count = yield* readHistory();

    if (!supportedUpgrade(count)) {
      return yield* Effect.fail("version");
    }
  }

  /** Check the live table inventory and the executor's own store without writing. */
  function* requireTables() {
    const found = yield* sql`
      select tablename from pg_tables
      where schemaname = 'public' and ${sql.in("tablename", tables)}`;

    if (found.length !== tables.length) {
      return yield* Effect.fail("tables");
    }

    // The numbered journal migrations do not cover the store's own schema.
    yield* openCodeStore.check;
  }

  /** Check the journal and the application table inventory without creating missing objects. */
  function* verify() {
    const count = yield* readHistory();

    if (count !== journal.length) {
      return yield* Effect.fail("version");
    }

    yield* requireTables();
  }

  /** Install dependent tables only after the journal owns their foreign keys. */
  function* apply() {
    yield* migrate;

    yield* migrateGuided;

    yield* migrateHarness;

    yield* openCodeStore.migrate;

    yield* migrateContinuity;

    yield* migrateKnowledge;

    yield* verify();
  }

  /** Serialize changes and validate the selected starting state under the same lock. */
  function change<E>(precondition: Effect.Effect<void, E>) {
    /** Keep the lock until the outer transaction commits or rolls back. */
    function* install() {
      yield* sql`set local lock_timeout = '5s'`;

      yield* sql`select pg_advisory_xact_lock(1952805747, 1)`;

      yield* requireTarget();

      yield* precondition;

      yield* apply();
    }

    return sql.withTransaction(Effect.gen(install));
  }

  /** Even an accidental write during diagnostics must fail at the database boundary. */
  function* inspect() {
    yield* sql`set transaction read only`;

    yield* sql`set local lock_timeout = '5s'`;

    yield* requireTarget();

    yield* verify();
  }

  return {
    init: change(Effect.gen(requireEmpty)),
    upgrade: change(Effect.gen(requireUpgrade)),
    check: sql.withTransaction(Effect.gen(inspect)),
  };
}

/** Select one explicit action; missing or misspelled arguments never request migration. */
function* execute() {
  const sql = yield* SqlClient.SqlClient;

  const installation = useInstallation(sql);

  switch (process.argv[2]) {
    case "init":
      return yield* installation.init;
    case "upgrade":
      return yield* installation.upgrade;
    case "check":
      return yield* installation.check;
    default:
      return yield* Effect.fail("command");
  }
}

/** Read the installation's connection fields without accepting a host override. */
function readSettings() {
  return Config.all({
    /** Read the PostgreSQL role name without falling back to the OS user. */
    username: Config.String("POSTGRES_USER"),
    /** Select the database where installation metadata lives. */
    database: Config.String("POSTGRES_DB"),
    /** Keep the role password redacted in diagnostics. */
    password: Config.Redacted("POSTGRES_PASSWORD"),
    /** Use the configured PostgreSQL port; zero fails the completeness check. */
    port: Config.Port("POSTGRES_PORT"),
  }).parse(ConfigProvider.fromEnvRecord(process.env));
}

/** Reject empty fields before the PostgreSQL driver can substitute its defaults. */
function complete(
  user: string,
  database: string,
  password: Redacted.Redacted<string>,
  port: number,
) {
  return (
    user.trim() !== "" && database.trim() !== "" && Redacted.value(password) !== "" && port > 0
  );
}

/** Dispose of the loopback connection before reporting the outcome. */
function* main() {
  if (process.argv.length !== 3) {
    return yield* Effect.fail("usage");
  }

  // Checked before any connection, because the settings may come from a foreign `.env`.
  if (!hasTrustedLaunch()) {
    return yield* Effect.fail("launch");
  }

  const settings = yield* readSettings();
  if (!complete(settings.username, settings.database, settings.password, settings.port)) {
    return yield* Effect.fail("settings");
  }

  const database = PgClient.layer({
    /** Use only the validated role, database, password and port. */
    ...settings,
    /** Restrict connections to the local IPv4 loopback interface. */
    host: "127.0.0.1",
    /** Allow up to five seconds to establish a connection. */
    connectTimeout: "5 seconds",
    /** Serialize installation work on a single connection. */
    maxConnections: 1,
  });

  yield* Effect.provide(Effect.gen(execute), database);
}

const result = await Effect.runPromiseExit(Effect.gen(main));

// Driver errors can include connection details. Report only the outcome after finalization.
if (Exit.isSuccess(result)) {
  console.log("Tessera schema ready.");
} else {
  console.error("Tessera schema unavailable.");

  process.exitCode = 1;
}
