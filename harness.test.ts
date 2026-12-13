import { spawn } from "node:child_process";
import { once } from "node:events";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect, Redacted, Schedule } from "effect";
import { SqlClient } from "effect/sql";
import { beforeEach, expect, test } from "vitest";
import { agentGrants, type HarnessRun, type HarnessTicket } from "./core/harness.ts";
import { client, revision } from "./harness-fixture.ts";
import {
  cancelHarness,
  readHarness,
  startHarness,
  stepHarness,
  type HarnessHost,
} from "./harness.ts";
import { migrateOperations } from "./runtime/operations.ts";
import { openCode, type Options } from "./runtime/opencode.ts";
import { Reconciliation } from "./runtime/runtime.ts";
import { harnessTarget } from "./orchestration/harness.ts";
import { fixture } from "./runtime/service-fixture.ts";
import { migrate } from "./state/migrations.ts";
import { postgresSuite } from "./state/postgres-fixture.ts";
import { startExecution } from "./state/postgres.ts";
import { migrateHarness } from "./state/postgres-harness.ts";

const key = { projectId: "PROJECT-local", runId: "RUN-one", executionId: "EXEC-one" };
const bounds = { depth: 3, children: 8, concurrency: 1, timeoutMs: 120000, retries: 3 };
const objective = { revision, brief: "Identify the revision", selected: [] };
const base = { parent: null, input: null, when: "always", failure: "block", units: 1 };
const check = {
  ...base,
  _tag: "check",
  id: "STAGE-check",
  grants: ["check"],
  rule: "revision",
  maxAttempts: 1,
};
const agent = {
  ...base,
  _tag: "agent",
  id: "STAGE-agent",
  grants: agentGrants,
  instructions: "Return an observation",
  maxAttempts: 1,
};
const root = {
  ...base,
  _tag: "sequence",
  id: "STAGE-root",
  grants: ["check", ...agentGrants],
  result: check.id,
};
const child = { ...check, parent: root.id };
const nested = { ...root, parent: root.id, id: "STAGE-nested", result: agent.id };
const route = [
  { ...root, units: 2 },
  nested,
  { ...agent, parent: nested.id },
  { ...child, input: nested.id, rule: "linked" },
];

function plan(stages: unknown[]) {
  return { schemaVersion: 1, ...key, objective, bounds, stages };
}

const setup = Effect.gen(function* () {
  yield* migrate;
  yield* migrateOperations;
  yield* migrateHarness;

  yield* startExecution(
    {
      ...key,
      actorId: "ACTOR-owner",
      taskId: "TASK-test",
      requestId: "REQUEST-start",
      schemaVersion: 1,
      expectedVersion: 0,
      _tag: "StartExecution",
    },
    (command) =>
      Effect.succeed({
        actorId: command.actorId,
        projectId: command.projectId,
        target: command.taskId,
        policy: "v1",
        reason: "allow",
      }),
  );
});

// Force either boundary before the next database tick, independently of the host policy.
const stopCondition = Effect.fn(function* (reason: "expiry" | "outer") {
  const sql = yield* SqlClient.SqlClient;

  if (reason === "expiry") {
    yield* sql`update tessera_harness set deadline=0 where execution_id=${key.executionId}`;

    return;
  }

  yield* sql`update tessera_executions set status='cancelled' where execution_id=${key.executionId}`;
});

const operations = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`select operation_id,session_id,submitted from tessera_opencode`;
});

/** Observe the provider independently while the parent worker is offline. */
const completion = Effect.fn(function* (run: HarnessRun, options: Options) {
  const work = run.progress.attempts.at(-1);
  if (work?._tag !== "observe") throw Error("Expected an outstanding dispatch");

  const target = yield* harnessTarget(run, work, options.workspace);
  const probe = Effect.gen(function* () {
    const resolver = yield* Reconciliation;

    return yield* resolver.reconcile({ target, session: work.session });
  });
  const result = yield* probe.pipe(
    Effect.repeat({
      while: (response) => response.state === "running" || response.state === "unknown",
      times: 100,
      schedule: Schedule.spaced(100),
    }),
    Effect.provide(openCode(options)),
  );
  if (result.state !== "completed") throw Error(`Expected a completion, got ${result.state}`);

  return result.reference;
});

const worker = fileURLToPath(new URL("./harness-worker.ts", import.meta.url));

async function restart(
  service: Options,
  connection: Redacted.Redacted<string>,
  ticket: HarnessTicket,
  scenario: "crash" | "run" | (() => Promise<void>),
  signal: AbortSignal,
) {
  const mode = typeof scenario === "function" ? "race" : scenario;
  const child = spawn(process.execPath, [worker], {
    cwd: service.directory,
    env: { HOME: dirname(service.directory), PATH: process.env.PATH },
    stdio: ["pipe", "ignore", "ignore", "ipc"],
    signal,
  });
  const exited = once(child, "exit");

  if (!child.stdin) throw Error("Missing worker input");
  child.stdin.end(JSON.stringify({ ticket, url: Redacted.value(connection), service, mode }));

  if (typeof scenario === "function") {
    try {
      const [ready] = await Promise.race([once(child, "message"), exited]);
      if (ready !== "ready") throw Error("Worker stopped before the runtime probe");

      await scenario();
      child.send("continue");
    } catch (error) {
      child.kill();

      throw error;
    }
  }

  const [code, reason] = await exited;
  if (code === null) throw Error(`Worker ${mode} terminated by ${reason}`);

  return code;
}

postgresSuite("composable harnesses", ({ database, connection, reconnect }) => {
  beforeEach(async () => {
    await database().runPromise(setup);
  });

  const start = (input: unknown, host = client()) =>
    database().runPromise(startHarness(host, input));
  const read = (host = client()) => database().runPromise(readHarness(host, key));
  const step = (ticket: HarnessTicket, host = client()) =>
    database().runPromise(stepHarness(host, ticket));
  const cancel = (ticket: HarnessTicket, host = client()) =>
    database().runPromise(cancelHarness(host, ticket));

  async function drain(initial: HarnessTicket, host = client()) {
    let cursor = initial;

    for (let i = 0; i < 32; i++) {
      const current = await step(cursor, host);
      if (current.cursor === cursor.cursor) return read(host);

      cursor = current;
    }

    throw Error("Did not reach a durable wait");
  }

  test.each(["alone", "nested"])("a missing revision blocks a required check %s", async (mode) => {
    const input = plan(mode === "alone" ? [check] : [root, child]);
    const first = await start({ ...input, objective: { ...objective, revision: "b".repeat(40) } });

    const failed = await drain(first);
    expect(failed).toMatchObject({ status: "failed", spent: 1, output: null });
    expect(failed.nodes.every((node) => node.status === "failed" && node.settled)).toBe(true);
    expect(failed.progress.attempts).toMatchObject([{ verdict: { status: "failed" } }]);

    await reconnect();
    expect(await drain(first)).toEqual(failed);
    expect(await database().runPromise(operations)).toEqual([]);
  });

  test("select optional work and pass only an earlier required result into a nested check", async () => {
    const optional = { ...child, failure: "continue", when: "selected", rule: "missing" };
    const selected = { ...optional, id: "STAGE-selected" };
    const skipped = { ...optional, id: "STAGE-skipped" };
    const inner = { ...nested, input: child.id, result: "STAGE-verify", grants: ["check"] };
    const verify = { ...check, id: inner.result, rule: "linked", parent: inner.id };
    const stages = [
      { ...root, units: 4, result: inner.id },
      selected,
      skipped,
      child,
      inner,
      verify,
    ];
    const first = await start({
      ...plan(stages),
      objective: { ...objective, selected: [selected.id] },
    });

    const done = await drain(first);
    expect(done).toMatchObject({
      status: "succeeded",
      spent: 3,
      output: {
        schemaVersion: 1,
        revision,
        producer: verify.id,
        reference: `revision:${revision}`,
      },
    });
    expect(done.nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: selected.id, status: "failed", spent: 1 }),
        expect.objectContaining({ id: skipped.id, status: "skipped", spent: 0 }),
      ]),
    );
    expect(done.progress.attempts.at(-1)?.input).toMatchObject({
      producer: check.id,
      operationId: done.progress.attempts[1]?.operationId,
      reference: `revision:${revision}`,
    });
  });

  test("reject invalid bindings, unreachable routes, over-allocation and privilege escalation before launch", async () => {
    const denied = { ...root, grants: ["check"] };
    const dormant = { ...agent, when: "selected", parent: root.id };
    const wide = plan([{ ...root, units: 2 }, child, { ...child, id: "STAGE-other" }]);

    const invalid = [
      { ...wide, bounds: { ...bounds, children: 1 } },
      { ...wide, bounds: { ...bounds, depth: 0 } },
      { ...wide, bounds: { ...bounds, concurrency: 2 } },
      { ...wide, objective: { ...objective, revision: 1 } },
      plan([root, child, { ...child, id: "STAGE-extra" }]),
      plan([root, { ...child, failure: "continue" }]),
      plan([root, { ...child, when: "selected" }]),
      plan([root, { ...child, input: check.id }]),
      plan([root, child, { ...child, parent: null }]),
      plan([root, child, { ...nested, parent: nested.id }]),
      plan([{ ...denied, units: 2 }, child, dormant]),
      plan([
        { ...denied, result: agent.id },
        { ...agent, parent: root.id },
      ]),
      plan([{ ...agent, grants: ["dispatch"] }]),
      plan([{ ...check, id: "STAGE-" + "x".repeat(256) }]),
    ];

    for (const input of invalid) {
      const outcome = await database().runPromise(Effect.result(startHarness(client(), input)));

      expect(outcome._tag).toBe("Failure");
    }

    await expect(read()).rejects.toMatchObject({ reason: "Stale" });
    expect(await database().runPromise(operations)).toEqual([]);
  });

  test("cancelling the next child preserves an earlier optional failure without a verdict", async () => {
    const optional = { ...child, id: "STAGE-optional", failure: "continue", rule: "linked" };
    const input = plan([{ ...root, units: 2 }, optional, child]);
    const initial = await start(input);

    const allocated = await step(initial);
    const rejected = await step(allocated);
    const active = await step(rejected);
    expect((await read()).pending?.stageId).toBe(child.id);

    await cancel(active);
    const done = await read();

    expect(done.nodes).toMatchObject([
      { id: optional.id, status: "failed", spent: 1 },
      { id: child.id, status: "cancelled", spent: 1 },
      { id: root.id, status: "cancelled", spent: 2 },
    ]);
  });

  test("a malformed success without a reference cannot release the parent", async () => {
    const host = { ...client(), evaluate: () => ({ status: "passed" }) };
    const first = await start(plan([root, child]), host);

    const done = await drain(first, host);

    expect(done).toMatchObject({ status: "failed", output: null, spent: 1 });
  });

  test.each([
    { units: 1, maxAttempts: 4, retries: 3, spent: 1 },
    { units: 4, maxAttempts: 2, retries: 3, spent: 2 },
    { units: 4, maxAttempts: 4, retries: 2, spent: 3 },
  ])(
    "bound retries with $units units, $maxAttempts attempts and $retries corrections",
    async (limits) => {
      const { units, maxAttempts, retries, spent } = limits;
      const input = plan([
        { ...root, units },
        { ...child, rule: "retry", units, maxAttempts },
      ]);
      const first = await start({ ...input, bounds: { ...bounds, retries } });

      const done = await drain(first);
      expect(done).toMatchObject({ status: "failed", spent, retries: spent - 1 });
      expect(new Set(done.progress.attempts.map((a) => a.operationId)).size).toBe(spent);
      expect(done.nodes.every((node) => node.settled && node.spent <= node.units)).toBe(true);
    },
  );

  test("the same diagnostic twice ends corrections even with spare units", async () => {
    const host = { ...client(), evaluate: () => ({ status: "retry", reference: "no-change" }) };
    const first = await start(plan([{ ...check, units: 4, maxAttempts: 4 }]), host);

    const blocked = await drain(first, host);
    expect(blocked).toMatchObject({ status: "failed", spent: 2, retries: 1 });
    expect(blocked.progress.attempts.at(-1)?.feedback).toBe("no-change");
  });

  test("a diagnostic cycle stops at the first repeated failure for that leaf", async () => {
    const host: HarnessHost = {
      ...client(),
      evaluate: ({ attempt }) => ({
        status: "retry",
        reference: attempt.number % 2 === 1 ? "A" : "B",
      }),
    };
    const first = await start(plan([{ ...check, units: 4, maxAttempts: 4 }]), host);

    const blocked = await drain(first, host);

    expect(blocked).toMatchObject({ status: "failed", spent: 3, retries: 2 });
    expect(blocked.progress.attempts.map((work) => work.feedback)).toEqual([null, "A", "B"]);
  });

  test("charge corrections to the whole tree and bind diagnostic feedback to the retry", async () => {
    const first = { ...child, id: "STAGE-first", units: 2, rule: "correct", maxAttempts: 2 };
    const second = { ...first, id: child.id, input: first.id };
    const input = plan([{ ...root, units: 4 }, first, second]);

    const initial = await start({ ...input, bounds: { ...bounds, retries: 1 } });
    const done = await drain(initial);

    expect(done).toMatchObject({ status: "failed", spent: 3, retries: 1 });
    expect(done.progress.attempts).toMatchObject([
      { stageId: first.id, number: 1 },
      { stageId: first.id, number: 2, feedback: "missing-input" },
      {
        stageId: second.id,
        number: 1,
        feedback: null,
        input: { reference: "corrected:missing-input" },
      },
    ]);
  });

  test("competing workers cannot spend a reservation twice or widen it on restart", async () => {
    const input = plan([root, child]);
    const [one, two] = await Promise.all([start(input), start(input)]);
    expect(one).toEqual(two);

    const [left, right] = await Promise.all([step(one), step(two)]);
    expect(left).toEqual(right);
    const active = await read();

    await reconnect();
    expect(await start(input)).toEqual(left);
    await expect(start(plan([{ ...root, units: 2 }, child]))).rejects.toMatchObject({
      reason: "Stale",
    });
    expect(await read()).toEqual(active);

    const done = await drain(right);
    expect(done).toMatchObject({ status: "succeeded", spent: 1 });
    expect(done.progress.attempts).toHaveLength(1);
    expect(await step(one)).toEqual(done.ticket);
    expect(await cancel(done.ticket)).toEqual(done.ticket);
    expect(await read()).toEqual(done);
  });

  test("the database deadline survives reconnection and blocks the next child", async () => {
    const input = { ...plan([root, child]), bounds: { ...bounds, timeoutMs: 10 } };
    const first = await start(input);
    const original = await read();

    await reconnect();
    await expect.poll(() => Date.now()).toBeGreaterThan(original.deadline);
    expect(await start(input)).toEqual(first);

    const expired = await drain(first);
    expect(expired).toMatchObject({ deadline: original.deadline, status: "timeout", spent: 0 });
    expect(expired.nodes.every((node) => node.status === "timeout" && node.settled)).toBe(true);
  });

  async function until(host: HarnessHost, target: string) {
    await expect
      .poll(
        async () => {
          const current = await read(host);
          if (current.pending?._tag === target || current.status === target) return target;

          await step(current.ticket, host);

          const next = await read(host);
          return next.pending?._tag ?? next.status;
        },
        { timeout: 30000 },
      )
      .toBe(target);

    return read(host);
  }

  test("execute one agent without a parent and require evaluation after completion", async () => {
    await fixture(async (service) => {
      const host = {
        ...client(service.options),
        evaluate: () => ({ status: "failed", reference: "insufficient" }),
      };

      await start(plan([agent]), host);
      await until(host, "observe");
      await service.waitForRequest();

      const failed = await until(host, "failed");
      expect(failed).toMatchObject({
        output: null,
        spent: 1,
        nodes: [{ id: agent.id, settled: true }],
      });
      expect(failed.progress.attempts).toMatchObject([
        {
          observation: expect.any(String),
          verdict: { status: "failed", reference: "insufficient" },
        },
      ]);
      expect(service.calls()).toBe(1);
    }, "complete");
  }, 120000);

  test("correct a completed agent in a fresh session within its reservation", async () => {
    await fixture(async (service) => {
      const host: HarnessHost = {
        ...client(service.options),
        evaluate: ({ attempt, observation }) =>
          attempt.feedback === "missing-proof"
            ? { status: "passed", reference: observation }
            : { status: "retry", reference: "missing-proof" },
      };
      const parent = { ...root, result: agent.id, units: 2 };
      const work = { ...agent, parent: parent.id, units: 2, maxAttempts: 2 };
      await start(plan([parent, work]), host);

      const done = await until(host, "succeeded");
      expect(done).toMatchObject({ spent: 2, retries: 1 });
      expect(done.progress.attempts).toMatchObject([
        { number: 1, verdict: { status: "retry" }, observation: expect.any(String) },
        { number: 2, verdict: { status: "passed" }, feedback: "missing-proof" },
      ]);

      const receipts = await database().runPromise(operations);
      expect(receipts).toHaveLength(2);
      expect(new Set(receipts.map((receipt) => receipt.session_id)).size).toBe(2);
      expect(service.calls()).toBe(2);
      expect(service.prompts()).toBe(2);
    }, "complete");
  }, 120000);

  type Snapshot = Awaited<ReturnType<typeof read>>;

  function allocations(state: Snapshot) {
    return state.nodes.map(({ id, childId, reservation, units }) => ({
      id,
      childId,
      reservation,
      units,
    }));
  }

  async function outstanding(state: Snapshot) {
    expect(state).toMatchObject({
      status: "active",
      spent: 1,
      pending: { _tag: "observe", stageId: agent.id },
    });
    expect(state.nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: check.id, status: "waiting", spent: 0 }),
        expect.objectContaining({
          id: agent.id,
          parent: nested.id,
          status: "active",
          settled: false,
        }),
      ]),
    );

    const assignment = await database().runPromise(operations);
    expect(assignment).toMatchObject([
      {
        operation_id: state.pending?.operationId,
        session_id: expect.any(String),
        submitted: true,
      },
    ]);

    return assignment;
  }

  function verifyRecovery(before: Snapshot, lost: Snapshot, done: Snapshot, observed: string) {
    expect(done).toMatchObject({ status: "succeeded", spent: 2, retries: 0 });
    expect(done.progress.attempts).toMatchObject([
      { stageId: agent.id, operationId: lost.pending?.operationId, observation: observed },
      { stageId: check.id, input: { producer: agent.id, operationId: lost.pending?.operationId } },
    ]);
    expect(done.output?.reference).toBe(observed);
    expect(done.nodes.every((node) => node.settled)).toBe(true);

    expect(allocations(lost)).toEqual(allocations(before));
    expect(allocations(done)).toEqual(allocations(before));
    expect(new Set(done.nodes.map((node) => node.reservation)).size).toBe(4);
  }

  test("recover a required agent inside two parents after losing the DBOS dispatch reply", async ({
    signal,
  }) => {
    await fixture(async (service) => {
      const host = client(service.options);
      const initial = await start(plan(route), host);
      const before = await read(host);

      expect(await restart(service.options, connection(), initial, "crash", signal)).toBe(74);
      await service.waitForRequest();
      await reconnect();

      const lost = await read(host);
      const assignment = await outstanding(lost);

      service.finish();
      const observed = await database().runPromise(completion(lost, service.options));
      expect(await read(host)).toEqual(lost);

      expect(await restart(service.options, connection(), initial, "run", signal)).toBe(0);
      await reconnect();

      const done = await read(host);
      verifyRecovery(before, lost, done, observed);
      expect(done.progress.attempts[0]).toMatchObject({ session: assignment[0]?.session_id });
      expect(await start(plan(route), host)).toEqual(done.ticket);
      expect(await database().runPromise(operations)).toEqual(assignment);
      expect(service.calls()).toBe(1);
    });
  }, 120000);

  test("deny a live privilege change at submission and cancel without spending another unit", async () => {
    await fixture(async (service) => {
      let allowed = true;
      const host = {
        ...client(service.options),
        admit: () => allowed,
      };
      const denied = { ...root, result: agent.id, grants: ["check"] };
      const escalation = plan([denied, { ...agent, parent: root.id }]);
      await expect(start(escalation, host)).rejects.toMatchObject({ reason: "Invalid" });

      await start(plan(route), host);
      const pending = await until(host, "send");
      const narrowed: HarnessHost = {
        ...host,
        service: {
          ...service.options,
          fetch: async (request, init) => {
            const response = await fetch(request, init);
            allowed = false;

            return response;
          },
        },
      };
      await expect(step(pending.ticket, narrowed)).rejects.toMatchObject({ reason: "Denied" });
      expect(allowed).toBe(false);
      expect(await read(host)).toMatchObject({ status: "cancelled", spent: 1, output: null });
      expect(await database().runPromise(operations)).toMatchObject([{ submitted: false }]);

      const stopped = await drain(pending.ticket, host);
      expect(stopped).toMatchObject({ status: "cancelled", spent: 1, output: null });
      expect(service.calls()).toBe(0);
      expect(service.prompts()).toBe(0);
    });
  }, 120000);

  test.for(["cancel", "submit"] as const)(
    "DBOS follows the winning cursor when another caller races to %s",
    { timeout: 120000 },
    async (action, { signal }) => {
      await fixture(async (service) => {
        const host = client(service.options);
        await start(plan(route), host);
        const current = await until(host, action === "cancel" ? "observe" : "send");
        if (action === "cancel") await database().runPromise(completion(current, service.options));

        async function compete() {
          if (action === "cancel") {
            await cancel(current.ticket, host);

            return;
          }

          await step(current.ticket, host);
          await database().runPromise(completion(await read(host), service.options));
        }

        const code = await restart(service.options, connection(), current.ticket, compete, signal);
        expect(code).toBe(0);
        await reconnect();

        const result = await read(host);
        expect(result.status).toBe(action === "cancel" ? "cancelled" : "succeeded");
        expect(result.spent).toBe(action === "cancel" ? 1 : 2);
        expect(result.nodes.every((node) => node.settled)).toBe(true);
        expect(result.progress.attempts[0]).toMatchObject({
          operationId: current.pending?.operationId,
          observation: expect.any(String),
          verdict: action === "cancel" ? null : { status: "passed" },
        });
        expect(await database().runPromise(operations)).toHaveLength(1);
        expect(service.calls()).toBe(1);
        expect(service.prompts()).toBe(1);
      }, "complete");
    },
  );

  test.each(["outer", "expiry", "revoked"] as const)(
    "withdrawing admission cannot prevent automatic cleanup: %s",
    async (reason) => {
      await fixture(async (service) => {
        const host = client(service.options);
        await start(plan(route), host);
        const active = await until(host, "observe");
        await service.waitForRequest();

        if (reason !== "revoked") await database().runPromise(stopCondition(reason));

        const restricted = { ...host, admit: () => false };
        const target = reason === "expiry" ? "timeout" : "cancelled";
        const stopping = await step(active.ticket, restricted);
        expect(await read()).toMatchObject({
          ticket: stopping,
          status: "stopping",
          progress: { stop: target },
        });

        const done = await until(restricted, target);
        expect(done).toMatchObject({ spent: 1, output: null });
        expect(done.nodes.every((node) => node.settled)).toBe(true);
        expect(service.calls()).toBe(1);
      });
    },
    120000,
  );

  async function loseInterrupt(ticket: HarnessTicket, options: Options, loss: "before" | "after") {
    let interrupts = 0;
    const disconnected = client({
      ...options,
      fetch: async (request, init) => {
        const url = request instanceof Request ? request.url : String(request);
        if (!url.endsWith("/interrupt")) return fetch(request, init);

        interrupts++;
        if (loss === "after") await (await fetch(request, init)).arrayBuffer();

        throw Error("Interrupt acknowledgement lost");
      },
    });

    await expect(step(ticket, disconnected)).rejects.toMatchObject({ reason: "UnknownOutcome" });
    await reconnect();

    const pending = await read();
    expect(pending).toMatchObject({ status: "stopping", pending: { _tag: "cancelling" } });

    return { pending, disconnected, interrupts: () => interrupts };
  }

  test.each(["before", "after"] as const)(
    "lose the interrupt %s dispatch and reconcile without blind repetition",
    async (loss) => {
      await fixture(async (service) => {
        const host = client(service.options);
        await start(plan(route), host);
        const active = await until(host, "observe");
        await service.waitForRequest();

        const ticket = await cancel(active.ticket, host);
        const { pending, disconnected, interrupts } = await loseInterrupt(
          ticket,
          service.options,
          loss,
        );

        if (loss === "before") {
          await expect(step(pending.ticket, disconnected)).rejects.toMatchObject({
            reason: "Uncertain",
          });
          expect(await read(host)).toEqual(pending);
          await cancel(pending.ticket, host);
        }

        const done = await until(loss === "before" ? host : disconnected, "cancelled");
        expect(done).toMatchObject({ spent: 1, output: null });
        expect(interrupts()).toBe(1);
        expect(service.calls()).toBe(1);
      });
    },
    120000,
  );

  test.for(["re-arm", "hold"] as const)(
    "DBOS reconciles a lost interrupt while the operator chooses to %s",
    { timeout: 120000 },
    async (decision, { signal }) => {
      await fixture(async (service) => {
        const host = client(service.options);
        await start(plan(route), host);
        const active = await until(host, "observe");
        await service.waitForRequest();

        const ticket = await cancel(active.ticket, host);
        const { pending } = await loseInterrupt(ticket, service.options, "before");

        async function decide() {
          expect(await read(host)).toEqual(pending);
          if (decision === "hold") return;

          const armed = await cancel(pending.ticket, host);
          expect(await read(host)).toMatchObject({ ticket: armed, pending: { _tag: "interrupt" } });
        }

        const code = await restart(service.options, connection(), pending.ticket, decide, signal);
        await reconnect();

        const result = await read(host);
        expect(service.calls()).toBe(1);
        expect(service.prompts()).toBe(1);
        expect(allocations(result)).toEqual(allocations(active));

        if (decision === "hold") {
          expect(code).toBe(1);
          expect(result).toEqual(pending);

          return;
        }

        expect(code).toBe(0);
        expect(result).toMatchObject({ status: "cancelled", spent: 1, output: null });
        expect(result.nodes.every((node) => node.settled)).toBe(true);
      });
    },
  );

  test("DBOS wakes a running child at expiry without another caller or observation", async ({
    signal,
  }) => {
    await fixture(async (service) => {
      const host = client(service.options);
      const input = { ...plan(route), bounds: { ...bounds, timeoutMs: 15000 } };
      await start(input, host);
      const active = await until(host, "observe");
      await service.waitForRequest();

      expect(await restart(service.options, connection(), active.ticket, "run", signal)).toBe(0);
      await reconnect();

      const expired = await read(host);
      expect(expired).toMatchObject({ status: "timeout", spent: 1, output: null });
      expect(expired.nodes).toMatchObject([
        { id: agent.id, status: "timeout", settled: true },
        { id: nested.id, status: "timeout" },
        { id: check.id, status: "blocked", spent: 0 },
        { id: root.id, status: "timeout" },
      ]);
      expect(service.calls()).toBe(1);
    });
  }, 120000);

  test("a late result cannot turn cancellation into a passing child", async () => {
    await fixture(async (service) => {
      const host = client(service.options);
      await start(plan(route), host);
      const active = await until(host, "observe");
      await service.waitForRequest();

      const stopping = await cancel(active.ticket, host);
      service.finish();

      const observation = await database().runPromise(completion(active, service.options));
      const done = await drain(stopping, host);
      expect(done).toMatchObject({ status: "cancelled", spent: 1, output: null });
      expect(done.progress.attempts).toMatchObject([{ observation, verdict: null }]);
      expect(service.calls()).toBe(1);
    });
  }, 120000);

  test("an unconfirmed send keeps its slot across restart, expiry and cancellation", async () => {
    await fixture(async (service) => {
      const host = client(service.options);
      const input = { ...plan(route), bounds: { ...bounds, timeoutMs: 15000 } };
      await start(input, host);
      const ready = await until(host, "send");

      // Lose the process after the database claim but before any prompt reaches the service.
      const disconnected = client({
        ...service.options,
        fetch: async (request, init) => {
          const url = request instanceof Request ? request.url : String(request);
          if (url.endsWith("/prompt")) throw Error("Disconnected");

          return fetch(request, init);
        },
      });
      const unknown = { reason: "UnknownOutcome" };

      await expect(step(ready.ticket, disconnected)).rejects.toMatchObject(unknown);
      await reconnect();

      const sent = await read(host);
      expect(sent.pending?._tag).toBe("observe");
      expect(await step(ready.ticket, host)).toEqual(sent.ticket);
      await expect(step(sent.ticket, host)).rejects.toMatchObject(unknown);
      expect(await read(host)).toEqual(sent);

      await expect.poll(() => Date.now(), { timeout: 25000 }).toBeGreaterThan(sent.deadline);
      const expired = await step(sent.ticket, host);
      expect(await cancel(expired, host)).toEqual(expired);
      await expect(step(expired, host)).rejects.toMatchObject(unknown);

      const held = await read(host);
      expect(held).toMatchObject({ status: "stopping", spent: 1, progress: { stop: "timeout" } });
      expect(held.nodes).toMatchObject([
        { id: agent.id, settled: false, reservation: ready.nodes[0]?.reservation },
        { id: nested.id, settled: false },
        { id: check.id, settled: true, spent: 0 },
        { id: root.id, settled: false },
      ]);
      expect(await database().runPromise(operations)).toMatchObject([{ submitted: true }]);
      expect(service.calls()).toBe(0);
    });
  }, 120000);

  async function raceSubmission(host: HarnessHost) {
    const ready = await until(host, "send");
    const attempts = await Promise.allSettled([step(ready.ticket, host), step(ready.ticket, host)]);
    const active = await read(host);

    expect(active).toMatchObject({ pending: { _tag: "observe" }, spent: 1 });
    expect(attempts).toContainEqual({ status: "fulfilled", value: active.ticket });

    for (const result of attempts) {
      if (result.status === "rejected")
        expect(result.reason).toMatchObject({ reason: "UnknownOutcome" });
      else expect(result.value).toEqual(active.ticket);
    }

    return active;
  }

  test("propagate cancellation through both parents and drain the held child after reconnect", async () => {
    await fixture(async (service) => {
      const host = client(service.options);
      const first = await start(plan(route), host);
      const active = await raceSubmission(host);
      await service.waitForRequest();

      await expect(cancel(first, host)).rejects.toMatchObject({ reason: "Stale" });
      const revoked = { ...host, admit: () => false };
      const cancelled = await cancel(active.ticket, revoked);
      await reconnect();

      const pending = await read(revoked);
      expect(pending).toMatchObject({ status: "stopping", ticket: cancelled, spent: 1 });
      expect(pending.nodes.filter((node) => !node.settled).map((node) => node.id)).toEqual([
        agent.id,
        nested.id,
        root.id,
      ]);

      const done = await until(revoked, "cancelled");
      expect(done).toMatchObject({ spent: 1, output: null });
      expect(done.nodes).toMatchObject([
        { id: agent.id, status: "cancelled", settled: true },
        { id: nested.id, status: "cancelled", settled: true },
        { id: check.id, status: "blocked", spent: 0 },
        { id: root.id, status: "cancelled", settled: true },
      ]);
      expect(await drain(first, revoked)).toEqual(done);
      expect(service.calls()).toBe(1);
      expect(service.prompts()).toBe(1);
    });
  }, 120000);
});
