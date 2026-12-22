import { spawnSync } from "node:child_process";
import { Effect, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import { beforeClientCommands } from "../state/migrations.ts";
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

    retained(upgraded, 5);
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
}

postgresSuite("local installation", installation);
