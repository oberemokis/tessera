import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { PgClient } from "@effect/sql-pg";
import { Effect, ManagedRuntime, Redacted, Result } from "effect";
import { SqlClient } from "effect/sql";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { migrate, initialMigration } from "./migrations.ts";
import { startExecution } from "./postgres.ts";

// Never accept a database URL from the caller: these tests inject destructive faults.
describe.runIf(process.env.TESSERA_TEST_POSTGRES === "1")("PostgreSQL journal", () => {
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

  beforeEach(() => {
    const database = "journal_" + randomUUID().replaceAll("-", "");
    docker("exec", container, "createdb", "-U", "postgres", database);

    db = connect(port, database);
  });

  afterEach(() => db?.dispose());

  afterAll(() => {
    if (container) docker("rm", "-f", container);
  });

  const start = {
    _tag: "StartExecution",
    schemaVersion: 1,
    projectId: "PROJECT-a",
    actorId: "ACTOR-a",
    requestId: "REQUEST-1",
    runId: "RUN-a",
    executionId: "EXEC-a",
    taskId: "TASK-a",
    expectedVersion: 0,
  };

  const submit = (input: unknown, allowed = true) =>
    db.runPromise(startExecution(input, () => Effect.succeed(allowed)).pipe(Effect.result));

  const snapshot = () =>
    db.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        return yield* sql`select r.run_id,r.version,e.execution_id,e.status,j.sequence,j.event,c.receipt,o.event_id
      from tessera_runs r join tessera_executions e using(project_id,run_id)
      join tessera_journal j using(project_id,run_id,execution_id)
      join tessera_receipts c using(event_id) join tessera_outbox o using(event_id)
      order by r.run_id,j.sequence`;
      }),
    );

  test("deny starts before writing and upgrade a populated journal without data loss", async () => {
    expect(await db.runPromise(initialMigration)).toHaveLength(1);

    expect(await submit(start, false)).toMatchObject({
      failure: { _tag: "Unauthorized" },
    });
    expect(await snapshot()).toEqual([]);

    const lost = Result.getOrThrow(await submit(start));
    expect(lost).toMatchObject({ runId: "RUN-a", executionId: "EXEC-a", sequence: 1 });

    const before = await snapshot();
    expect(before).toMatchObject([
      {
        version: 1,
        status: "running",
        receipt: lost,
        event_id: lost.eventId,
        event: { _tag: "ExecutionStarted", taskId: "TASK-a", sequence: 1 },
      },
    ]);

    expect(await db.runPromise(migrate)).toHaveLength(1);
    expect(await db.runPromise(migrate)).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });

  test("only one writer advances a run at the expected version", async () => {
    await db.runPromise(migrate);
    Result.getOrThrow(await submit(start));

    const race = await Promise.all(
      ["b", "c"].map((key) =>
        submit({
          ...start,
          requestId: `REQUEST-${key}`,
          executionId: `EXEC-${key}`,
          expectedVersion: 1,
        }),
      ),
    );

    expect(race.filter(Result.isSuccess)).toHaveLength(1);
    expect(race.filter(Result.isFailure).map((r) => r.failure)).toMatchObject([
      { _tag: "VersionConflict", actualVersion: 2 },
    ]);

    expect(await snapshot()).toMatchObject([
      { sequence: 1, version: 2 },
      { sequence: 2, version: 2 },
    ]);
  });

  test("replay the original receipt after the run advances and recheck access", async () => {
    await db.runPromise(migrate);
    const lost = Result.getOrThrow(await submit(start));

    Result.getOrThrow(
      await submit({
        ...start,
        requestId: "REQUEST-next",
        executionId: "EXEC-next",
        expectedVersion: 1,
      }),
    );

    expect(Result.getOrThrow(await submit({ ...start }))).toEqual(lost);
    expect(await submit(start, false)).toMatchObject({ failure: { _tag: "Unauthorized" } });

    expect(await submit({ ...start, taskId: "TASK-other" })).toMatchObject({
      failure: { _tag: "RequestConflict" },
    });

    expect(await snapshot()).toMatchObject([
      { sequence: 1, version: 2 },
      { sequence: 2, version: 2 },
    ]);
  });

  test("concurrent retries share one result and the request key is scoped to project and actor", async () => {
    expect(await db.runPromise(migrate)).toHaveLength(2);

    const command = {
      ...start,
      runId: "RUN-retry",
      executionId: "EXEC-retry",
      requestId: "REQUEST-retry",
    };

    const receipts = await Promise.all([submit(command), submit(command)]);
    expect(Result.getOrThrow(receipts[0])).toEqual(Result.getOrThrow(receipts[1]));

    Result.getOrThrow(await submit({ ...command, projectId: "PROJECT-b" }));
    Result.getOrThrow(
      await submit({
        ...command,
        actorId: "ACTOR-b",
        runId: "RUN-other",
        executionId: "EXEC-other",
      }),
    );

    expect((await snapshot()).filter((row) => row.run_id === "RUN-retry")).toHaveLength(2);
  });

  test("an outbox failure rolls back every write and leaves the key reusable", async () => {
    await db.runPromise(migrate);

    const command = {
      ...start,
      runId: "RUN-fault",
      executionId: "EXEC-fault",
      requestId: "REQUEST-fault",
    };

    const sql = await db.runPromise(SqlClient.SqlClient);
    await db.runPromise(
      sql`alter table tessera_outbox add constraint inject_fault check(false) not valid`,
    );

    try {
      expect(await submit(command)).toMatchObject({ failure: { _tag: "SqlError" } });

      expect(
        await db.runPromise(sql`select
        (select count(*)::int from tessera_runs where run_id='RUN-fault') runs,
        (select count(*)::int from tessera_executions where run_id='RUN-fault') executions,
        (select count(*)::int from tessera_journal where run_id='RUN-fault') events,
        (select count(*)::int from tessera_receipts where request_id='REQUEST-fault') receipts`),
      ).toEqual([{ runs: 0, executions: 0, events: 0, receipts: 0 }]);
    } finally {
      await db.runPromise(sql`alter table tessera_outbox drop constraint inject_fault`);
    }

    expect(Result.getOrThrow(await submit(command)).sequence).toBe(1);
  });
});
