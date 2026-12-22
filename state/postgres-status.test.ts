import { fixtureGit } from "../workspace/git-fixture.ts";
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
import { SqlClient, type SqlConnection } from "effect/sql";
import { beforeEach, afterEach, test, expect } from "vitest";
import { registerProject, provision } from "../workspace/roots.ts";
import { postgresSuite } from "./postgres-fixture.ts";
import { migrate } from "./migrations.ts";
import { startExecution } from "./postgres.ts";
import { allowTestStart } from "./start-fixture.ts";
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

/** Run Git synchronously in the supplied directory, returning UTF-8 output or throwing on failure. */
function git(cwd: string, ...args: string[]) {
  return fixtureGit(cwd, cwd, ...args);
}

postgresSuite(
  "local run projection",
  /** Local snapshots track committed run history and report degraded or stale status. */
  function verifyLocalRunStatus({ database, reconnect, disconnectDatabase }) {
    let root: string;
    let state: string;

    /** Return the state directory, project ID, and run ID for status operations. */
    const target = () => ({
      state,
      projectId: command.projectId,
      runId: command.runId,
    });

    /** Read the test run's status without changing its local snapshot. */
    const read = () => database().runPromise(readStatus(target()));

    /** Persisted run health and dispatch state returned by the live status reader. */
    type StatusSnapshot = Awaited<ReturnType<typeof read>>;

    /** Repair the test run's local snapshot from its committed journal. */
    const repair = () => database().runPromise(repairStatus(target()));

    beforeEach(
      /** Create a Git project, provision state, migrate the database, and start execution. */
      async function prepareRunningProject() {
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

        await database().runPromise(startExecution(command, allowTestStart));
      },
    );

    afterEach(
      /** Remove the temporary project directory and all its contents. */
      function removeTestProject() {
        return rmSync(root, {
          recursive: true,
          force: true,
        });
      },
    );

    /** Commit the execution cancellation with its journal event and outbox entry. */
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
          Effect.gen(
            /** Set every run to version 2, cancel all executions, and record the cancellation. */
            function* recordExecutionCancellation() {
              yield* sql`update tessera_runs set version=2`;

              yield* sql`update tessera_executions set status='cancelled'`;

              yield* sql`insert into tessera_journal(project_id,run_id,execution_id,sequence,event_id,event)
       values('PROJECT-a','RUN-a','EXEC-a',2,'EVENT-end',${JSON.stringify(event)}::jsonb)`;

              yield* sql`insert into tessera_outbox(event_id) values('EVENT-end')`;
            },
          ),
        ),
      );
    }

    test(
      "rebuild after commit and reconnect, repair a torn file and retain terminal history after tree removal",
      {
        timeout: 30000,
      },

      /** Repairs after reconnection and file truncation preserve cancellation history through worktree removal. */
      async function recoverTornRunSnapshot() {
        await reconnect();

        expectStatusSnapshot(await read(), {
          health: "degraded",
          lag: 1,
        });

        const first = await repair();

        expectStatusSnapshot(first, {
          health: "current",
          snapshot: {
            version: 1,
            tasks: [
              {
                taskId: "TASK-a",
                status: "running",
              },
            ],
          },
        });

        const tree = join(root, ".tessera/local/worktrees/task");

        git(root, "worktree", "add", "-q", "--detach", tree, "HEAD");

        await cancel();

        expectStatusSnapshot(await read(), {
          health: "degraded",
          lag: 1,
        });

        writeFileSync(statusPath(target()), '{"version":2');

        await Promise.all([repair(), repair()]);

        git(root, "worktree", "remove", tree);

        expectStatusSnapshot(await Effect.runPromise(readOffline(target())), {
          snapshot: {
            tasks: [
              {
                taskId: "TASK-a",
                status: "cancelled",
              },
            ],
          },
        });

        const status = await read();

        expectStatusSnapshot(status, {
          health: "current",
          snapshot: {
            version: 2,
            tasks: [
              {
                executionId: "EXEC-a",
                status: "cancelled",
              },
            ],
          },
        });
        if (!status.snapshot) {
          throw Error("missing snapshot");
        }

        /** Return the notification's sequence number within the run. */
        function notificationSequence(e: ReturnType<typeof notificationsAfter>[number]) {
          return e.sequence;
        }

        /** Report notification positions from the start of the journal. */
        function initialSequences(head: Parameters<typeof notificationsAfter>[0]) {
          return notificationsAfter(head, 0).map(notificationSequence);
        }

        expectBothNotificationsInOrder(initialSequences(status.snapshot), [1, 2]);

        /** Return the event identifier from this run notification. */
        function notificationEventId(e: ReturnType<typeof notificationsAfter>[number]) {
          return e.eventId;
        }

        /** Identify events after the saved position. */
        function resumedEventIds(head: Parameters<typeof notificationsAfter>[0]) {
          return notificationsAfter(head, 1).map(notificationEventId);
        }

        expectOnlyCancellationNotification(resumedEventIds(status.snapshot), ["EVENT-end"]);

        expectNoRemainingNotifications(notificationsAfter(status.snapshot, 2), []);

        expectCleanWorkingTree(git(root, "status", "--porcelain", "--untracked-files=all"), "");
      },
    );

    /**
     * Check the relevant health and snapshot fields returned to a reader.
     * @param observed - Status read from the selected source.
     * @param expected - Required status fields.
     * @returns Nothing; a mismatch fails the test.
     */
    function expectStatusSnapshot(observed: StatusSnapshot, expected: object) {
      expect(observed).toMatchObject(expected);
    }

    /** Starting at cursor 0 returns notification sequences 1 and 2 in order. */
    function expectBothNotificationsInOrder(
      observed: readonly number[],
      expected: readonly number[],
    ) {
      expect(observed).toEqual(expected);
    }

    /** After sequence 1, subscribers receive only the cancellation event. */
    function expectOnlyCancellationNotification(observed: unknown, expected: readonly string[]) {
      expect(observed).toEqual(expected);
    }

    /** Cursor 2 returns no further run notifications. */
    function expectNoRemainingNotifications(observed: unknown, expected: readonly []) {
      expect(observed).toEqual(expected);
    }

    /** Git reports neither tracked changes nor untracked files after repair. */
    function expectCleanWorkingTree(observed: string, expected: string) {
      expect(observed).toBe(expected);
    }

    test(
      "interruption keeps the run locked until the delayed rename finishes",
      /** An interrupted repair holds the run lock until the delayed rename finishes. */
      async function retainRunLockDuringInterruption() {
        const entered = Promise.withResolvers<void>();

        const release = Promise.withResolvers<void>();

        const sql = await database().runPromise(SqlClient.SqlClient);

        const publisher = database().runFork(
          repairStatus(
            target(),
            /** Signal readiness, wait for release, then write the supplied snapshot text. */
            async function delaySnapshotWrite(file, text) {
              entered.resolve();

              await release.promise;

              await file.writeFile(text);
            },
          ),
        );

        await entered.promise;

        publisher.interruptUnsafe();

        try {
          const available = await database().runPromise(
            sql`select run_id from tessera_runs for update skip locked`,
          );

          expectRunStillLocked(available, []);
        } finally {
          release.resolve();

          await Effect.runPromise(Fiber.await(publisher));
        }

        expectStatusSnapshot(await read(), {
          health: "current",
          snapshot: {
            version: 1,
          },
        });

        await cancel();

        expectStatusSnapshot(await repair(), {
          health: "current",
          snapshot: {
            version: 2,
          },
        });
      },
    );

    /** A query that skips locked rows finds no runs after interruption. */
    function expectRunStillLocked(observed: readonly SqlConnection.Row[], expected: readonly []) {
      expect(observed).toEqual(expected);
    }

    test(
      "disk full preserves the active snapshot and lag until successful repair",
      /** A full disk leaves the snapshot unchanged and one event behind until repair. */
      async function preserveSnapshotOnDiskFull() {
        await repair();

        const path = statusPath(target());

        const before = readFileSync(path, "utf8");

        await cancel();

        /** Reject the snapshot write with an ENOSPC disk space error. */
        const full = async () => {
          throw Object.assign(Error("disk full"), {
            code: "ENOSPC",
          });
        };

        expectStatusSnapshot(await database().runPromise(repairStatus(target(), full)), {
          health: "degraded",
          lag: 1,
        });

        expectUnchangedSnapshotFile(readFileSync(path, "utf8"), before);

        expectStatusSnapshot(await read(), {
          health: "degraded",
          lag: 1,
        });

        expectStatusSnapshot(await repair(), {
          health: "current",
          lag: 0,
        });
      },
    );

    /** The failed repair leaves the original snapshot file contents unchanged. */
    function expectUnchangedSnapshotFile(observed: string, expected: string) {
      expect(observed).toBe(expected);
    }

    test(
      "an unavailable journal leaves only a stale read even for an exact snapshot",
      /** Without the journal, even an exact snapshot remains stale and cannot authorize dispatch. */
      async function markDisconnectedSnapshotStale() {
        await repair();

        disconnectDatabase();

        expectStatusSnapshot(await Effect.runPromise(readOffline(target())), {
          health: "stale",
          snapshot: {
            version: 1,
          },
        });

        expectStatusSnapshot(await read(), {
          health: "stale",
          dispatch: false,
          snapshot: {
            version: 1,
          },
        });

        expectStatusSnapshot(await repair(), {
          health: "stale",
          dispatch: false,
        });
      },
    );

    test(
      "does not follow a redirected snapshot or publish an incomplete journal",
      /** Repair neither follows snapshot symlinks nor publishes incomplete journal history. */
      async function rejectRedirectsAndJournalGaps() {
        const path = statusPath(target());

        symlinkSync(join(root, "spec.json"), path);

        expectStatusSnapshot(await repair(), {
          health: "degraded",
        });

        expectUntouchedLinkTarget(readFileSync(join(root, "spec.json"), "utf8"), "{}");

        unlinkSync(path);

        const sql = await database().runPromise(SqlClient.SqlClient);

        await database().runPromise(sql`update tessera_runs set version=2`);

        expectStatusSnapshot(await repair(), {
          health: "degraded",
          snapshot: null,
        });
      },
    );

    /** Repair preserves the linked project specification's empty JSON object. */
    function expectUntouchedLinkTarget(observed: string, expected: string) {
      expect(observed).toBe(expected);
    }
  },
);
