import { spawnSync } from "node:child_process";
import { Effect, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import {
  beforeAcceptedEffects,
  beforeBrowserChecks,
  beforeClientCommands,
  beforeDecisions,
  beforeFeedbackReceipts,
  beforeHostOperations,
  beforeImports,
  beforeReviewRequests,
  beforeRunSources,
  beforeSourceBindings,
  beforeTriggers,
  beforeWebhookInbox,
} from "../state/migrations.ts";
import { readArtifact, setReader, storeArtifact } from "../state/postgres-artifacts.ts";
import { type DatabaseFixture, postgresSuite } from "../state/postgres-fixture.ts";
import { holdRestore } from "../state/restore-hold.ts";

/** Run the shipped command against the disposable cluster with no inherited settings. */
function invoke(connection: Redacted.Redacted<string>, command: string) {
  const target = new URL(Redacted.value(connection));

  return spawnSync(process.execPath, ["api/install.ts", command], {
    encoding: "utf8",
    timeout: 15_000,
    env: {
      POSTGRES_USER: target.username,
      POSTGRES_PASSWORD: target.password,
      POSTGRES_DB: target.pathname.slice(1),
      POSTGRES_PORT: target.port,
    },
  });
}

/** Assert that only the public readiness signal reached the operator. */
function ready(result: ReturnType<typeof invoke>) {
  /** The installer exits with status 0 when the schema is ready. */
  function expectReadyExitZero(observed: ReturnType<typeof invoke>["status"], expected: number) {
    expect(observed).toBe(expected);
  }

  expectReadyExitZero(result.status, 0);

  /** Standard output contains only the Tessera schema readiness notice and a trailing newline. */
  function expectOnlyReadinessNotice(observed: string, expected: string) {
    expect(observed).toBe(expected);
  }

  expectOnlyReadinessNotice(result.stdout, "Tessera schema ready.\n");

  /** The installer writes nothing to standard error on success. */
  function expectEmptySuccessStderr(observed: string, expected: string) {
    expect(observed).toBe(expected);
  }

  expectEmptySuccessStderr(result.stderr, "");
}

/** A refusal must not echo connection settings or SQL details. */
function refused(result: ReturnType<typeof invoke>) {
  /** The installer exits with status 1 when it refuses the command. */
  function expectRefusalExitOne(observed: ReturnType<typeof invoke>["status"], expected: number) {
    expect(observed).toBe(expected);
  }

  expectRefusalExitOne(result.status, 1);

  /** The installer writes nothing to standard output on refusal. */
  function expectEmptyRefusalStdout(observed: string, expected: string) {
    expect(observed).toBe(expected);
  }

  expectEmptyRefusalStdout(result.stdout, "");

  /** Standard error contains only the Tessera schema unavailability notice and a trailing newline. */
  function expectOnlyUnavailableNotice(observed: string, expected: string) {
    expect(observed).toBe(expected);
  }

  expectOnlyUnavailableNotice(result.stderr, "Tessera schema unavailable.\n");
}

/** Retain a real journal row across both the failed and the successful upgrade. */
function* seedPrevious() {
  const sql = yield* SqlClient.SqlClient;

  yield* beforeClientCommands;

  yield* sql`insert into tessera_runs values ('PROJECT-a', 'RUN-saved', 7)`;
}

/** Read the persisted version and history through a different connection. */
function* storedState() {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`
    select version, (select max(migration_id) from tessera_migrations) as migration
    from tessera_runs where project_id='PROJECT-a' and run_id='RUN-saved'`;
}

/** The saved run must survive without even a change of version. */
function retained(rows: readonly object[], migration: number) {
  /** The single matching run retains version 7 alongside the specified latest migration. */
  function expectSavedRunVersion(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectSavedRunVersion(rows, [
    {
      version: 7,
      migration,
    },
  ]);
}

/** The original enum must remain usable without any installation tables. */
function expectOnlyEnum(rows: readonly object[], value: string) {
  /** One row reports the supplied enum value, null migrations, and zero installation tables. */
  function expectEnumWithoutTables(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectEnumWithoutTables(rows, [
    {
      value,
      migrations: null,
      tables: 0,
    },
  ]);
}

const artifactOwner = {
  projectId: "PROJECT-a",
  actorId: "ACTOR-owner",
};

const artifactReader = {
  ...artifactOwner,
  actorId: "ACTOR-reader",
};

const retainedContent = Buffer.from("retained input");

/** Name an earlier schema that the installer upgrades. */
type PreviousSchema = {
  /** Name the last migration of that schema in the case title. */
  readonly version: number;
  /** Build that schema. */
  readonly schema: typeof beforeImports;
};

/** Name a table without which the installation is not ready. */
type RequiredTable = {
  /** Name the table to drop, also in the case title. */
  readonly table: string;
};

/** Store a run, an artifact and a grant under an earlier schema. */
function* seedArtifacts(schema: PreviousSchema["schema"]) {
  yield* schema;

  const sql = yield* SqlClient.SqlClient;

  yield* sql`insert into tessera_runs values ('PROJECT-a', 'RUN-saved', 7)`;

  const ref = yield* storeArtifact(artifactOwner, retainedContent, 3600);

  yield* setReader(artifactOwner, ref.digest, artifactReader.actorId, true);

  return ref;
}

/** Read the migration history together with every stored artifact and grant. */
function* installedRecords() {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`
    select
      (select jsonb_agg(m order by m.migration_id) from tessera_migrations m) as migrations,
      (select jsonb_agg(a) from tessera_artifacts a) as artifacts,
      (select jsonb_agg(r) from tessera_readers r) as readers`;
}

/** The queried rows are exactly these. */
function expectRows(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** The granted reader receives the bytes stored before the upgrade. */
function expectContent(observed: Buffer, expected: Buffer) {
  expect(observed).toEqual(expected);
}

/** Exercise failure boundaries against a fresh database for every scenario. */
function installation({ database, connection }: DatabaseFixture) {
  /** A probe or upgrade cannot silently bootstrap a new volume. */
  function fresh() {
    const target = connection();

    refused(invoke(target, "check"));

    refused(invoke(target, "upgrade"));

    ready(invoke(target, "init"));

    ready(invoke(target, "check"));

    refused(invoke(target, "init"));

    ready(invoke(target, "check"));
  }

  /** A schema can contain user data types without any tables or indexes. */
  async function occupied() {
    const db = database();

    const sql = await db.runPromise(SqlClient.SqlClient);

    await db.runPromise(sql`create type public.retained as enum ('original')`);

    refused(invoke(connection(), "init"));

    const objects = await db.runPromise(sql`
      select 'original'::public.retained::text as value,
        to_regclass('public.tessera_migrations') as migrations,
        (select count(*)::int from pg_tables where schemaname = 'public') as tables`);

    expectOnlyEnum(objects, "original");
  }

  /** A schema without the record table of imported outputs is not ready. */
  async function inventory() {
    const db = database();

    const target = connection();

    const sql = await db.runPromise(SqlClient.SqlClient);

    ready(invoke(target, "init"));

    const found = await db.runPromise(
      sql`select to_regclass('public.tessera_imports') is not null as present`,
    );

    expectRows(found, [
      {
        present: true,
      },
    ]);

    await db.runPromise(sql`drop table tessera_imports`);

    refused(invoke(target, "check"));
  }

  /** A schema without the table of host operations is not ready. */
  async function hostInventory() {
    const db = database();

    const target = connection();

    const sql = await db.runPromise(SqlClient.SqlClient);

    ready(invoke(target, "init"));

    const found = await db.runPromise(
      sql`select to_regclass('public.tessera_host_operations') is not null as present`,
    );

    expectRows(found, [
      {
        present: true,
      },
    ]);

    await db.runPromise(sql`drop table tessera_host_operations`);

    refused(invoke(target, "check"));
  }

  /** A schema without one of the later tables is not ready. */
  async function laterInventory({ table }: RequiredTable) {
    const db = database();

    const target = connection();

    const sql = await db.runPromise(SqlClient.SqlClient);

    ready(invoke(target, "init"));

    const found = await db.runPromise(
      sql`select to_regclass(${`public.${table}`}::text) is not null as present`,
    );

    expectRows(found, [
      {
        present: true,
      },
    ]);

    await db.runPromise(sql`drop table ${sql(table)}`);

    refused(invoke(target, "check"));
  }

  /** Artifacts and grants stored by an earlier schema stay usable, and a second run is a no-op. */
  async function preserve({ schema }: PreviousSchema) {
    const db = database();

    const target = connection();

    const ref = await db.runPromise(Effect.fn(seedArtifacts)(schema));

    ready(invoke(target, "upgrade"));

    retained(await db.runPromise(Effect.gen(storedState)), 16);

    const upgraded = await db.runPromise(Effect.gen(installedRecords));

    ready(invoke(target, "upgrade"));

    ready(invoke(target, "check"));

    expectRows(await db.runPromise(Effect.gen(installedRecords)), upgraded);

    const content = await db.runPromise(readArtifact(artifactReader, ref));

    expectContent(Buffer.from(content), retainedContent);
  }

  /** A late catalog conflict must roll back migration 005 before retry. */
  async function retry() {
    const db = database();

    const target = connection();

    const sql = await db.runPromise(SqlClient.SqlClient);

    await db.runPromise(Effect.gen(seedPrevious));

    await db.runPromise(sql`create view tessera_knowledge as select 1 as unexpected`);

    refused(invoke(target, "upgrade"));

    const failed = await db.runPromise(Effect.gen(storedState));

    retained(failed, 4);

    await db.runPromise(sql`drop view tessera_knowledge`);

    ready(invoke(target, "upgrade"));

    ready(invoke(target, "upgrade"));

    ready(invoke(target, "check"));

    const upgraded = await db.runPromise(Effect.gen(storedState));

    retained(upgraded, 16);
  }

  /** An isolated restore must remain on its original revision. */
  async function quarantine() {
    const db = database();

    const target = connection();

    await db.runPromise(Effect.gen(seedPrevious));

    await db.runPromise(holdRestore);

    refused(invoke(target, "upgrade"));

    const held = await db.runPromise(Effect.gen(storedState));

    retained(held, 4);
  }

  /** Even a complete set of IDs must have the expected names. */
  async function incompatible() {
    const db = database();

    const target = connection();

    const sql = await db.runPromise(SqlClient.SqlClient);

    ready(invoke(target, "init"));

    await db.runPromise(sql`update tessera_migrations set name='different' where migration_id=3`);

    refused(invoke(target, "check"));

    refused(invoke(target, "upgrade"));
  }

  /** Every table exists, but one ledger lacks a column until the installer upgrades it. */
  async function outdated() {
    const db = database();

    const target = connection();

    const sql = await db.runPromise(SqlClient.SqlClient);

    ready(invoke(target, "init"));

    await db.runPromise(sql`alter table tessera_opencode drop column read_grant`);

    refused(invoke(target, "check"));

    ready(invoke(target, "upgrade"));

    ready(invoke(target, "check"));
  }

  test("refuses an outdated OpenCode ledger until it is upgraded", outdated, 30_000);

  test("requires explicit initialization before the first successful check", fresh, 30_000);

  test("refuses initialization when an enum is the only public object", occupied, 30_000);

  test("rolls back a failed upgrade and preserves the run on retry", retry, 30_000);

  test("keeps a restored database on hold", quarantine, 30_000);

  test("rejects a conflicting migration history", incompatible, 30_000);

  test("counts the table of imported outputs in the inventory", inventory, 30_000);

  test("counts the table of host operations in the inventory", hostInventory, 30_000);

  test.each<RequiredTable>([
    {
      table: "tessera_run_sources",
    },
    {
      table: "tessera_review_requests",
    },
    {
      table: "tessera_feedback_receipts",
    },
    {
      table: "tessera_webhook_inbox",
    },
    {
      table: "tessera_webhook_refusals",
    },
    {
      table: "tessera_webhook_gaps",
    },
    {
      table: "tessera_webhook_receivers",
    },
    {
      table: "tessera_decisions",
    },
    {
      table: "tessera_trigger_claims",
    },
    {
      table: "tessera_trigger_evidence",
    },
    {
      table: "tessera_trigger_decisions",
    },
    {
      table: "tessera_browser_checks",
    },
  ])("counts the table $table in the inventory", laterInventory, 30_000);

  test.each<PreviousSchema>([
    {
      version: 4,
      schema: beforeClientCommands,
    },
    {
      version: 5,
      schema: beforeImports,
    },
    {
      version: 6,
      schema: beforeHostOperations,
    },
    {
      version: 7,
      schema: beforeRunSources,
    },
    {
      version: 8,
      schema: beforeReviewRequests,
    },
    {
      version: 9,
      schema: beforeFeedbackReceipts,
    },
    {
      version: 10,
      schema: beforeWebhookInbox,
    },
    {
      version: 11,
      schema: beforeDecisions,
    },
    {
      version: 12,
      schema: beforeTriggers,
    },
    {
      version: 13,
      schema: beforeBrowserChecks,
    },
    {
      version: 14,
      schema: beforeSourceBindings,
    },
    {
      version: 15,
      schema: beforeAcceptedEffects,
    },
  ])("upgrades version $version once, keeping stored artifacts and grants", preserve, 30_000);
}

postgresSuite("local installation", installation);
