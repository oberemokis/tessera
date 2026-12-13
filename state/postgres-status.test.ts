import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Fiber } from "effect";
import { SqlClient } from "effect/sql";
import { beforeEach, afterEach, test, expect } from "vitest";
import { registerProject, provision } from "../workspace/roots.ts";
import { postgresSuite } from "./postgres-fixture.ts";
import { migrate } from "./migrations.ts";
import { startExecution } from "./postgres.ts";
import {
  readOffline,
  repairStatus,
  readStatus,
  notificationsAfter,
  statusPath,
} from "./postgres-status.ts";

const command = {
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

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" },
  });
}

postgresSuite("local run projection", ({ database, reconnect, disconnectDatabase }) => {
  let root: string;
  let state: string;
  const target = () => ({ state, projectId: command.projectId, runId: command.runId });
  const read = () => database().runPromise(readStatus(target()));
  const repair = () => database().runPromise(repairStatus(target()));

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "tessera-projection-")));
    git(root, "init", "-q");
    writeFileSync(join(root, ".gitignore"), "/.tessera/local/\n");
    writeFileSync(join(root, "spec.json"), "{}");
    git(root, "add", ".gitignore", "spec.json");
    git(
      root,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );

    const registration = await Effect.runPromise(registerProject(root));
    state = (await Effect.runPromise(provision(registration, root))).state;

    await database().runPromise(migrate);
    await database().runPromise(
      startExecution(command, ({ actorId, projectId, taskId }) =>
        Effect.succeed({ actorId, projectId, target: taskId, policy: "v1", reason: "allow" }),
      ),
    );
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  async function cancel() {
    const sql = await database().runPromise(SqlClient.SqlClient);
    const event = {
      _tag: "ExecutionCancelled",
      schemaVersion: 1,
      runId: "RUN-a",
      executionId: "EXEC-a",
      actorId: "ACTOR-a",
      eventId: "EVENT-end",
      sequence: 2,
      reason: "stop",
    };

    await database().runPromise(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`update tessera_runs set version=2`;
          yield* sql`update tessera_executions set status='cancelled'`;
          yield* sql`insert into tessera_journal(project_id,run_id,execution_id,sequence,event_id,event)
       values('PROJECT-a','RUN-a','EXEC-a',2,'EVENT-end',${JSON.stringify(event)}::jsonb)`;
          yield* sql`insert into tessera_outbox(event_id) values('EVENT-end')`;
        }),
      ),
    );
  }

  test(
    "rebuild after commit and reconnect, repair a torn file and retain terminal history after tree removal",
    { timeout: 30000 },
    async () => {
      await reconnect();
      expect(await read()).toMatchObject({ health: "degraded", lag: 1 });
      const first = await repair();
      expect(first).toMatchObject({
        health: "current",
        snapshot: { version: 1, tasks: [{ taskId: "TASK-a", status: "running" }] },
      });

      const tree = join(root, ".tessera/local/worktrees/task");
      git(root, "worktree", "add", "-q", "--detach", tree, "HEAD");
      await cancel();

      expect(await read()).toMatchObject({ health: "degraded", lag: 1 });
      writeFileSync(statusPath(target()), '{"version":2');
      await Promise.all([repair(), repair()]);

      git(root, "worktree", "remove", tree);
      expect(await Effect.runPromise(readOffline(target()))).toMatchObject({
        snapshot: { tasks: [{ taskId: "TASK-a", status: "cancelled" }] },
      });

      const status = await read();
      expect(status).toMatchObject({
        health: "current",
        snapshot: { version: 2, tasks: [{ executionId: "EXEC-a", status: "cancelled" }] },
      });
      if (!status.snapshot) throw Error("missing snapshot");

      expect(notificationsAfter(status.snapshot, 0).map((e) => e.sequence)).toEqual([1, 2]);
      expect(notificationsAfter(status.snapshot, 1).map((e) => e.eventId)).toEqual(["EVENT-end"]);
      expect(notificationsAfter(status.snapshot, 2)).toEqual([]);
      expect(git(root, "status", "--porcelain", "--untracked-files=all")).toBe("");
    },
  );

  test("interruption keeps the run locked until the delayed rename finishes", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const sql = await database().runPromise(SqlClient.SqlClient);

    const publisher = database().runFork(
      repairStatus(target(), async (file, text) => {
        entered.resolve();
        await release.promise;

        await file.writeFile(text);
      }),
    );

    await entered.promise;
    publisher.interruptUnsafe();

    try {
      const available = await database().runPromise(
        sql`select run_id from tessera_runs for update skip locked`,
      );
      expect(available).toEqual([]);
    } finally {
      release.resolve();
      await Effect.runPromise(Fiber.await(publisher));
    }

    expect(await read()).toMatchObject({ health: "current", snapshot: { version: 1 } });
    await cancel();
    expect(await repair()).toMatchObject({ health: "current", snapshot: { version: 2 } });
  });

  test("disk full preserves the active snapshot and lag until successful repair", async () => {
    await repair();
    const path = statusPath(target());
    const before = readFileSync(path, "utf8");
    await cancel();

    const full = async () => {
      throw Object.assign(Error("disk full"), { code: "ENOSPC" });
    };
    expect(await database().runPromise(repairStatus(target(), full))).toMatchObject({
      health: "degraded",
      lag: 1,
    });
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(await read()).toMatchObject({ health: "degraded", lag: 1 });
    expect(await repair()).toMatchObject({ health: "current", lag: 0 });
  });

  test("an unavailable journal leaves only a stale read even for an exact snapshot", async () => {
    await repair();
    disconnectDatabase();
    expect(await Effect.runPromise(readOffline(target()))).toMatchObject({
      health: "stale",
      snapshot: { version: 1 },
    });

    expect(await read()).toMatchObject({
      health: "stale",
      dispatch: false,
      snapshot: { version: 1 },
    });
    expect(await repair()).toMatchObject({ health: "stale", dispatch: false });
  });

  test("does not follow a redirected snapshot or publish an incomplete journal", async () => {
    const path = statusPath(target());
    symlinkSync(join(root, "spec.json"), path);
    expect(await repair()).toMatchObject({ health: "degraded" });
    expect(readFileSync(join(root, "spec.json"), "utf8")).toBe("{}");
    unlinkSync(path);

    const sql = await database().runPromise(SqlClient.SqlClient);
    await database().runPromise(sql`update tessera_runs set version=2`);
    expect(await repair()).toMatchObject({ health: "degraded", snapshot: null });
  });
});
