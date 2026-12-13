import { Effect, Result } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import { beforeClientCommands, migrate, initialMigration } from "./migrations.ts";
import { startExecution } from "./postgres.ts";
import { postgresSuite } from "./postgres-fixture.ts";

import { auditHistory } from "./postgres-approvals.ts";

postgresSuite("PostgreSQL journal", ({ database, reconnect }) => {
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
    database().runPromise(
      startExecution(input, ({ actorId, projectId, taskId }) =>
        Effect.succeed({
          actorId,
          projectId,
          target: taskId,
          policy: "v1",
          reason: allowed ? "allow" : "grant",
        }),
      ).pipe(Effect.result),
    );

  const snapshot = () =>
    database().runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        return yield* sql`select r.run_id,r.version,e.execution_id,e.status,j.sequence,j.event,c.receipt,o.event_id
      from tessera_runs r join tessera_executions e using(project_id,run_id)
      join tessera_journal j using(project_id,run_id,execution_id)
      join tessera_receipts c using(event_id) join tessera_outbox o using(event_id)
      order by r.run_id,j.sequence`;
      }),
    );

  test("preserve an existing run through the journal upgrade", async () => {
    expect(await database().runPromise(initialMigration)).toHaveLength(1);

    const sql = await database().runPromise(SqlClient.SqlClient);
    await database().runPromise(sql`insert into tessera_runs values('PROJECT-a','RUN-old',3)`);

    expect(await database().runPromise(migrate)).toHaveLength(4);
    expect(
      await database().runPromise(sql`select version from tessera_runs where run_id='RUN-old'`),
    ).toEqual([{ version: 3 }]);
  });

  test("preserve outstanding approvals while scoping their request keys to the actor", async () => {
    await database().runPromise(beforeClientCommands);

    const sql = await database().runPromise(SqlClient.SqlClient);
    const open = (id: string, actorId: string) =>
      database().runPromise(
        sql`insert into tessera_approvals(project_id,approval_id,request_id,scope,status)
          values('PROJECT-a',${id},'REQUEST-shared',${JSON.stringify({ actorId })}::jsonb,'pending')
          on conflict do nothing returning approval_id`,
      );

    expect(await open("APPROVAL-old", "ACTOR-first")).toHaveLength(1);
    expect(await open("APPROVAL-new", "ACTOR-second")).toHaveLength(0);

    expect(await database().runPromise(migrate)).toHaveLength(1);

    expect(await open("APPROVAL-new", "ACTOR-second")).toHaveLength(1);
    expect(await open("APPROVAL-copy", "ACTOR-first")).toHaveLength(0);

    const rows = await database().runPromise(
      sql`select approval_id,status from tessera_approvals order by approval_id`,
    );
    expect(rows).toEqual([
      { approval_id: "APPROVAL-new", status: "pending" },
      { approval_id: "APPROVAL-old", status: "pending" },
    ]);
  });

  test("a denied start leaves only an audit record across restarts", async () => {
    await database().runPromise(migrate);

    expect(await submit(start, false)).toMatchObject({
      failure: { _tag: "Unauthorized" },
    });
    await reconnect();

    const sql = await database().runPromise(SqlClient.SqlClient);
    expect(await database().runPromise(sql`select run_id from tessera_runs`)).toEqual([]);

    const caller = { actorId: "ACTOR-audit", projectId: start.projectId, role: "auditor" };
    const read = (role: string) =>
      database().runPromise(auditHistory(start.requestId, Effect.succeed({ ...caller, role })));

    await expect(read("operator")).rejects.toThrow();
    expect(await read("auditor")).toMatchObject([
      { reason: "grant", event: "start", result: "denied", actor_id: start.actorId },
    ]);
  });

  test("persist a complete start and retain it across repeated migrations", async () => {
    await database().runPromise(migrate);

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

    expect(await database().runPromise(migrate)).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });

  test("only one writer advances a run at the expected version", async () => {
    await database().runPromise(migrate);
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
    await database().runPromise(migrate);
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
    expect(await database().runPromise(migrate)).toHaveLength(5);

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
    await database().runPromise(migrate);

    const command = {
      ...start,
      runId: "RUN-fault",
      executionId: "EXEC-fault",
      requestId: "REQUEST-fault",
    };

    const sql = await database().runPromise(SqlClient.SqlClient);
    await database().runPromise(
      sql`alter table tessera_outbox add constraint inject_fault check(false) not valid`,
    );

    try {
      expect(await submit(command)).toMatchObject({ failure: { _tag: "SqlError" } });

      expect(
        await database().runPromise(sql`select
        (select count(*)::int from tessera_runs where run_id='RUN-fault') runs,
        (select count(*)::int from tessera_executions where run_id='RUN-fault') executions,
        (select count(*)::int from tessera_journal where run_id='RUN-fault') events,
        (select count(*)::int from tessera_receipts where request_id='REQUEST-fault') receipts`),
      ).toEqual([{ runs: 0, executions: 0, events: 0, receipts: 0 }]);
    } finally {
      await database().runPromise(sql`alter table tessera_outbox drop constraint inject_fault`);
    }

    expect(Result.getOrThrow(await submit(command)).sequence).toBe(1);
  });
});
