import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { PgClient } from "@effect/sql-pg";
import { ManagedRuntime, Redacted } from "effect";
import { SqlClient } from "effect/sql";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect } from "vitest";

declare module "vitest" {
  /** Carry fixture facts into the JSON report. */
  interface TaskMeta {
    /** The test received a fresh PostgreSQL database. */
    postgres?: boolean;
  }
}

/** The test runtime provides PostgreSQL and SQL clients and can report SQL errors. */
type Database = ManagedRuntime.ManagedRuntime<
  /** Tests can use the PostgreSQL client for database-specific operations. */
  | PgClient.PgClient
  /** Tests can use the general SQL client to run queries. */
  | SqlClient.SqlClient,
  import("effect/sql/SqlError").SqlError
>;

/** Suite-scoped accessors resolve the current test database even after a reconnect. */
export type DatabaseFixture = {
  /** Tests can retrieve the current database runtime. */
  database: () => Database;

  /** Tests can retrieve a redacted connection URL for the current database. */
  connection: () => Redacted.Redacted<string>;

  /** Tests can save a backup and receive a function that restores it. */
  backup: () => () => Promise<void>;

  /** Tests can replace the current runtime without switching databases. */
  reconnect: () => Promise<void>;

  /** Tests can block new connections and terminate existing database sessions. */
  disconnectDatabase: () => void;

  /** Tests can allow connections again after a disconnect. The stored data is unchanged. */
  reopenDatabase: () => void;
};

/** Only the explicit opt-in enables tests that start a database container. */
function postgresRequested(
  setting:
    /** The caller supplied an environment value, which must be exactly "1". */
    | string
    /** An absent setting leaves PostgreSQL tests disabled. */
    | undefined,
) {
  return setting === "1";
}

/** Register opt-in PostgreSQL tests with a fresh database per test in a disposable container. */
export function postgresSuite(name: string, suite: (fixture: DatabaseFixture) => void) {
  describe.runIf(postgresRequested(process.env.TESSERA_TEST_POSTGRES))(
    name,
    /** Register database setup and cleanup hooks and provide backup and connection controls. */
    function configurePostgresSuite() {
      // Never accept a database URL from the caller: these tests inject destructive faults.

      const password = randomUUID();

      /** Run Docker with a 45-second timeout, returning trimmed output or throwing on failure. */
      const docker = (...args: string[]) =>
        execFileSync("docker", args, {
          encoding: "utf8",
          timeout: 45000,
          env: {
            ...process.env,
            POSTGRES_PASSWORD: password,
          },
          stdio: ["ignore", "pipe", "pipe"],
        }).trim();

      /** Create a PostgreSQL runtime for the named database on the specified loopback port. */
      const connect = (port: number, database: string) =>
        ManagedRuntime.make(
          PgClient.layer({
            host: "127.0.0.1",
            port,
            username: "postgres",
            database,
            password: Redacted.make(password),
          }),
        );

      let db: ReturnType<typeof connect>;
      let container: string;
      let port: number;

      beforeAll(
        /** Start PostgreSQL on loopback, verify its port mapping, and wait for readiness. */
        function startPostgresContainer() {
          container = docker(
            "run",
            "--rm",
            "--name",
            `tessera-test-postgres-${randomUUID().slice(-12)}`,
            "-d",
            "-e",
            "POSTGRES_PASSWORD",
            "-p",
            "127.0.0.1::5432",
            "postgres:18.7-alpine",
          );

          const address = docker("port", container, "5432/tcp");

          /** Docker reports 127.0.0.1 followed by a colon and decimal port digits. */
          function expectLoopbackPort(observed: unknown, expected: RegExp) {
            expect(observed).toMatch(expected);
          }

          expectLoopbackPort(address, /^127\.0\.0\.1:\d+$/u);

          docker(
            "exec",
            container,
            "sh",
            "-ec",
            "until pg_isready -h 127.0.0.1 -U postgres; do sleep 0.1; done",
          );

          port = Number(address.split(":")[1]);
        },
        60000,
      );

      let database: string;

      /** Create a randomly named database from PostgreSQL's pristine template and return its name. */
      function freshDatabase() {
        const name = "journal_" + randomUUID().replaceAll("-", "");

        docker("exec", container, "createdb", "-U", "postgres", "-T", "template0", name);

        return name;
      }

      // Keep archives and every restored copy inside the disposable container.

      /** Archive the current database inside the container and return a restore function. */
      function backup() {
        const archive = "/tmp/" + randomUUID();

        docker("exec", container, "pg_dump", "-U", "postgres", "-Fc", "-f", archive, database);

        return (
          /** Restore the archive into a fresh database before switching the test runtime. */
          async function restoreDatabaseCopy() {
            const copy = freshDatabase();

            docker(
              "exec",
              container,
              "pg_restore",
              "-U",
              "postgres",
              "--exit-on-error",
              "--single-transaction",
              "--no-owner",
              "--no-acl",
              "-d",
              copy,
              archive,
            );

            await db.dispose();

            database = copy;

            db = connect(port, database);
          }
        );
      }

      beforeEach(
        /** Create a fresh database, connect a new runtime and record its use in the test report. */
        function openTestDatabase({ task }) {
          database = freshDatabase();

          db = connect(port, database);

          task.meta.postgres = true;
        },
      );

      afterEach(
        /** Release the current database runtime after each test if present. */
        function disposeTestRuntime() {
          return db?.dispose();
        },
      );

      afterAll(
        /** Forcibly remove the suite's PostgreSQL container if one exists. */
        function removePostgresContainer() {
          if (container) {
            docker("rm", "-f", "-v", container);
          }
        },
        // A busy machine can need longer than the default limit of a hook.
        60000,
      );

      suite({
        backup,

        /** Return the runtime for the current test database. */
        database: () => db,

        /** Return a redacted loopback URL for the current test database. */
        connection: () =>
          Redacted.make(`postgresql://postgres:${password}@127.0.0.1:${port}/${database}`),

        /** Block new connections to the current database and terminate its existing sessions. */
        disconnectDatabase() {
          docker(
            "exec",
            container,
            "psql",
            "-U",
            "postgres",
            "-v",
            "ON_ERROR_STOP=1",
            "-c",
            `alter database ${database} allow_connections false`,
            "-c",
            `select pg_terminate_backend(pid) from pg_stat_activity where datname='${database}'`,
          );
        },

        /** Allow new connections to the current database again. */
        reopenDatabase() {
          docker(
            "exec",
            container,
            "psql",
            "-U",
            "postgres",
            "-v",
            "ON_ERROR_STOP=1",
            "-c",
            `alter database ${database} allow_connections true`,
          );
        },

        /** Dispose of the current runtime and create another for the same database. */
        async reconnect() {
          await db.dispose();

          db = connect(port, database);
        },
      });
    },
  );
}

/**
 * Read the audit entries that deny something, without their times.
 * @param database Database of the test.
 * @returns The entries in the order in which they were stored.
 */
export async function deniedEntries(database: DatabaseFixture["database"]) {
  const sql = await database().runPromise(SqlClient.SqlClient);

  return database().runPromise(
    sql`select actor_id,action,target,event,result,reason from tessera_audit
      where result='denied' order by id`,
  );
}
