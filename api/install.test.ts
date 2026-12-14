import { spawnSync } from "node:child_process";
import { Effect, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import { beforeClientCommands } from "../state/migrations.ts";
import { postgresSuite } from "../state/postgres-fixture.ts";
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
  expect(result.status).toBe(0);
  expect(result.stdout).toBe("Tessera schema ready.\n");
  expect(result.stderr).toBe("");
}

/** A refusal must not echo connection settings or SQL details. */
function refused(result: ReturnType<typeof invoke>) {
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe("Tessera schema unavailable.\n");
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
  expect(rows).toEqual([
    {
      version: 7,
      migration,
    },
  ]);
}

/** The original enum must remain usable without any installation tables. */
function expectOnlyEnum(rows: readonly object[], value: string) {
  expect(rows).toEqual([
    {
      value,
      migrations: null,
      tables: 0,
    },
  ]);
}

/** Connection and runtime supplied by the isolated PostgreSQL suite. */
type Fixture = Parameters<Parameters<typeof postgresSuite>[1]>[0];

/** Exercise failure boundaries against a fresh database for every scenario. */
function installation({ database, connection }: Fixture) {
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

  test("requires explicit initialization before the first successful check", fresh, 30_000);
  test("refuses initialization when an enum is the only public object", occupied, 30_000);
  test("rolls back a failed upgrade and preserves the run on retry", retry, 30_000);
  test("keeps a restored database on hold", quarantine, 30_000);
  test("rejects a conflicting migration history", incompatible, 30_000);
}

postgresSuite("local installation", installation);
