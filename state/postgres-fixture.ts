import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { PgClient } from "@effect/sql-pg";
import { ManagedRuntime, Redacted } from "effect";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect } from "vitest";

// Never accept a database URL from the caller: these tests inject destructive faults.
type Database = ManagedRuntime.ManagedRuntime<
  PgClient.PgClient | import("effect/sql").SqlClient.SqlClient,
  import("effect/sql/SqlError").SqlError
>;

export function postgresSuite(
  name: string,
  suite: (fixture: {
    database: () => Database;
    connection: () => Redacted.Redacted<string>;
    backup: () => () => Promise<void>;
    reconnect: () => Promise<void>;
    disconnectDatabase: () => void;
  }) => void,
) {
  describe.runIf(process.env.TESSERA_TEST_POSTGRES === "1")(name, () => {
    const password = randomUUID();

    const docker = (...args: string[]) =>
      execFileSync("docker", args, {
        encoding: "utf8",
        timeout: 45000,
        env: { ...process.env, POSTGRES_PASSWORD: password },
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();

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

    beforeAll(() => {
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
      expect(address).toMatch(/^127\.0\.0\.1:\d+$/u);

      docker(
        "exec",
        container,
        "sh",
        "-ec",
        "until pg_isready -h 127.0.0.1 -U postgres; do sleep 0.1; done",
      );

      port = Number(address.split(":")[1]);
    }, 60000);

    let database: string;

    function freshDatabase() {
      const name = "journal_" + randomUUID().replaceAll("-", "");
      docker("exec", container, "createdb", "-U", "postgres", "-T", "template0", name);

      return name;
    }

    // Keep archives and every restored copy inside the disposable container.
    function backup() {
      const archive = "/tmp/" + randomUUID();
      docker("exec", container, "pg_dump", "-U", "postgres", "-Fc", "-f", archive, database);

      return async () => {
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
      };
    }

    beforeEach(() => {
      database = freshDatabase();
      db = connect(port, database);
    });

    afterEach(() => db?.dispose());

    afterAll(() => {
      if (container) docker("rm", "-f", container);
    });

    suite({
      backup,
      database: () => db,
      connection: () =>
        Redacted.make(`postgresql://postgres:${password}@127.0.0.1:${port}/${database}`),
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

      async reconnect() {
        await db.dispose();
        db = connect(port, database);
      },
    });
  });
}
