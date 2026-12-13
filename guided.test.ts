import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect, Redacted, Schedule } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import type { Run, Ticket } from "./core/guided.ts";
import { actGuided, readGuided, startGuided, stepGuided, type GuidedHost } from "./guided.ts";
import { client, launch } from "./guided-fixture.ts";
import { targetFor } from "./orchestration/guided.ts";
import { Reconciliation } from "./runtime/runtime.ts";
import { openCode, type Options } from "./runtime/opencode.ts";
import { migrateOperations } from "./runtime/operations.ts";
import { fixture } from "./runtime/service-fixture.ts";
import { migrate } from "./state/migrations.ts";
import { postgresSuite } from "./state/postgres-fixture.ts";
import { migrateGuided } from "./state/postgres-guided.ts";

function repository(cwd: string, contents: string) {
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      env: { PATH: process.env.PATH, HOME: dirname(cwd), GIT_CONFIG_NOSYSTEM: "1" },
      encoding: "utf8",
    }).trim();

  git("init", "-q");
  writeFileSync(join(cwd, ".gitignore"), "/.tessera/local/\n");
  writeFileSync(join(cwd, "fixture.txt"), contents);

  git("add", ".gitignore", "fixture.txt", "opencode.jsonc");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "fixture",
  );

  return git("rev-parse", "HEAD");
}

const worker = fileURLToPath(new URL("./guided-worker.ts", import.meta.url));

async function restart(
  service: Options,
  connection: Redacted.Redacted<string>,
  ticket: Ticket,
  crash: string,
  signal: AbortSignal,
) {
  const child = spawn(process.execPath, [worker], {
    cwd: service.directory,
    env: { HOME: dirname(service.directory), PATH: process.env.PATH },
    stdio: ["pipe", "ignore", "ignore"],
    signal,
  });
  const exited = once(child, "exit");

  child.stdin.end(JSON.stringify({ ticket, url: Redacted.value(connection), service, crash }));

  const [code, reason] = await exited;
  if (code === null) throw Error(`Worker ${crash} terminated by ${reason}`);

  return code;
}

const completedSession = Effect.fn(function* (host: GuidedHost, run: Run) {
  const work = run.progress;
  if (work._tag !== "interrupt" && work._tag !== "observe") throw Error("Expected pending work");

  const target = yield* targetFor(run, work);
  const layer = openCode({
    ...host.service,
    directory: work.lease.path,
    workspace: work.lease.identity,
  });
  const query = Effect.gen(function* () {
    const resolver = yield* Reconciliation;

    return yield* resolver.reconcile({ target, session: work.session });
  });

  const result = yield* query.pipe(
    Effect.repeat({
      while: (r) => r.state === "running" || r.state === "unknown",
      times: 50,
      schedule: Schedule.spaced(100),
    }),
    Effect.provide(layer),
  );
  if (result.state !== "completed") throw Error(`Expected completed session, got ${result.state}`);

  return result.reference;
});

const receipts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const journal = yield* sql<{ tag: string }>`select event->>'_tag' as tag
 from tessera_journal join tessera_outbox using(event_id) order by sequence`;
  const reports = yield* sql<{ digest: string }>`select a.digest from tessera_artifacts a
 join tessera_evidence using(project_id,owner_id,digest)
 where a.digest=encode(sha256(a.content),'hex')`;
  const submissions = yield* sql<{
    operation_id: string;
  }>`select operation_id from tessera_opencode where submitted`;

  return {
    journal: journal.map((row) => row.tag),
    reports: reports.map((row) => row.digest),
    submissions,
  };
});

postgresSuite("guided delivery", ({ database, reconnect, connection }) => {
  async function migrateDatabase() {
    await database().runPromise(migrate);
    await database().runPromise(migrateOperations);
    await database().runPromise(migrateGuided);
  }

  async function begin(options: Options, contents = "approved") {
    const base = repository(options.directory, contents);
    const host = await client(options);
    await migrateDatabase();

    const first = await database().runPromise(startGuided(host, launch(base)));

    return { first, base, host };
  }

  const read = (host: GuidedHost, ticket: Ticket) =>
    database().runPromise(readGuided(host, ticket));
  const step = (host: GuidedHost, ticket: Ticket) =>
    database().runPromise(stepGuided(host, ticket));
  const act = (host: GuidedHost, ticket: Ticket, action: Parameters<typeof actGuided>[2]) =>
    database().runPromise(actGuided(host, ticket, action));

  async function approve(options: Options, ticket: Ticket) {
    const approver = await client(options, true);

    return act(approver, ticket, "approve");
  }

  async function waitForApproval(options: Options) {
    const { first, base, host } = await begin(options);
    expect(first.progress._tag).toBe("waiting");
    expect(await step(host, first.ticket)).toEqual(first.ticket);

    await expect(act(host, first.ticket, "approve")).rejects.toMatchObject({ reason: "Denied" });

    const edited = launch(base, 1);
    await reconnect();
    const next = await client(options);
    const conflict = await database().runPromise(Effect.result(startGuided(next, edited)));
    expect(conflict).toMatchObject({ _tag: "Failure", failure: { reason: "Stale" } });

    const pending = await read(next, first.ticket);
    expect(pending).toEqual(first);
    expect(pending.definition.snapshot.profile.orchestrator.maxAttempts).toBe(2);
    expect(await step(next, pending.ticket)).toEqual(first.ticket);

    return pending.ticket;
  }

  async function pauseAndResume(options: Options, ticket: Ticket) {
    const ready = await approve(options, ticket);
    const operator = await client(options);
    const paused = await act(operator, ready.ticket, "pause");
    expect(paused.progress._tag).toBe("paused");

    await reconnect();
    const next = await client(options);
    expect(await step(next, paused.ticket)).toEqual(paused.ticket);
    const stale = await database().runPromise(
      Effect.result(actGuided(next, ready.ticket, "cancel")),
    );
    expect(stale).toMatchObject({ _tag: "Failure", failure: { reason: "Stale" } });

    const resumed = await act(next, paused.ticket, "resume");
    const denied = { ...next, policy: () => ({ ...next.policy(), requiredChecks: ["new-check"] }) };
    const blocked = await database().runPromise(Effect.result(stepGuided(denied, resumed.ticket)));
    expect(blocked).toMatchObject({ _tag: "Failure", failure: { reason: "Denied" } });

    const changed = {
      ...next,
      service: { ...next.service, model: { ...options.model, id: "other" } },
    };
    await expect(step(changed, resumed.ticket)).rejects.toMatchObject({ reason: "Drift" });
    expect(await read(next, resumed.ticket)).toEqual(resumed);

    return { next, ticket: resumed.ticket };
  }

  test("replay one DBOS workflow across two crashes without reselecting or dispatching twice", async ({
    signal,
  }) => {
    await fixture(async (service) => {
      const { options } = service;
      const pending = await waitForApproval(options);
      const { next, ticket } = await pauseAndResume(options, pending);
      expect(service.calls()).toBe(0);

      expect(await restart(options, connection(), ticket, "before", signal)).toBe(71);
      const attached = await read(next, ticket);
      expect(attached.progress._tag).toBe("send");
      expect(service.calls()).toBe(0);

      expect(await restart(options, connection(), ticket, "after", signal)).toBe(72);
      const submitted = await read(next, ticket);
      expect(submitted.progress).toEqual({ ...attached.progress, _tag: "observe" });

      await database().runPromise(completedSession(next, submitted));
      expect(await restart(options, connection(), ticket, "never", signal)).toBe(0);
      const done = await read(next, ticket);
      expect(done.progress._tag).toBe("succeeded");
      if (done.progress._tag !== "succeeded") throw Error("Missing evidence");

      const proof = await database().runPromise(receipts);
      expect(proof.journal).toEqual([
        "ExecutionStarted",
        "ApprovalRequested",
        "ApprovalGranted",
        "ExecutionSucceeded",
      ]);
      expect(proof.reports).toEqual([done.progress.evidence]);
      expect(proof.submissions).toHaveLength(1);
      expect(service.calls()).toBe(1);

      await expect(act(next, done.ticket, "cancel")).rejects.toMatchObject({ reason: "Stale" });
    }, "complete");
  }, 120000);

  function settle(host: GuidedHost, ticket: Ticket) {
    const tick = Effect.gen(function* () {
      const current = yield* readGuided(host, ticket);
      yield* stepGuided(host, current.ticket);

      return yield* readGuided(host, ticket);
    });

    return database().runPromise(
      tick.pipe(
        Effect.repeat({
          while: (run) => !["succeeded", "failed", "cancelled"].includes(run.progress._tag),
          times: 35,
          schedule: Schedule.spaced(100),
        }),
      ),
    );
  }

  test("preserve a rejected start audit without opening an execution", async () => {
    await fixture(async ({ options }) => {
      const base = repository(options.directory, "approved");
      const host = await client(options);
      await migrateDatabase();

      const rejected: GuidedHost = {
        ...host,
        authorize: ({ actorId, projectId, taskId }) =>
          Effect.succeed({
            actorId,
            projectId,
            target: taskId,
            policy: "v1",
            reason: "grant",
          }),
      };
      const result = await database().runPromise(
        Effect.result(startGuided(rejected, launch(base))),
      );
      expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "Denied" } });

      const decisions = await database().runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;

          return yield* sql`select result,reason from tessera_audit where event='start'`;
        }),
      );
      expect(decisions).toEqual([{ result: "denied", reason: "grant" }]);
      expect((await database().runPromise(receipts)).journal).toEqual([]);
    });
  }, 30000);

  test("block a second check when the first reply is lost", async () => {
    await fixture(async (service) => {
      const { first, host } = await begin(service.options);
      const ready = await approve(service.options, first.ticket);
      const attempts: string[] = [];

      const lost: GuidedHost = {
        ...host,
        test: async (plan) => {
          attempts.push(plan.trial);
          await host.test(plan);

          throw Error("Lost check reply");
        },
      };

      await expect(settle(lost, ready.ticket)).rejects.toMatchObject({ reason: "Uncertain" });
      await reconnect();

      const pending = await read(host, ready.ticket);
      expect(pending.progress._tag).toBe("checking");
      await expect(step(lost, pending.ticket)).rejects.toMatchObject({ reason: "Uncertain" });
      expect(attempts).toHaveLength(1);

      const proof = await database().runPromise(receipts);
      expect(proof.journal.at(-1)).toBe("ApprovalGranted");
      expect(proof.reports).toEqual([]);
      expect(service.calls()).toBe(1);
    }, "complete");
  }, 60000);

  test("exhaust two fresh failed checks on distinct attempts and pin both reports", async () => {
    await fixture(async (service) => {
      const { first, host } = await begin(service.options, "needs correction");
      const ready = await approve(service.options, first.ticket);
      const done = await settle(host, ready.ticket);

      expect(done.progress).toEqual({ _tag: "failed", reason: "exhausted" });
      const proof = await database().runPromise(receipts);
      expect(proof.journal.at(-1)).toBe("ExecutionFailed");
      expect(proof.reports).toHaveLength(2);
      expect(new Set(proof.submissions.map((row) => row.operation_id)).size).toBe(2);
      expect(service.prompts()).toBe(2);
      expect(service.calls()).toBe(2);
    }, "complete");
  }, 60000);

  test("a successful prompt with no fresh measurements cannot pass", async () => {
    await fixture(async (service) => {
      const { first, host } = await begin(service.options);
      const ready = await approve(service.options, first.ticket);
      const done = await settle({ ...host, test: async () => [] }, ready.ticket);

      expect(done.progress).toEqual({ _tag: "failed", reason: "inconclusive" });
      expect(service.calls()).toBe(1);
      expect((await database().runPromise(receipts)).journal.at(-1)).toBe("ExecutionFailed");
    }, "complete");
  }, 60000);

  async function prepareSubmission(options: Options) {
    const { first, host } = await begin(options);
    const ready = await approve(options, first.ticket);
    const open = await step(host, ready.ticket);
    const send = await step(host, open);

    return { host, send };
  }

  async function submitPrompt(options: Options) {
    const { host, send } = await prepareSubmission(options);
    const observe = await step(host, send);

    return { host, observe };
  }

  function revoked(host: GuidedHost): GuidedHost {
    return {
      ...host,
      authority: (scope) =>
        Effect.succeed({
          caller: { actorId: scope.actorId, projectId: scope.projectId, role: "operator" },
          live: scope,
          access: {},
        }),
      policy: () => ({ ...host.policy(), capabilities: ["observe", "requestCancellation"] }),
    };
  }

  const denials = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql`select event, reason from tessera_audit where result='denied' order by id`;
  });

  test.each(["approval", "policy"] as const)(
    "finish a returned check if %s changes before the report is committed",
    async (reason) => {
      await fixture(async (service) => {
        const { first, host } = await begin(service.options);
        const ready = await approve(service.options, first.ticket);
        const attempts: string[] = [];

        const changed: GuidedHost = {
          ...host,
          test: async (plan) => {
            const result = await host.test(plan);
            attempts.push(plan.trial);

            return result;
          },
          authority: (scope, event) =>
            (attempts.length && reason === "approval" ? revoked(host) : host).authority(
              scope,
              event,
            ),
          policy: () => (attempts.length ? revoked(host) : host).policy(),
        };

        await expect(settle(changed, ready.ticket)).rejects.toMatchObject({ reason: "Denied" });
        await reconnect();

        const done = await read(host, ready.ticket);
        expect(done.progress).toEqual({ _tag: "failed", reason });
        expect(await step(host, done.ticket)).toEqual(done.ticket);

        const proof = await database().runPromise(receipts);
        expect(proof.journal.at(-1)).toBe("ExecutionFailed");
        expect(proof.reports).toEqual([]);
        expect(proof.submissions).toHaveLength(1);
        expect(attempts).toEqual(proof.submissions.map((row) => row.operation_id));
        expect(service.calls()).toBe(1);

        if (reason === "approval")
          expect(await database().runPromise(denials)).toContainEqual({
            event: "retry",
            reason: "invalid",
          });
      }, "complete");
    },
    60000,
  );

  test("finish a waiting run when the assigned approver must revoke the plan", async () => {
    await fixture(async (service) => {
      const { first, host } = await begin(service.options);
      const approver = await client(service.options, true);

      const changed: GuidedHost = {
        ...approver,
        authority: (scope) =>
          Effect.succeed({
            caller: { actorId: scope.approverId, projectId: scope.projectId, role: "approver" },
            live: { ...scope, policy: "v2" },
            access: {},
          }),
      };

      await expect(act(changed, first.ticket, "approve")).rejects.toMatchObject({
        reason: "Denied",
      });
      await reconnect();

      const closed = await read(host, first.ticket);
      expect(closed.progress).toEqual({ _tag: "failed", reason: "approval" });
      await expect(act(approver, closed.ticket, "approve")).rejects.toMatchObject({
        reason: "Stale",
      });

      const proof = await database().runPromise(receipts);
      expect(proof.journal).toEqual(["ExecutionStarted", "ApprovalRequested", "ExecutionFailed"]);
      expect(proof.submissions).toEqual([]);
      expect(await database().runPromise(denials)).toEqual([{ event: "approve", reason: "stale" }]);
      expect(service.calls()).toBe(0);
    });
  }, 30000);

  test("recheck the grant after runtime lookup before committing a submission", async () => {
    await fixture(async (service) => {
      const { host, send } = await prepareSubmission(service.options);
      let revokedDuringLookup = false;

      const changed: GuidedHost = {
        ...host,
        policy: () => (revokedDuringLookup ? revoked(host) : host).policy(),
        authority: (scope, event) =>
          (revokedDuringLookup ? revoked(host) : host).authority(scope, event),
        service: {
          ...host.service,
          fetch: async (input, init) => {
            const response = await (host.service.fetch ?? fetch)(input, init);
            revokedDuringLookup = true;

            return response;
          },
        },
      };

      await expect(step(changed, send)).rejects.toMatchObject({ reason: "Denied" });
      await reconnect();

      // Restoring both policy and authority cannot restore the invalidated approval.
      await expect(step(host, send)).rejects.toMatchObject({ reason: "Denied" });
      expect((await read(host, send)).ticket).toEqual(send);
      expect(await database().runPromise(denials)).toEqual([
        { event: "retry", reason: "invalid" },
        { event: "retry", reason: "conflict" },
      ]);
      expect((await database().runPromise(receipts)).submissions).toEqual([]);
      expect(service.prompts()).toBe(0);
      expect(service.calls()).toBe(0);
    });
  }, 60000);

  test("stop only the owned session after repository write access is revoked", async () => {
    await fixture(async (service) => {
      const { host, observe } = await submitPrompt(service.options);
      await service.waitForRequest();

      const approver = await client(service.options, true);
      await expect(act(approver, observe, "cancel")).rejects.toMatchObject({ reason: "Denied" });

      const operator = revoked(host);

      await expect(step(operator, observe)).rejects.toMatchObject({ reason: "Denied" });
      await reconnect();

      await expect(step(host, observe)).rejects.toMatchObject({ reason: "Denied" });
      expect(await database().runPromise(denials)).toContainEqual({
        event: "retry",
        reason: "invalid",
      });

      const requested = await act(operator, observe, "cancel");
      expect(requested.progress._tag).toBe("interrupt");
      await reconnect();

      const done = await settle(operator, requested.ticket);

      expect(done.progress).toEqual({ _tag: "cancelled", late: null });
      expect((await database().runPromise(receipts)).journal.at(-1)).toBe("ExecutionCancelled");
      expect(service.prompts()).toBe(1);
    });
  }, 60000);

  test("recover a crash before interrupt without silently repeating an uncertain stop", async ({
    signal,
  }) => {
    await fixture(async (service) => {
      const { options } = service;
      const { host, observe } = await submitPrompt(options);
      await service.waitForRequest();

      const requested = await act(host, observe, "cancel");
      expect(await restart(options, connection(), requested.ticket, "interrupt", signal)).toBe(73);
      await reconnect();

      const operator = revoked(host);
      const pending = await read(operator, observe);
      expect(pending.progress._tag).toBe("cancelling");
      await expect(step(operator, pending.ticket)).rejects.toMatchObject({ reason: "Uncertain" });
      expect(await read(operator, observe)).toEqual(pending);

      const confirmed = await act(operator, pending.ticket, "cancel");
      const done = await settle(operator, confirmed.ticket);

      expect(done.progress).toEqual({ _tag: "cancelled", late: null });
      expect(service.calls()).toBe(1);
      expect(service.prompts()).toBe(1);
    });
  }, 120000);

  test.each(["complete", "hold"] as const)(
    "cancel during %s and drain the original session",
    async (reply) => {
      await fixture(async (service) => {
        const { host, observe } = await submitPrompt(service.options);
        await service.waitForRequest();

        const requested = await act(host, observe, "cancel");
        expect(requested.progress._tag).toBe("interrupt");
        expect((await database().runPromise(receipts)).journal.at(-1)).toBe("ApprovalGranted");

        // Commit cancellation first, then let the model finish before the next reconciliation.
        if (reply === "complete") service.finish();
        const late =
          reply === "complete"
            ? await database().runPromise(completedSession(host, requested))
            : null;

        const done = await settle(host, requested.ticket);

        expect(done.progress).toEqual({ _tag: "cancelled", late });
        const proof = await database().runPromise(receipts);
        expect(proof.journal.at(-1)).toBe("ExecutionCancelled");
        expect(proof.reports).toEqual([]);
        expect(service.prompts()).toBe(1);
      });
    },
    60000,
  );
});
