import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect, Redacted, Schedule } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import { Blocked, type Ticket } from "./core/guided.ts";
import { actGuided, readGuided, startGuided, stepGuided, type GuidedHost } from "./guided.ts";
import { client, completedSession, launch, repository } from "./guided-fixture.ts";
import { control, listen, owner } from "./local-api-fixture.ts";
import type { Options } from "./runtime/opencode.ts";
import { migrateOperations } from "./runtime/operations.ts";
import { fixture } from "./runtime/service-fixture.ts";
import { migrate } from "./state/migrations.ts";
import { postgresSuite } from "./state/postgres-fixture.ts";
import { claimGuided, migrateGuided } from "./state/postgres-guided.ts";
import { allocate, renew } from "./workspace/allocation.ts";
import { git } from "./workspace/git-root.ts";

type Service = Parameters<Parameters<typeof fixture>[0]>[0];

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

      // OpenCode publishes idle history and the session outcome separately.
      if (current.progress._tag === "observe") yield* completedSession(host, current);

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

  async function externalRun(options: Options) {
    const base = repository(options.directory, "approved");
    const path = join(dirname(options.directory), "linked");
    await git(options.directory, "worktree", "add", "--detach", path, base);

    const host = await client(options);
    await migrateDatabase();

    const proposal = { ...launch(base), externalPath: path };
    const first = await database().runPromise(startGuided(host, proposal));
    const ready = await approve(options, first.ticket);
    const open = await step(host, ready.ticket);

    const next = {
      taskId: proposal.command.taskId,
      executionId: "EXEC-two",
      ownership: "external",
      dirty: "preserve",
      base,
      path,
      setup: [],
    };

    return { host, path, open, acquire: allocate(host.project, next, {}) };
  }

  type ExternalRun = Awaited<ReturnType<typeof externalRun>>;

  async function changeCheckout(path: string, change: "HEAD" | "contents") {
    if (change === "contents") {
      await writeFile(join(path, "fixture.txt"), "local edit");

      return;
    }

    await git(
      path,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "changed",
      "--allow-empty",
    );
  }

  function duringLookup(host: GuidedHost, change: () => Promise<void>): GuidedHost {
    let pending = true;

    const lookup: typeof fetch = async (input, init) => {
      const response = await (host.service.fetch ?? fetch)(input, init);
      if (pending) {
        pending = false;
        await change();
      }

      return response;
    };

    return { ...host, service: { ...host.service, fetch: lookup } };
  }

  test.each(["HEAD", "contents"] as const)(
    "refuse external %s drift during runtime lookup before the first prompt",
    async (change) => {
      await fixture(async (service) => {
        const { host, open, path } = await externalRun(service.options);
        const send = await step(host, open);
        const changed = duringLookup(host, () => changeCheckout(path, change));

        await expect(step(changed, send)).rejects.toMatchObject({ reason: "Denied" });
        await expectUnsent(host, send, service);
      });
    },
    60000,
  );

  function duringGrant(host: GuidedHost, change: Effect.Effect<unknown, Blocked>): GuidedHost {
    let lookedUp = false;
    const remote = duringLookup(host, async () => {
      lookedUp = true;
    });

    return {
      ...remote,
      authority: (scope, event) => {
        const facts = host.authority(scope, event);
        if (!lookedUp || event !== "retry") return facts;

        return Effect.andThen(change, facts);
      },
    };
  }

  async function rotateWriter({ host, open }: ExternalRun) {
    const { definition, progress } = await read(host, open);
    if (!("lease" in progress) || !definition.external) throw Error("Missing external writer");

    const { taskId, executionId } = definition.command;
    const request = {
      taskId,
      executionId,
      base: definition.base,
      setup: [],
      ownership: "external",
      dirty: "reject",
      path: definition.external.path,
      expectedIdentity: definition.external.identity,
    } as const;

    return renew(host.project, {
      ...progress.lease,
      request,
      ownership: request.ownership,
      environment: {},
    });
  }

  async function changeDuringGrant(run: ExternalRun, change: "HEAD" | "contents" | "generation") {
    const edit =
      change === "generation"
        ? Effect.orDie(await rotateWriter(run))
        : Effect.promise(() => changeCheckout(run.path, change));

    return duringGrant(run.host, edit);
  }

  test.each(["HEAD", "contents", "generation"] as const)(
    "reject external %s drift during final grant resolution",
    async (change) => {
      await fixture(async (service) => {
        const run = await externalRun(service.options);
        const send = await step(run.host, run.open);
        const changed = await changeDuringGrant(run, change);

        await expect(step(changed, send)).rejects.toMatchObject({ reason: "Denied" });
        await expectUnsent(run.host, send, service);
        expect(await database().runPromise(denials)).toEqual([
          { event: "retry", reason: "checkout" },
        ]);
      });
    },
    60000,
  );

  async function stillReserved({ acquire }: ExternalRun) {
    expect(await Effect.runPromise(Effect.flip(acquire))).toMatchObject({ _tag: "LeaseConflict" });
  }

  async function verifyReassignment({ host, path, acquire }: ExternalRun, ticket: Ticket) {
    const next = await Effect.runPromise(acquire);
    expect(next.path).toBe(path);

    expect(await step(host, ticket)).toEqual(ticket);
    const renewed = await Effect.runPromise(renew(host.project, next));
    expect(renewed.generation).not.toBe(next.generation);
  }

  function cancelTransaction({ host, open }: ExternalRun, rollback: boolean) {
    return database().runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const cancel = Effect.gen(function* () {
          const run = yield* actGuided(host, open, "cancel");
          if (rollback) return yield* Effect.fail("rollback");

          return run;
        });

        return yield* sql.withTransaction(cancel);
      }),
    );
  }

  test("recover external writer release after committed cancellation before session creation", async () => {
    await fixture(async (service) => {
      const run = await externalRun(service.options);
      const note = join(run.path, "user-note");
      await writeFile(note, "keep");

      await expect(cancelTransaction(run, true)).rejects.toBe("rollback");
      expect((await read(run.host, run.open)).progress._tag).toBe("open");
      await stillReserved(run);

      // Simulate losing the response after the outer command transaction committed.
      const cancelled = await cancelTransaction(run, false);
      await reconnect();
      expect(await step(run.host, cancelled.ticket)).toEqual(cancelled.ticket);

      await verifyReassignment(run, cancelled.ticket);
      expect(await readFile(note, "utf8")).toBe("keep");
      expect((await database().runPromise(receipts)).journal.at(-1)).toBe("ExecutionCancelled");
      expect(service.prompts()).toBe(0);
    });
  }, 60000);

  test("return the external checkout on API cancellation and preserve its next writer on replay", async () => {
    await fixture(async (service) => {
      const run = await externalRun(service.options);
      const binding = { ...owner, guided: run.host, allow: () => true, prepare: () => Effect.void };

      const cancel = Effect.gen(function* () {
        const api = yield* listen(binding);

        return yield* api.control({ payload: control(run.open, "cancel") });
      }).pipe(Effect.scoped);

      const first = await database().runPromise(cancel);
      const next = await Effect.runPromise(run.acquire);

      expect(await database().runPromise(cancel)).toEqual(first);
      expect((await read(run.host, first.ticket)).progress._tag).toBe("cancelled");
      await Effect.runPromise(renew(run.host.project, next));
    });
  }, 60000);

  async function competeAtCommit(run: ExternalRun) {
    const rotate = await rotateWriter(run);
    const outcomes: string[] = [];
    const compete = Effect.gen(function* () {
      const result = yield* Effect.result(rotate);

      outcomes.push(result._tag === "Failure" ? result.failure._tag : "renewed");
    });

    const sql = await database().runPromise(SqlClient.SqlClient);

    // Compete as soon as the outer transaction commits, before the adapter sends the prompt.
    return { host: duringGrant(run.host, sql.afterCommit(compete)), outcomes };
  }

  const interruptSubmission = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`create function stop_submission() returns trigger language plpgsql as $$
      begin raise exception 'abort submission'; end $$`;
    yield* sql`create trigger stop_submission before update on tessera_opencode
      for each row when (new.submitted) execute function stop_submission()`;
  });

  test("release the checkout lock on rollback without submitting the prompt", async () => {
    await fixture(async (service) => {
      const run = await externalRun(service.options);
      const send = await step(run.host, run.open);
      const rotate = await rotateWriter(run);
      await database().runPromise(interruptSubmission);

      await expect(step(run.host, send)).rejects.toMatchObject({
        _tag: "RuntimeFailure",
        reason: "UnknownOutcome",
      });
      await expectUnsent(run.host, send, service);

      const next = await Effect.runPromise(rotate);
      expect(next.path).toBe(run.path);
    });
  }, 60000);

  test("hold the external writer until the submitted prompt drains", async () => {
    await fixture(async (service) => {
      const run = await externalRun(service.options);
      const send = await step(run.host, run.open);
      const probe = await competeAtCommit(run);
      const observe = await step(probe.host, send);
      expect(probe.outcomes).toEqual(["LeaseConflict"]);
      await service.waitForRequest();

      const requested = await act(run.host, observe, "cancel");
      expect(requested.progress._tag).toBe("interrupt");
      await stillReserved(run);

      const done = await settle(run.host, requested.ticket);
      expect(done.progress._tag).toBe("cancelled");
      await verifyReassignment(run, done.ticket);
      expect(service.prompts()).toBe(1);
    });
  }, 60000);

  test("retain external edits for a correction and release only after final review", async () => {
    await fixture(async (service) => {
      const run = await externalRun(service.options);
      const send = await step(run.host, run.open);
      const observe = await step(run.host, send);
      await changeCheckout(run.path, "contents");

      const done = await settle(run.host, observe);
      expect(done.progress).toMatchObject({ _tag: "failed", reason: "exhausted" });
      expect(service.prompts()).toBe(2);

      await verifyReassignment(run, done.ticket);
      expect(await readFile(join(run.path, "fixture.txt"), "utf8")).toBe("local edit");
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

  function changeAfterCheck(host: GuidedHost, reason: "approval" | "policy", attempts: string[]) {
    const restricted = revoked(host);

    return {
      ...host,
      test: async (plan) => {
        const result = await host.test(plan);
        attempts.push(plan.trial);

        return result;
      },
      authority: (scope, event) => {
        const current = attempts.length && reason === "approval" ? restricted : host;

        return current.authority(scope, event);
      },
      policy: () => (attempts.length ? restricted : host).policy(),
    } satisfies GuidedHost;
  }

  test.each(["approval", "policy"] as const)(
    "finish a returned check and release the external writer if %s changes before commit",
    async (reason) => {
      await fixture(async (service) => {
        const run = await externalRun(service.options);
        const attempts: string[] = [];
        const changed = changeAfterCheck(run.host, reason, attempts);

        await expect(settle(changed, run.open)).rejects.toMatchObject({ reason: "Denied" });
        await reconnect();

        const done = await read(run.host, run.open);
        expect(done.progress).toMatchObject({ _tag: "failed", reason });
        await verifyReassignment(run, done.ticket);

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

  async function expectUnsent(host: GuidedHost, send: Ticket, service: Service) {
    await reconnect();

    expect(await read(host, send)).toMatchObject({ ticket: send, progress: { _tag: "send" } });
    expect((await database().runPromise(receipts)).submissions).toEqual([]);
    expect(service.prompts()).toBe(0);
    expect(service.calls()).toBe(0);
  }

  function restrictDuringGrant(host: GuidedHost, reason: "access" | "policy"): GuidedHost {
    let restricted = false;
    const remote = duringGrant(
      host,
      Effect.sync(() => {
        restricted = true;
      }),
    );

    return {
      ...remote,
      authorizationRevision: () => (restricted ? 1n : 0n),
      allow: (key, action) =>
        !(restricted && reason === "access" && action === "advance") && host.allow(key, action),
      policy: () => (restricted && reason === "policy" ? revoked(host) : host).policy(),
    };
  }

  test.each(["access", "policy"] as const)(
    "deny dispatch when host %s changes during final grant resolution",
    async (reason) => {
      await fixture(async (service) => {
        const { host, send } = await prepareSubmission(service.options);
        const changed = restrictDuringGrant(host, reason);

        await expect(step(changed, send)).rejects.toMatchObject({ reason: "Denied" });
        await expectUnsent(host, send, service);
        expect(await database().runPromise(denials)).toEqual([{ event: "retry", reason }]);
      });
    },
    60000,
  );

  function changingAssignment(host: GuidedHost): GuidedHost {
    let revision = 0n;
    let resolved = false;
    const remote = duringLookup(host, async () => {
      revision = 1n;
    });

    const authority: GuidedHost["authority"] = (scope, event) =>
      Effect.gen(function* () {
        const current = revision === 2n ? { ...scope, approverId: scope.actorId } : scope;

        const facts = yield* host.authority(current, event);
        resolved = revision === 1n;

        return facts;
      });

    const allow: GuidedHost["allow"] = (key, action) => {
      // Only the replacement assignment has dispatch after the lookup.
      if (resolved && action === "advance") revision = 2n;

      return host.allow(key, action);
    };

    return {
      ...remote,
      authorizationRevision: () => revision,
      authority,
      allow,
      policy: () => (revision === 1n ? revoked(host) : host).policy(),
    };
  }

  test("reject an assignment and dispatch capability from different revisions", async () => {
    await fixture(async (service) => {
      const { host, send } = await prepareSubmission(service.options);

      await expect(step(changingAssignment(host), send)).rejects.toMatchObject({
        _tag: "RuntimeFailure",
        reason: "Denied",
      });

      await expectUnsent(host, send, service);
      expect(await database().runPromise(denials)).toEqual([{ event: "retry", reason: "stale" }]);
    });
  }, 60000);

  const refusedIdentities = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql`select project_id, request_id, actor_id, event, reason, operation_id, target
      from tessera_audit where result='denied'`;
  });

  test("record a refused dispatch identity without attributing it to the owner", async () => {
    await fixture(async (service) => {
      const { host, send } = await prepareSubmission(service.options);
      const refused = duringGrant(host, Effect.fail(new Blocked({ reason: "Denied" })));

      await expect(step(refused, send)).rejects.toMatchObject({
        _tag: "RuntimeFailure",
        reason: "Denied",
      });

      await expectUnsent(host, send, service);
      expect(await database().runPromise(refusedIdentities)).toEqual([
        {
          project_id: "PROJECT-a",
          request_id: "REQUEST-first",
          actor_id: "unresolved",
          event: "retry",
          reason: "forbidden",
          operation_id: null,
          target: "redacted",
        },
      ]);
    });
  }, 60000);

  test("keep an uncertain identity lookup distinct from an explicit refusal", async () => {
    await fixture(async (service) => {
      const { host, send } = await prepareSubmission(service.options);
      const failed = duringGrant(host, Effect.fail(new Blocked({ reason: "Uncertain" })));

      await expect(step(failed, send)).rejects.toMatchObject({
        _tag: "RuntimeFailure",
        reason: "UnknownOutcome",
      });

      await expectUnsent(host, send, service);
      expect(await database().runPromise(denials)).toEqual([]);
    });
  }, 60000);

  const expireDuringInspection = Effect.fn(function* (host: GuidedHost, send: Ticket) {
    const sql = yield* SqlClient.SqlClient;

    // Only the inspection switches this transaction's clock beyond the grant.
    yield* sql`create function public.clock_timestamp() returns timestamptz language sql
      as $$ select '2100-01-01'::timestamptz $$`;

    const inspect = sql`set local search_path = public, pg_catalog`.pipe(
      Effect.orDie,
      Effect.as(undefined),
    );
    const claim = claimGuided(send, host.authority, { inspect, refusal: () => undefined });

    return yield* sql.withTransaction(claim);
  });

  test("deny a grant that expires while validating the external checkout for dispatch", async () => {
    await fixture(async (service) => {
      const { host, open } = await externalRun(service.options);
      const send = await step(host, open);

      expect(await database().runPromise(expireDuringInspection(host, send))).toBe(false);

      await expectUnsent(host, send, service);
      expect(await database().runPromise(denials)).toEqual([{ event: "retry", reason: "expired" }]);
    });
  }, 60000);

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
