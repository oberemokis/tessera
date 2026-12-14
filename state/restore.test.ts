import { spawn } from "node:child_process";
import { once } from "node:events";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import type { Remote, Run, Ticket } from "../core/guided.ts";
import { client, completedSession, launch, repository } from "../guided-fixture.ts";
import { actGuided, readGuided, startGuided, stepGuided, type GuidedHost } from "../guided.ts";
import { targetFor } from "../orchestration/guided.ts";
import { openCode, type Options } from "../runtime/opencode.ts";
import { migrateOperations } from "../runtime/operations.ts";
import { Reconciliation, Sessions } from "../runtime/runtime.ts";
import { fixture } from "../runtime/service-fixture.ts";
import { provision } from "../workspace/roots.ts";
import { beforeClientCommands, migrate } from "./migrations.ts";
import { readArtifact, storeArtifact } from "./postgres-artifacts.ts";
import { postgresSuite } from "./postgres-fixture.ts";
import { migrateGuided } from "./postgres-guided.ts";
import { readStatus, repairStatus } from "./postgres-status.ts";
import { holdRestore } from "./restore-hold.ts";
import { inspectRestore, type RecoveryPoint } from "./restore.ts";

type Archive = () => Promise<void>;
const owner = { projectId: "PROJECT-a", actorId: "ACTOR-owner" };
const worker = fileURLToPath(new URL("../guided-worker.ts", import.meta.url));

const operationCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`select operation_id from tessera_opencode`;

  return rows.length;
});

const loseReport = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`delete from tessera_evidence where sequence=4`;
  yield* sql`delete from tessera_artifacts where digest in (select report from tessera_guided_steps)`;
});

const reviewReports = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql<{ report: string }>`
    select report from tessera_guided_steps where report is not null order by cursor`;
});

const eraseReview = Effect.fn(function* (digest: string) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update tessera_guided_steps set report=null where report=${digest}`;
  yield* sql`delete from tessera_evidence where digest=${digest}`;
  yield* sql`delete from tessera_artifacts where digest=${digest}`;
});

const loseAttachment = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql<{
    operation_id: string;
  }>`update tessera_opencode set session_id=null returning operation_id`;
});

const loseInputPin = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`delete from tessera_evidence where sequence=2`;
});

const changeVersion = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update dbos.workflow_status set application_version='other'`;
});

const changeEngine = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update dbos.dbos_migrations set version=137`;
});

const changeSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update tessera_migrations set name='other' where migration_id=3`;
});

function observer(host: GuidedHost) {
  return (run: Run, work: Remote, submitted: boolean) => {
    const layer = openCode({
      ...host.service,
      directory: work.lease.path,
      workspace: work.lease.identity,
    });

    return Effect.gen(function* () {
      const target = yield* targetFor(run, work);
      const session = work.session;
      if (!submitted) {
        const sessions = yield* Sessions;

        return (yield* sessions.locate(target)) === session
          ? ("located" as const)
          : ("unknown" as const);
      }

      const resolver = yield* Reconciliation;

      const { state } = yield* resolver.reconcile({ target, session });

      return state === "absent" ? "unknown" : state;
    }).pipe(Effect.provide(layer));
  };
}

postgresSuite("guided recovery", ({ database, backup, reconnect, connection }) => {
  async function restore(archive: Archive) {
    await archive();
    await database().runPromise(holdRestore);
    await reconnect();
  }

  async function approve(options: Options, contents = "approved") {
    const base = repository(options.directory, contents);
    const host = await client(options);
    const lead = await client(options, true);

    await database().runPromise(migrate);
    await database().runPromise(migrateOperations);
    await database().runPromise(migrateGuided);

    const bytes = new TextEncoder().encode("review input");
    const ref = await database().runPromise(storeArtifact(owner, bytes, 60));
    const proposal = { ...launch(base), inputEvidence: ref.digest };
    const first = await database().runPromise(startGuided(host, proposal));
    const { ticket, definition } = await database().runPromise(
      actGuided(lead, first.ticket, "approve"),
    );
    const point = { ticket, registration: definition.registration, workflowId: "guided-restart" };

    return { host, ticket, proposal, point };
  }

  async function runWorker(
    service: Options,
    ticket: Ticket,
    crash: "before" | "after" | "never",
    signal: AbortSignal,
  ) {
    const child = spawn(process.execPath, [worker], {
      cwd: service.directory,
      env: { HOME: dirname(service.directory), PATH: process.env.PATH },
      stdio: ["pipe", "ignore", "ignore"],
      signal,
    });
    const exited = once(child, "exit");

    child.stdin.end(JSON.stringify({ ticket, url: Redacted.value(connection()), service, crash }));
    const [code] = await exited;

    expect(code).toBe({ before: 71, after: 72, never: 0 }[crash]);
  }

  async function checkpoints(options: Options, signal: AbortSignal) {
    const { host, ticket, point } = await approve(options);

    await runWorker(options, ticket, "before", signal);
    const attached = await database().runPromise(readGuided(host, ticket));
    if (attached.progress._tag !== "send") throw Error("Expected attached session");
    const before = backup();

    await runWorker(options, ticket, "after", signal);
    const submitted = await database().runPromise(readGuided(host, ticket));
    expect(submitted.progress).toEqual({ ...attached.progress, _tag: "observe" });
    await database().runPromise(completedSession(host, submitted));
    const after = backup();

    await runWorker(options, ticket, "never", signal);
    const done = await database().runPromise(readGuided(host, ticket));
    if (done.progress._tag !== "succeeded") throw Error("Missing evidence");

    return {
      host,
      point,
      attached,
      submitted,
      before,
      after,
      session: attached.progress.session,
      done,
    };
  }

  const inspect = (host: GuidedHost, point: RecoveryPoint) =>
    database().runPromise(inspectRestore(point, observer(host)));

  async function blocked(host: GuidedHost, ticket: Ticket) {
    await expect(database().runPromise(stepGuided(host, ticket))).rejects.toMatchObject({
      reason: "Uncertain",
    });
  }

  test("roll a restored v4 store forward without replacing artifact bytes", async () => {
    await database().runPromise(beforeClientCommands);
    const original = new TextEncoder().encode("retained input");
    const ref = await database().runPromise(storeArtifact(owner, original, 60));

    await restore(backup());
    expect(await database().runPromise(migrate)).toEqual([[5, "client_commands"]]);
    expect(await database().runPromise(readArtifact(owner, ref))).toEqual(original);
    expect(await database().runPromise(migrate)).toEqual([]);
  }, 30000);

  test("hold an earlier approval even with no operations in the restored ledger", async () => {
    await fixture(async ({ options, calls }) => {
      const { host, ticket, proposal, point } = await approve(options);
      await expect(inspect(host, point)).rejects.toMatchObject({ reason: "Uncertain" });

      const frozen = backup();
      const command = {
        ...proposal.command,
        runId: "RUN-new",
        requestId: "REQUEST-new",
        executionId: "EXEC-new",
      };
      const fresh = { ...proposal, command };

      const started = await database().runPromise(startGuided(host, fresh));
      expect(started.progress._tag).toBe("waiting");
      await database().runPromise(stepGuided(host, ticket));

      await restore(frozen);
      expect(await database().runPromise(operationCount)).toBe(0);

      await blocked(host, ticket);
      for (const input of [fresh, proposal]) {
        await expect(database().runPromise(startGuided(host, input))).rejects.toMatchObject({
          reason: "Uncertain",
        });
      }

      expect(await database().runPromise(operationCount)).toBe(0);
      expect(calls()).toBe(0);
    }, "complete");
  }, 60000);

  type Checkpoints = Awaited<ReturnType<typeof checkpoints>>;

  async function checkStaleFence({ before, attached, host, point, session }: Checkpoints) {
    await restore(before);
    await blocked(host, attached.ticket);
    expect(await inspect(host, point)).toEqual({
      ticket: attached.ticket,
      dispatch: false,
      evidence: "available",
      unmatchedOperations: [],
      sessions: [{ session, submitted: false, state: "located" }],
    });

    const [lost] = await database().runPromise(loseAttachment);
    if (!lost) throw Error("Missing operation");

    expect(await inspect(host, point)).toMatchObject({
      unmatchedOperations: [lost.operation_id],
      sessions: [{ session, submitted: null, state: "unknown" }],
    });
  }

  async function checkSubmitted({ after, submitted, host, point, session }: Checkpoints) {
    await restore(after);
    await blocked(host, submitted.ticket);
    expect(await inspect(host, point)).toEqual({
      ticket: submitted.ticket,
      dispatch: false,
      evidence: "available",
      unmatchedOperations: [],
      sessions: [{ session, submitted: true, state: "completed" }],
    });

    const revoked = { ...host, service: { ...host.service, allow: () => false } };
    expect((await inspect(revoked, point)).sessions).toEqual([
      { session, submitted: true, state: "unknown" },
    ]);

    await database().runPromise(loseInputPin);
    expect((await inspect(host, point)).evidence).toBe("unavailable");
  }

  test("locate a session beyond a stale fence and reconcile a submitted prompt without redispatch", async ({
    signal,
  }) => {
    await fixture(async ({ options, calls }) => {
      const copies = await checkpoints(options, signal);
      expect(calls()).toBe(1);

      await checkStaleFence(copies);
      await checkSubmitted(copies);
      expect(calls()).toBe(1);
    }, "complete");
  }, 90000);

  async function checkErasedReview(
    intact: Archive,
    host: GuidedHost,
    point: RecoveryPoint,
    digest: string,
  ) {
    await restore(intact);
    await database().runPromise(eraseReview(digest));
    await restore(backup());

    expect(await inspect(host, point)).toMatchObject({
      evidence: "unavailable",
      dispatch: false,
    });
  }

  test("detect a lost intermediate or terminal report after exhausting corrections", async ({
    signal,
  }) => {
    await fixture(async ({ options, calls }) => {
      const { host, ticket, point } = await approve(options, "needs correction");
      await runWorker(options, ticket, "never", signal);
      const done = await database().runPromise(readGuided(host, ticket));
      expect(done.progress).toEqual({ _tag: "failed", reason: "exhausted" });

      const reports = await database().runPromise(reviewReports);
      expect(new Set(reports.map(({ report }) => report)).size).toBe(2);
      const intact = backup();

      await restore(intact);
      expect((await inspect(host, point)).evidence).toBe("available");

      for (const { report } of reports) {
        await checkErasedReview(intact, host, point, report);
      }

      expect(calls()).toBe(2);
    }, "complete");
  }, 90000);

  async function checkMissingReport({ host, point, done }: Checkpoints) {
    const { state } = await Effect.runPromise(provision(host.project, host.project.root));
    const target = { state, projectId: done.ticket.projectId, runId: done.ticket.runId };

    await database().runPromise(loseReport);
    await restore(backup());
    expect((await database().runPromise(readStatus(target))).health).toBe("degraded");
    expect(await database().runPromise(repairStatus(target))).toMatchObject({
      health: "current",
      dispatch: false,
      snapshot: { version: 4 },
    });

    expect(await inspect(host, point)).toMatchObject({
      ticket: done.ticket,
      dispatch: false,
      evidence: "unavailable",
    });
    await blocked(host, done.ticket);
  }

  async function checkIdentity({ host, point }: Checkpoints) {
    const otherProject = { ...point, registration: "0".repeat(64) };
    await expect(inspect(host, otherProject)).rejects.toMatchObject({ reason: "snapshot" });

    const otherInvocation = { ...point, ticket: { ...point.ticket, cursor: 1 } };
    await expect(inspect(host, otherInvocation)).rejects.toMatchObject({ reason: "workflow" });
  }

  async function checkVersions({ host, point, after }: Checkpoints) {
    for (const [change, reason] of [
      [changeVersion, "workflow"],
      [changeEngine, "schema"],
      [changeSchema, "schema"],
    ] as const) {
      await restore(after);
      await database().runPromise(change);
      await restore(backup());

      await expect(inspect(host, point)).rejects.toMatchObject({ reason });
      await blocked(host, point.ticket);
    }
  }

  test("surface a lost report even after projection repair, reject foreign snapshots and version drift", async ({
    signal,
  }) => {
    await fixture(async ({ options, calls }) => {
      const copies = await checkpoints(options, signal);

      await checkMissingReport(copies);
      await checkIdentity(copies);
      await checkVersions(copies);
      expect(calls()).toBe(1);
    }, "complete");
  }, 90000);
});
