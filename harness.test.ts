import { once } from "node:events";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  Context,
  Effect,
  Layer as ServiceLayer,
  type Redacted,
  Result,
  Schedule,
  Schema as S,
} from "effect";
import { constant } from "effect/Function";

import { SqlClient, type SqlConnection } from "effect/sql";
import { beforeEach, expect, type ExpectPollOptions, test } from "vitest";
import { expectWorkerExit } from "./workflow-assertions.ts";
import { bindRestartWorker, workerExit } from "./workflow-fixture.ts";
import {
  agentGrants,
  HarnessPlan,
  HarnessTicket,
  type Evaluation,
  type HarnessRun,
} from "./core/harness.ts";
import { jsonDigest, sha256 } from "./digest.ts";
import {
  builtinDigest,
  webCryptoDigest,
  type Exchange,
} from "./orchestration/content-digest-fixture.ts";
import {
  builtin,
  external,
  type AttemptOperation,
  type Bound,
  type Operations,
} from "./orchestration/tools.ts";
import type { Binding } from "./core/binding.ts";
import { client, revision } from "./harness-fixture.ts";
import {
  cancelHarness,
  readHarness,
  startHarness,
  stepHarness,
  type HarnessHost,
} from "./harness.ts";
import { migrateOperations } from "./runtime/operations.ts";
import {
  agentContract,
  createRegistry,
  type Executor,
  type Registration,
} from "./runtime/adapters.ts";
import { controlledRuntime } from "./runtime/controlled-fixture.ts";
import { openCode, openCodeExecutor, type Options } from "./runtime/opencode.ts";
import { claudeExecutor, type ClaudeOptions } from "./runtime/claude.ts";
import { claudeInstallation } from "./runtime/claude-fixture.ts";
import { liveInstallation, liveProgram } from "./runtime/claude-live-fixture.ts";
import { claudeStore } from "./runtime/claude-store.ts";
import { configureModel } from "./runtime/loopback-fixture.ts";
import {
  AgentRuntime,
  Cancellation,
  type ObservationResult,
  Reconciliation,
  RuntimeFailure,
  Sessions,
  type Target,
} from "./runtime/runtime.ts";
import type { ChildLimits } from "./runtime/child-limits.ts";
import { workStore } from "./runtime/work-store.ts";
import { harnessTarget } from "./orchestration/harness.ts";
import { expectServiceCount } from "./runtime/service-assertions.ts";
import { awaitingSessionOutcome, fixture, type Scenario } from "./runtime/service-fixture.ts";
import {
  childEntry,
  childPage,
  interceptedOptions,
  inventedSession,
  type ListQuery,
  listsMessages,
  listsSessions,
  readsSession,
  rewritingReplies,
  shownTree,
} from "./runtime/transport-fixture.ts";
import { migrate } from "./state/migrations.ts";
import { type DatabaseFixture, postgresSuite } from "./state/postgres-fixture.ts";
import { startExecution } from "./state/postgres.ts";
import { allowTestStart } from "./state/start-fixture.ts";
import { migrateHarness } from "./state/postgres-harness.ts";

/** Identify the action retained across a dropped connection. */
type PendingAction =
  /** The pending action saved with the run. */
  | NonNullable<Effect.Success<ReturnType<typeof readHarness>>["pending"]>["_tag"]
  /** The run has no pending action. */
  | undefined;

/** Observe the last attempt without assuming that one was made. */
type AttemptFeedback =
  /** Feedback supplied for the attempt. */
  | string
  /** The attempt completed without feedback. */
  | null
  /** No attempt was recorded. */
  | undefined;

const key = {
  projectId: "PROJECT-local",
  runId: "RUN-one",
  executionId: "EXEC-one",
};

const bounds = {
  depth: 3,
  children: 8,
  concurrency: 1,
  timeoutMs: 120000,
  retries: 3,
};

const objective = {
  revision,
  brief: "Identify the revision",
  selected: [],
};

const base = {
  parent: null,
  input: null,
  when: "always",
  failure: "block",
  units: 1,
};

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

const child = {
  ...check,
  parent: root.id,
};

const nested = {
  ...root,
  parent: root.id,
  id: "STAGE-nested",
  result: agent.id,
};

const route = [
  {
    ...root,
    units: 2,
  },
  nested,
  {
    ...agent,
    parent: nested.id,
  },
  {
    ...child,
    input: nested.id,
    rule: "linked",
  },
];

/** Build a version 1 plan with supplied stages and preset key, objective, and bounds. */
function plan(stages: unknown[]) {
  return {
    schemaVersion: 1,
    ...key,
    objective,
    bounds,
    stages,
  };
}

/**
 * Configure the nested stages with a short deadline for restart and delivery races.
 * @returns A fresh plan that expires after 15 seconds.
 */
function expiringRoute() {
  return {
    ...plan(route),
    bounds: {
      ...bounds,
      timeoutMs: 15000,
    },
  };
}

/** Apply the database migrations and start the test execution as its owner. */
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

    allowTestStart,
  );
});

/** Identify a second execution, because each execution holds one harness. */
const secondKey = {
  projectId: "PROJECT-local",
  runId: "RUN-two",
  executionId: "EXEC-two",
};

/** Start the second execution for the same owner. */
const startSecondExecution = startExecution(
  {
    ...secondKey,
    actorId: "ACTOR-owner",
    taskId: "TASK-second",
    requestId: "REQUEST-second",
    schemaVersion: 1,
    expectedVersion: 0,
    _tag: "StartExecution",
  },

  allowTestStart,
);

/** Remove the whole OpenCode ledger, as on a host that never installed it. */
const dropLedger = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // The table of the answered calls refers to the ledger and stays without its reference.
  yield* sql`drop table tessera_opencode cascade`;
});

// Force either boundary before the next database tick, independently of the host policy.

/** Force the harness deadline to expire or cancel the enclosing execution. */
const stopCondition = Effect.fn(function* (
  reason:
    /** Choose expiry to set the harness deadline to zero. */
    | "expiry"
    /** Choose the outer option to cancel the enclosing execution. */
    | "outer",
) {
  const sql = yield* SqlClient.SqlClient;

  if (reason === "expiry") {
    yield* sql`update tessera_harness set deadline=0 where execution_id=${key.executionId}`;

    return;
  }

  yield* sql`update tessera_executions set status='cancelled' where execution_id=${key.executionId}`;
});

/** Return every OpenCode operation's ID, session ID, and submission status. */
const operations = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`select operation_id,session_id,submitted from tessera_opencode`;
});

/**
 * Check every persisted operation field after a rejected plan or a restart.
 * @param observed - Rows read after the action.
 * @param expected - Earlier rows or an empty ledger.
 * @returns Nothing; an added, missing or changed row fails the scenario.
 */
function expectOperations(
  observed: readonly SqlConnection.Row[],
  expected: readonly SqlConnection.Row[],
) {
  expect(observed).toEqual(expected);
}

/**
 * Check the submission or session fields needed to identify each operation.
 * @param observed - Rows read after the action.
 * @param expected - Required fields for each row in query order.
 * @returns Nothing; a mismatch fails the scenario.
 */
function expectOperationFields(observed: readonly SqlConnection.Row[], expected: object) {
  expect(observed).toMatchObject(expected);
}

/**
 * Check how many operations were persisted across attempts.
 * @param observed - All OpenCode rows for this isolated database.
 * @param expected - Number of distinct operations required by the scenario.
 * @returns Nothing; missing or duplicate work fails the scenario.
 */
function expectOperationCount(observed: readonly SqlConnection.Row[], expected: number) {
  expect(observed).toHaveLength(expected);
}

/** Observe the provider independently while the parent worker is offline. */
const completion = Effect.fn(function* (run: HarnessRun, options: Options) {
  const work = run.progress.attempts.at(-1);
  if (work?._tag !== "observe") {
    throw Error("Expected an outstanding dispatch");
  }

  const target = yield* harnessTarget(run, work, options.workspace);

  /** Reconcile the outstanding dispatch using its provider target and session. */
  const probe = Effect.gen(function* () {
    const resolver = yield* Reconciliation;

    return yield* resolver.reconcile({
      target,
      session: work.session,
    });
  });

  const result = yield* probe.pipe(
    Effect.repeat({
      while: awaitingSessionOutcome,
      times: 100,
      schedule: Schedule.spaced(100),
    }),
    Effect.provide(openCode(options)),
  );
  if (result.state !== "completed") {
    throw Error(`Expected a completion, got ${result.state}`);
  }

  return result.reference;
});

const startWorker = bindRestartWorker(new URL("./harness-worker.ts", import.meta.url), [
  "pipe",
  "ignore",
  "ignore",
  "ipc",
]);

/** Run the competing action while the child is paused, killing it if coordination fails. */
async function probeWorker(
  { child, exited }: ReturnType<typeof startWorker>,
  scenario: () => Promise<void>,
) {
  try {
    // A crashed child will never send a readiness message.
    const [ready] = await Promise.race([once(child, "message"), exited]);
    if (ready !== "ready") {
      throw Error("Worker stopped before the runtime probe");
    }

    await scenario();

    child.send("continue");
  } catch (error) {
    child.kill();

    throw error;
  }
}

/** Restart the worker and return its exit code, throwing on signal termination. */
async function restart(
  service: Options,
  connection: Redacted.Redacted<string>,
  ticket: HarnessTicket,
  scenario:
    /** Choose crash mode to simulate a lost dispatch reply. */
    | "crash"
    /** Choose normal execution to resume work from the supplied harness ticket. */
    | "run"
    /** Supply an asynchronous competing action to run while the ready worker waits. */
    | (() => Promise<void>),
  signal: AbortSignal,
) {
  const mode = typeof scenario === "function" ? "race" : scenario;

  const worker = startWorker(service, constant(connection), signal, {
    ticket,
    directive: {
      mode,
    },
  });

  if (typeof scenario === "function") {
    await probeWorker(worker, scenario);
  }

  return workerExit(worker.exited, mode);
}

/** Bind harness operations once and read the current database for each call. */
function createHarnessContext({ database, connection, reconnect }: DatabaseFixture) {
  /** Start a harness with the supplied input and specified or default host. */
  const start = (input: unknown, host = client()) =>
    database().runPromise(startHarness(host, input));

  /** Read the test execution's harness using the supplied or default host. */
  const read = (host = client()) => database().runPromise(readHarness(host, key));

  /** Advance the harness one step using the ticket and supplied or default host. */
  const step = (ticket: HarnessTicket, host = client()) =>
    database().runPromise(stepHarness(host, ticket));

  /** Request cancellation with the harness ticket through the supplied or default host. */
  const cancel = (ticket: HarnessTicket, host = client()) =>
    database().runPromise(cancelHarness(host, ticket));

  /** Return harness state when the cursor stops changing; throw after 32 advances. */
  async function drain(initial: HarnessTicket, host = client()) {
    let cursor = initial;

    for (let i = 0; i < 32; i++) {
      const current = await step(cursor, host);
      if (current.cursor === cursor.cursor) {
        return read(host);
      }

      cursor = current;
    }

    throw Error("Did not reach a durable wait");
  }

  /** Step until the status matches, failing on the first rejection as the durable driver does. */
  async function stepUntilStatus(host: HarnessHost, status: string) {
    // `until` polls again after a rejection, which would hide a step that ends the durable workflow.
    for (let i = 0; i < 32; i++) {
      const current = await read(host);
      if (current.status === status) {
        return current;
      }

      await step(current.ticket, host);
    }

    throw Error(`Did not reach the ${status} status`);
  }

  /** Advance until the pending action or status matches, or fail after 30 seconds. */
  async function until(host: HarnessHost, target: string) {
    /** Return a current match or step once and report the pending action or status. */
    async function advanceTowardTarget() {
      const current = await read(host);

      /** The target matches either the pending action type or the harness status. */
      function matchesPendingActionOrStatus() {
        return current.pending?._tag === target || current.status === target;
      }

      if (matchesPendingActionOrStatus()) {
        return target;
      }

      await step(current.ticket, host);

      const next = await read(host);

      return next.pending?._tag ?? next.status;
    }

    // Polling stops on the first match: an extra step could dispatch the next action.
    await expectStageReached(advanceTowardTarget, target);

    return read(host);
  }

  /** Wait for the requested action or status within the existing progress budget. */
  async function expectStageReached(observe: () => Promise<string>, target: string) {
    await expect
      .poll(observe, {
        timeout: 30000,
      })
      .toBe(target);
  }

  return {
    database,
    connection,
    reconnect,
    start,
    read,
    step,
    cancel,
    drain,
    stepUntilStatus,
    until,
  };
}

/** Each harness case supplies its own plan, host and current ticket. */
type HarnessContext = ReturnType<typeof createHarnessContext>;

/** Return the current UTC time in milliseconds for comparison with a stored deadline. */
function currentEpochMilliseconds() {
  return Date.now();
}

/** Require the clock to move strictly beyond the stored deadline before the next step. */
async function expectDeadlinePassed(
  observe: () => number,
  deadline: number,
  options?: ExpectPollOptions,
) {
  await expect.poll(observe, options).toBeGreaterThan(deadline);
}

/** A completed read returns a snapshot of the harness state. */
type Snapshot = Awaited<ReturnType<HarnessContext["read"]>>;

/** Return each node's ID, child ID, reservation, and allocated units. */
function allocations(state: Snapshot) {
  /** Extract the node and child IDs, reservation, and unit allocation. */
  function nodeAllocation({
    id,
    childId,
    reservation,
    units,
  }: NonNullable<typeof state.nodes>[number]) {
    return {
      id,
      childId,
      reservation,
      units,
    };
  }

  return state.nodes.map(nodeAllocation);
}

/**
 * Check the relevant state of the harness after a transition.
 * @param observed - Snapshot read from the harness.
 * @param expected - Required snapshot fields.
 * @returns Nothing; a mismatch fails the test.
 */
function expectHarnessState(observed: Snapshot, expected: object) {
  expect(observed).toMatchObject(expected);
}

/**
 * Check the verdicts recorded for the attempted work.
 * @param observed - Attempts in the current snapshot.
 * @param expected - Required attempt fields.
 * @returns Nothing; a mismatch fails the test.
 */
function expectHarnessAttempts(observed: Snapshot["progress"]["attempts"], expected: object) {
  expect(observed).toMatchObject(expected);
}

/**
 * Check allocated work and settlement in plan order.
 * @param observed - Nodes from the same snapshot as the run verdict.
 * @param expected - Required fields for each node.
 * @returns Nothing; a mismatch fails the scenario.
 */
function expectHarnessNodes(observed: Snapshot["nodes"], expected: object) {
  expect(observed).toMatchObject(expected);
}

/**
 * Report whether every node in the snapshot has settled.
 * @param snapshot - Snapshot to inspect.
 * @returns Whether every node has settled.
 */
function allNodesSettled(snapshot: Snapshot) {
  /**
   * Read the settlement status recorded for a node.
   * @param node - Node from the snapshot.
   * @returns Whether the node has settled.
   */
  function isNodeSettled(node: NonNullable<Snapshot["nodes"]>[number]) {
    return node.settled;
  }

  return snapshot.nodes.every(isNodeSettled);
}

/** The node of the agent stage is not settled, so the run still holds it for the attempt. */
function expectAgentNodeHeld(observed: Snapshot) {
  expect(observed.nodes).toContainEqual(
    expect.objectContaining({
      id: agent.id,
      settled: false,
    }),
  );
}

/**
 * Compare the observed settlement result with the expected result.
 * @param observed - Whether all nodes have settled.
 * @param expected - Required settlement result.
 * @returns Nothing; a mismatch fails the test.
 */
function expectAllNodesSettled(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/**
 * Check that a retry or recovery preserves the full harness snapshot.
 * @param observed - Snapshot after the operation.
 * @param expected - Previously recorded snapshot.
 * @returns Nothing; a mismatch fails the test.
 */
function expectUnchangedSnapshot(observed: Snapshot, expected: Snapshot) {
  expect(observed).toEqual(expected);
}

/**
 * Compare the entire harness ticket across attempts.
 * @param observed - Returned ticket.
 * @param expected - Ticket that identifies the same operation.
 * @returns Nothing; a mismatch fails the test.
 */
function expectHarnessTicket(observed: HarnessTicket, expected: HarnessTicket) {
  expect(observed).toEqual(expected);
}

/**
 * Check the failure of an operation of the harness or of its runtime.
 * @param observed - Pending operation, which would return a ticket or a state.
 * @param expected - Required failure fields.
 * @returns Resolves only if the rejection matches the expected failure.
 */
async function expectHarnessRejection(observed: Promise<unknown>, expected: object) {
  await expect(observed).rejects.toMatchObject(expected);
}

/**
 * Check that a refusal does not even carry the key of a stage, so it tells the caller nothing.
 * @param observed - Refused ticket operation.
 * @returns Resolves only if the rejection has no stage.
 */
async function expectNoRefusedStage(observed: Promise<HarnessTicket>) {
  await expect(observed).rejects.not.toHaveProperty("stage");
}

/**
 * Check that recovery retains node assignments, reservations and units.
 * @param observed - Assignments after recovery.
 * @param expected - Assignments recorded before recovery.
 * @returns Nothing; a mismatch fails the test.
 */
function expectPreservedAllocations(
  observed: ReturnType<typeof allocations>,
  expected: ReturnType<typeof allocations>,
) {
  expect(observed).toEqual(expected);
}

/** Exercise missing and optional revision inputs in standalone and nested checks. */
function revisionBindings({ database, reconnect, start, drain }: HarnessContext) {
  test.each(["alone", "nested"])(
    "a missing revision blocks a required check %s",
    /** A missing revision fails both standalone and nested required checks. */
    async function failChecksWithoutRevision(mode) {
      const input = plan(mode === "alone" ? [check] : [root, child]);

      const first = await start({
        ...input,
        objective: {
          ...objective,
          revision: "b".repeat(40),
        },
      });

      const failed = await drain(first);

      expectHarnessState(failed, {
        status: "failed",
        spent: 1,
        output: null,
      });

      /** Return true when the node has failed and settled. */
      function isFailedAndSettled(node: NonNullable<typeof failed.nodes>[number]) {
        return node.status === "failed" && node.settled;
      }

      /** Require every failed node to release its reservation. */
      function allFailuresSettled() {
        return failed.nodes.every(isFailedAndSettled);
      }

      expectAllNodesFailed(allFailuresSettled(), true);

      expectHarnessAttempts(failed.progress.attempts, [
        {
          verdict: {
            status: "failed",
          },
        },
      ]);

      await reconnect();

      expectUnchangedSnapshot(await drain(first), failed);

      expectOperations(await database().runPromise(operations), []);
    },
  );

  /** Every node settles as failed when the revision is missing. */
  function expectAllNodesFailed(observed: boolean, expected: boolean) {
    expect(observed).toBe(expected);
  }

  test(
    "select optional work and pass only an earlier required result into a nested check",
    /** The nested check uses only the earlier required output despite the selected optional failure. */
    async function routeRequiredCheckOutput() {
      const optional = {
        ...child,
        failure: "continue",
        when: "selected",
        rule: "missing",
      };

      const selected = {
        ...optional,
        id: "STAGE-selected",
      };

      const skipped = {
        ...optional,
        id: "STAGE-skipped",
      };

      const inner = {
        ...nested,
        input: child.id,
        result: "STAGE-verify",
        grants: ["check"],
      };

      const verify = {
        ...check,
        id: inner.result,
        rule: "linked",
        parent: inner.id,
      };

      const stages = [
        {
          ...root,
          units: 4,
          result: inner.id,
        },
        selected,
        skipped,
        child,
        inner,
        verify,
      ];

      const first = await start({
        ...plan(stages),
        objective: {
          ...objective,
          selected: [selected.id],
        },
      });

      const done = await drain(first);

      expectHarnessState(done, {
        status: "succeeded",
        spent: 3,
        output: {
          schemaVersion: 1,
          revision,
          producer: verify.id,
          reference: `revision:${revision}`,
        },
      });

      expectOptionalCheckCosts(
        done.nodes,
        expect.arrayContaining([
          expect.objectContaining({
            id: selected.id,
            status: "failed",
            spent: 1,
          }),
          expect.objectContaining({
            id: skipped.id,
            status: "skipped",
            spent: 0,
          }),
        ]),
      );

      expectRequiredCheckInput(done.progress.attempts.at(-1)?.input, {
        producer: check.id,
        operationId: done.progress.attempts[1]?.operationId,
        reference: `revision:${revision}`,
      });
    },
  );

  /** The selected check fails and spends one unit; the skipped check spends none. */
  function expectOptionalCheckCosts(observed: Snapshot["nodes"], expected: unknown) {
    expect(observed).toEqual(expected);
  }

  /** The nested check receives the required check's ID, operation ID, and revision reference. */
  function expectRequiredCheckInput(observed: unknown, expected: object) {
    expect(observed).toMatchObject(expected);
  }
}

/** Reject invalid plans before reserving work or creating runtime operations. */
function planAdmission({ database, read }: HarnessContext) {
  test(
    "reject invalid bindings, unreachable routes, over-allocation and privilege escalation before launch",
    /** The harness rejects invalid bindings, unreachable stages, excess allocations, and unauthorized grants before launch. */
    async function rejectInvalidPlans() {
      const denied = {
        ...root,
        grants: ["check"],
      };

      const dormant = {
        ...agent,
        when: "selected",
        parent: root.id,
      };

      const wide = plan([
        {
          ...root,
          units: 2,
        },
        child,
        {
          ...child,
          id: "STAGE-other",
        },
      ]);

      const invalid = [
        {
          ...wide,
          bounds: {
            ...bounds,
            children: 1,
          },
        },
        {
          ...wide,
          bounds: {
            ...bounds,
            depth: 0,
          },
        },
        {
          ...wide,
          bounds: {
            ...bounds,
            concurrency: 2,
          },
        },
        {
          ...wide,
          objective: {
            ...objective,
            revision: 1,
          },
        },
        plan([
          root,
          child,
          {
            ...child,
            id: "STAGE-extra",
          },
        ]),
        plan([
          root,
          {
            ...child,
            failure: "continue",
          },
        ]),
        plan([
          root,
          {
            ...child,
            when: "selected",
          },
        ]),
        plan([
          root,
          {
            ...child,
            input: check.id,
          },
        ]),
        plan([
          root,
          child,
          {
            ...child,
            parent: null,
          },
        ]),
        plan([
          root,
          child,
          {
            ...nested,
            parent: nested.id,
          },
        ]),
        plan([
          {
            ...denied,
            units: 2,
          },
          child,
          dormant,
        ]),
        plan([
          {
            ...denied,
            result: agent.id,
          },
          {
            ...agent,
            parent: root.id,
          },
        ]),
        plan([
          {
            ...agent,
            grants: ["dispatch"],
          },
        ]),
        plan([
          {
            ...check,
            id: "STAGE-" + "x".repeat(256),
          },
        ]),
      ];

      for (const input of invalid) {
        const outcome = await database().runPromise(Effect.result(startHarness(client(), input)));

        expectInvalidPlansRejected(outcome._tag, "Failure");
      }

      await expectStaleHarnessRead(read(), {
        reason: "Stale",
      });

      expectOperations(await database().runPromise(operations), []);
    },
  );

  /** Each invalid plan fails to start the harness. */
  function expectInvalidPlansRejected(observed: string, expected: string) {
    expect(observed).toBe(expected);
  }

  /** Reading the harness after the rejected starts reports a stale request. */
  async function expectStaleHarnessRead(observed: Promise<Snapshot>, expected: object) {
    await expect(observed).rejects.toMatchObject(expected);
  }
}

/** Propagate a child's cancellation or invalid output to its parent. */
function parentOutcomes({ start, read, step, cancel, drain }: HarnessContext) {
  test(
    "cancelling the next child preserves an earlier optional failure without a verdict",
    /** Cancelling the next child preserves the earlier optional failure without a verdict. */
    async function cancelAfterOptionalFailure() {
      const optional = {
        ...child,
        id: "STAGE-optional",
        failure: "continue",
        rule: "linked",
      };

      const input = plan([
        {
          ...root,
          units: 2,
        },
        optional,
        child,
      ]);

      const initial = await start(input);

      const allocated = await step(initial);

      const rejected = await step(allocated);

      const active = await step(rejected);

      expectRequiredChildPending((await read()).pending?.stageId, child.id);

      await cancel(active);

      const done = await read();

      expectHarnessNodes(done.nodes, [
        {
          id: optional.id,
          status: "failed",
          spent: 1,
        },
        {
          id: child.id,
          status: "cancelled",
          spent: 1,
        },
        {
          id: root.id,
          status: "cancelled",
          spent: 2,
        },
      ]);
    },
  );

  /** The required child becomes pending after the optional stage fails. */
  function expectRequiredChildPending(observed: unknown, expected: string) {
    expect(observed).toBe(expected);
  }

  test(
    "a malformed success without a reference cannot release the parent",
    /** A passing verdict without a reference prevents the parent from succeeding. */
    async function rejectPassWithoutReference() {
      const host = {
        ...client(),
        /** Return a passing verdict without a supporting reference. */
        evaluate: () => ({
          status: "passed",
        }),
      };

      const first = await start(plan([root, child]), host);

      const done = await drain(first, host);

      expectHarnessState(done, {
        status: "failed",
        output: null,
        spent: 1,
      });
    },
  );
}

/** Bound retries by the node budget and stop on repeated diagnostics. */
function correctionLimits({ start, drain }: HarnessContext) {
  test.each([
    {
      units: 1,
      maxAttempts: 4,
      retries: 3,
      spent: 1,
    },
    {
      units: 4,
      maxAttempts: 2,
      retries: 3,
      spent: 2,
    },
    {
      units: 4,
      maxAttempts: 4,
      retries: 2,
      spent: 3,
    },
  ])(
    "bound retries with $units units, $maxAttempts attempts and $retries corrections",

    /** The first limit reached on units, attempts, or corrections stops retries. */
    async function boundCheckRetries(limits) {
      const { units, maxAttempts, retries, spent } = limits;

      const input = plan([
        {
          ...root,
          units,
        },
        {
          ...child,
          rule: "retry",
          units,
          maxAttempts,
        },
      ]);

      const first = await start({
        ...input,
        bounds: {
          ...bounds,
          retries,
        },
      });

      const done = await drain(first);

      expectHarnessState(done, {
        status: "failed",
        spent,
        retries: spent - 1,
      });

      /** Return the operation ID for this attempt. */
      function attemptOperationId(a: NonNullable<typeof done.progress.attempts>[number]) {
        return a.operationId;
      }

      /** List operation identifiers in durable attempt order. */
      function attemptedOperations() {
        return done.progress.attempts.map(attemptOperationId);
      }

      expectDistinctAttemptOperations(new Set(attemptedOperations()).size, spent);

      /** Return true when the node has settled within its unit allocation. */
      function isSettledWithinBudget(node: NonNullable<typeof done.nodes>[number]) {
        return node.settled && node.spent <= node.units;
      }

      /** Check settlement and budget limits on every node. */
      function settledWithinBudget() {
        return done.nodes.every(isSettledWithinBudget);
      }

      expectSettledWithinBudget(settledWithinBudget(), true);
    },
  );

  /** The harness records as many distinct operation IDs as units spent. */
  function expectDistinctAttemptOperations(observed: number, expected: number) {
    expect(observed).toBe(expected);
  }

  /** Every node settles without spending more than its allocated units. */
  function expectSettledWithinBudget(observed: boolean, expected: boolean) {
    expect(observed).toBe(expected);
  }

  test(
    "the same diagnostic twice ends corrections even with spare units",
    /** A second identical diagnostic ends retries despite remaining units. */
    async function stopOnRepeatedDiagnostic() {
      const host = {
        ...client(),
        /** Request a retry and report no change on every evaluation. */
        evaluate: () => ({
          status: "retry",
          reference: "no-change",
        }),
      };

      const first = await start(
        plan([
          {
            ...check,
            units: 4,
            maxAttempts: 4,
          },
        ]),
        host,
      );

      const blocked = await drain(first, host);

      expectHarnessState(blocked, {
        status: "failed",
        spent: 2,
        retries: 1,
      });

      expectNoChangeFeedback(blocked.progress.attempts.at(-1)?.feedback, "no-change");
    },
  );

  /** The final attempt receives feedback that nothing changed. */
  function expectNoChangeFeedback(observed: AttemptFeedback, expected: string) {
    expect(observed).toBe(expected);
  }

  test(
    "a diagnostic cycle stops at the first repeated failure for that leaf",
    /** The first recurring diagnostic stops retries for that leaf. */
    async function stopDiagnosticCycle() {
      const host: HarnessHost = {
        ...client(),

        /** Request retries with diagnostic A on odd attempts and B on even attempts. */
        evaluate: ({ attempt }) => ({
          status: "retry",
          reference: attempt.number % 2 === 1 ? "A" : "B",
        }),
      };

      const first = await start(
        plan([
          {
            ...check,
            units: 4,
            maxAttempts: 4,
          },
        ]),
        host,
      );

      const blocked = await drain(first, host);

      expectHarnessState(blocked, {
        status: "failed",
        spent: 3,
        retries: 2,
      });

      /** Return the diagnostic feedback supplied to this attempt. */
      function attemptFeedback(work: NonNullable<typeof blocked.progress.attempts>[number]) {
        return work.feedback;
      }

      /** Preserve feedback from all attempts leading to the block. */
      function feedbackHistory() {
        return blocked.progress.attempts.map(attemptFeedback);
      }

      expectAlternatingFeedback(feedbackHistory(), [null, "A", "B"]);
    },
  );

  /** The first attempt receives no feedback; the retries receive A and B in order. */
  function expectAlternatingFeedback(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }
}

/** Charge corrections and concurrent advances to the same tree budget. */
function treeReservations({ reconnect, start, read, step, cancel, drain }: HarnessContext) {
  test(
    "charge corrections to the whole tree and bind diagnostic feedback to the retry",
    /** Stages share one retry budget, but only the retry receives diagnostic feedback. */
    async function shareRetryBudget() {
      const first = {
        ...child,
        id: "STAGE-first",
        units: 2,
        rule: "correct",
        maxAttempts: 2,
      };

      const second = {
        ...first,
        id: child.id,
        input: first.id,
      };

      const input = plan([
        {
          ...root,
          units: 4,
        },
        first,
        second,
      ]);

      const initial = await start({
        ...input,
        bounds: {
          ...bounds,
          retries: 1,
        },
      });

      const done = await drain(initial);

      expectHarnessState(done, {
        status: "failed",
        spent: 3,
        retries: 1,
      });

      expectHarnessAttempts(done.progress.attempts, [
        {
          stageId: first.id,
          number: 1,
        },
        {
          stageId: first.id,
          number: 2,
          feedback: "missing-input",
        },
        {
          stageId: second.id,
          number: 1,
          feedback: null,
          input: {
            reference: "corrected:missing-input",
          },
        },
      ]);
    },
  );

  test(
    "competing workers cannot spend a reservation twice or widen it on restart",
    /** Competing workers cannot spend a reservation twice or enlarge it after restarting. */
    async function protectSharedReservation() {
      const input = plan([root, child]);

      const [one, two] = await Promise.all([start(input), start(input)]);

      expectHarnessTicket(one, two);

      const [left, right] = await Promise.all([step(one), step(two)]);

      expectHarnessTicket(left, right);

      const active = await read();

      await reconnect();

      expectHarnessTicket(await start(input), left);

      await expectHarnessRejection(
        start(
          plan([
            {
              ...root,
              units: 2,
            },
            child,
          ]),
        ),
        {
          reason: "Stale",
        },
      );

      expectUnchangedSnapshot(await read(), active);

      const done = await drain(right);

      expectReservedCapacity(
        done,
        {
          status: "succeeded",
          spent: 1,
        },
        1,
      );

      expectHarnessTicket(await step(one), done.ticket);

      expectHarnessTicket(await cancel(done.ticket), done.ticket);

      expectUnchangedSnapshot(await read(), done);

      /** A competing reservation cannot consume the unit needed to finish. */
      function expectReservedCapacity(
        observed: typeof done,
        expectedRun: object,
        expectedAttemptCount: number,
      ) {
        expect(observed).toMatchObject(expectedRun);
        expect(observed.progress.attempts).toHaveLength(expectedAttemptCount);
      }
    },
  );
}

/** Keep the original deadline and reservation across a reconnect. */
function deadlinePersistence({ reconnect, start, read, drain }: HarnessContext) {
  test(
    "the database deadline survives reconnection and blocks the next child",
    /** The stored deadline survives reconnection and blocks the next child from starting. */
    async function preserveDeadlineAcrossReconnect() {
      const input = {
        ...plan([root, child]),
        bounds: {
          ...bounds,
          timeoutMs: 10,
        },
      };

      const first = await start(input);

      const original = await read();

      await reconnect();

      await expectDeadlinePassed(currentEpochMilliseconds, original.deadline);

      expectHarnessTicket(await start(input), first);

      const expired = await drain(first);

      expectHarnessState(expired, {
        deadline: original.deadline,
        status: "timeout",
        spent: 0,
      });

      /** Return true when the node has timed out and settled. */
      function isTimedOutAndSettled(node: NonNullable<typeof expired.nodes>[number]) {
        return node.status === "timeout" && node.settled;
      }

      /** Check that each timed-out node reached settlement. */
      function allTimeoutsSettled() {
        return expired.nodes.every(isTimedOutAndSettled);
      }

      expectAllNodesTimedOut(allTimeoutsSettled(), true);
    },
  );

  /** Every node settles with a timeout status. */
  function expectAllNodesTimedOut(observed: boolean, expected: boolean) {
    expect(observed).toBe(expected);
  }
}

/** Require fresh evidence from the original agent and any correction. */
function agentEvidence({ database, start, until }: HarnessContext) {
  test(
    "execute one agent without a parent and require evaluation after completion",
    /** A standalone agent can fail evaluation even after the provider completes its work. */
    async function evaluateStandaloneAgent() {
      await fixture(
        /** Run one standalone agent and verify that evaluation rejects its completed work. */
        async function runRejectedAgent(service) {
          const host = {
            ...client(service.options),

            /** Report a failed verdict marking the observation as insufficient. */
            evaluate: () => ({
              status: "failed",
              reference: "insufficient",
            }),
          };

          await start(plan([agent]), host);

          await until(host, "observe");

          await service.waitForRequest();

          const failed = await until(host, "failed");

          expectHarnessState(failed, {
            output: null,
            spent: 1,
            nodes: [
              {
                id: agent.id,
                settled: true,
              },
            ],
          });

          expectHarnessAttempts(failed.progress.attempts, [
            {
              observation: expect.any(String),
              verdict: {
                status: "failed",
                reference: "insufficient",
              },
            },
          ]);

          expectServiceCount(service.calls(), 1);
        },
        "complete",
      );
    },
    120000,
  );

  test(
    "correct a completed agent in a fresh session within its reservation",
    /** The agent retries in a fresh session within its two-unit reservation. */
    async function retryAgentInFreshSession() {
      await fixture(
        /** Verify that missing proof triggers a successful retry in a fresh session. */
        async function runAgentCorrection(service) {
          const host: HarnessHost = {
            ...client(service.options),

            /** Pass with the observation as reference after missing-proof feedback; otherwise request a retry. */
            evaluate: ({ attempt, observation }) =>
              attempt.feedback === "missing-proof" ? correctedProof(observation) : requestProof(),
          };

          const parent = {
            ...root,
            result: agent.id,
            units: 2,
          };

          const work = {
            ...agent,
            parent: parent.id,
            units: 2,
            maxAttempts: 2,
          };

          await start(plan([parent, work]), host);

          const done = await until(host, "succeeded");

          expectHarnessState(done, {
            spent: 2,
            retries: 1,
          });

          expectHarnessAttempts(done.progress.attempts, [
            {
              number: 1,
              verdict: {
                status: "retry",
              },
              observation: expect.any(String),
            },
            {
              number: 2,
              verdict: {
                status: "passed",
              },
              feedback: "missing-proof",
            },
          ]);

          const receipts = await database().runPromise(operations);

          expectOperationCount(receipts, 2);

          /** Return the session ID recorded for this operation. */
          function operationSessionId(receipt: NonNullable<typeof receipts>[number]) {
            return receipt.session_id;
          }

          /** Read the session identifiers retained in operation receipts. */
          function receiptSessions() {
            return receipts.map(operationSessionId);
          }

          expectDistinctAgentSessions(new Set(receiptSessions()).size, 2);

          expectServiceCount(service.calls(), 2);

          expectServiceCount(service.prompts(), 2);
        },
        "complete",
      );
    },
    120000,
  );

  /** The initial attempt and retry use two distinct provider sessions. */
  function expectDistinctAgentSessions(observed: number, expected: number) {
    expect(observed).toBe(expected);
  }
}

/** Recover one nested agent without repeating submission or changing reservations. */
function agentRecovery({ database, connection, reconnect, start, read }: HarnessContext) {
  /** The check waits without spending units while the nested agent remains active and unsettled. */
  function expectCheckWaitsForAgent(observed: Snapshot["nodes"], expected: unknown) {
    expect(observed).toEqual(expected);
  }

  /** Verify recovery preserves allocations and carries the agent observation through the required check. */
  function verifyRecovery(before: Snapshot, lost: Snapshot, done: Snapshot, observed: string) {
    const expectedRecoveredObservation = {
      run: {
        status: "succeeded",
        spent: 2,
        retries: 0,
      },
      attempts: [
        {
          stageId: agent.id,
          operationId: lost.pending?.operationId,
          observation: observed,
        },
        {
          stageId: check.id,
          input: {
            producer: agent.id,
            operationId: lost.pending?.operationId,
          },
        },
      ],
      reference: observed,
    };

    expectRecoveredObservation(done, expectedRecoveredObservation);

    const nodesSettled = allNodesSettled(done);

    expectAllNodesSettled(nodesSettled, true);

    expectPreservedAllocations(allocations(lost), allocations(before));

    expectPreservedAllocations(allocations(done), allocations(before));

    /** Return the reservation assigned to this node. */
    function nodeReservation(node: NonNullable<typeof done.nodes>[number]) {
      return node.reservation;
    }

    /** Report each node's remaining reservation. */
    function recordedReservations() {
      return done.nodes.map(nodeReservation);
    }

    expectFourDistinctReservations(new Set(recordedReservations()).size, 4);

    /** Recovery must use the observed output without repeating the agent call. */
    function expectRecoveredObservation(
      observed: typeof done,
      expected: typeof expectedRecoveredObservation,
    ) {
      expect(observed).toMatchObject(expected.run);
      expect(observed.progress.attempts).toMatchObject(expected.attempts);
      expect(observed.output?.reference).toBe(expected.reference);
    }
  }

  /** The recovered nodes hold four distinct reservations. */
  function expectFourDistinctReservations(observed: number, expected: number) {
    expect(observed).toBe(expected);
  }

  test(
    "recover a required agent inside two parents after losing the DBOS dispatch reply",
    /** The harness recovers a required agent under two parents after losing the dispatch reply. */
    async function recoverLostDispatchReply({ signal }) {
      await fixture(
        /** Crash the worker, observe provider completion independently, then restart without duplicating dispatch. */
        async function restartAfterDispatchLoss(service) {
          const host = client(service.options);

          const initial = await start(plan(route), host);

          const before = await read(host);

          expectWorkerExit(
            await restart(service.options, connection(), initial, "crash", signal),
            74,
          );

          await service.waitForRequest();

          await reconnect();

          const lost = await read(host);

          expectHarnessState(lost, {
            status: "active",
            spent: 1,
            pending: {
              _tag: "observe",
              stageId: agent.id,
            },
          });

          expectCheckWaitsForAgent(
            lost.nodes,
            expect.arrayContaining([
              expect.objectContaining({
                id: check.id,
                status: "waiting",
                spent: 0,
              }),
              expect.objectContaining({
                id: agent.id,
                parent: nested.id,
                status: "active",
                settled: false,
              }),
            ]),
          );

          const assignment = await database().runPromise(operations);

          expectOperationFields(assignment, [
            {
              operation_id: lost.pending?.operationId,
              session_id: expect.any(String),
              submitted: true,
            },
          ]);

          service.finish();

          const observed = await database().runPromise(completion(lost, service.options));

          expectUnchangedSnapshot(await read(host), lost);

          expectWorkerExit(await restart(service.options, connection(), initial, "run", signal), 0);

          await reconnect();

          const done = await read(host);

          verifyRecovery(before, lost, done, observed);

          expectOriginalAgentSession(done.progress.attempts[0], {
            session: assignment[0]?.session_id,
          });

          expectHarnessTicket(await start(plan(route), host), done.ticket);

          expectOperations(await database().runPromise(operations), assignment);

          expectServiceCount(service.calls(), 1);
        },
      );
    },
    120000,
  );

  /** The recovered attempt retains the session ID from the original operation. */
  function expectOriginalAgentSession(observed: unknown, expected: object) {
    expect(observed).toMatchObject(expected);
  }
}

/** Rebuild the registry and place from changed service settings, keeping the host's policy. */
function withService({ allow, admit }: HarnessHost, options: Options): HarnessHost {
  return {
    ...client(options),
    allow,
    admit,
  };
}

/** Change live privileges between planning and submission. */
function submissionPrivileges({ database, start, read, step, drain, until }: HarnessContext) {
  test(
    "deny a live privilege change at submission and cancel without spending another unit",
    /** Revoking permission during submission cancels the harness without spending another unit. */
    async function cancelAfterPermissionRevocation() {
      await fixture(
        /** Attempt an unauthorized plan, then revoke permission during a valid plan's submission. */
        async function revokeSubmissionPermission(service) {
          let allowed = true;

          const host = {
            ...client(service.options),

            /** Return whether the host currently permits the requested operation. */
            admit: () => allowed,
          };

          const denied = {
            ...root,
            result: agent.id,
            grants: ["check"],
          };

          const escalation = plan([
            denied,
            {
              ...agent,
              parent: root.id,
            },
          ]);

          await expectHarnessRejection(start(escalation, host), {
            reason: "Invalid",
          });

          await start(plan(route), host);

          const pending = await until(host, "send");

          const narrowed = withService(host, {
            ...service.options,

            /** Fetch the response, revoke permission, then return the response unchanged. */
            fetch: async (request, init) => {
              const response = await fetch(request, init);

              allowed = false;

              return response;
            },
          });

          await expectHarnessRejection(step(pending.ticket, narrowed), {
            reason: "Denied",
          });

          expectPermissionRevoked(allowed, false);

          expectHarnessState(await read(host), {
            status: "cancelled",
            spent: 1,
            output: null,
          });

          expectOperationFields(await database().runPromise(operations), [
            {
              submitted: false,
            },
          ]);

          const stopped = await drain(pending.ticket, host);

          expectHarnessState(stopped, {
            status: "cancelled",
            spent: 1,
            output: null,
          });

          expectServiceCount(service.calls(), 0);

          expectServiceCount(service.prompts(), 0);
        },
      );
    },
    120000,
  );

  /** The host no longer allows submission after it receives the response. */
  function expectPermissionRevoked(observed: boolean, expected: boolean) {
    expect(observed).toBe(expected);
  }
}

/** Follow the durable cursor when a restart competes with a caller. */
function restartRaces({
  database,
  connection,
  reconnect,
  start,
  read,
  step,
  cancel,
  until,
}: HarnessContext) {
  test.for(["cancel", "submit"] as const)(
    "DBOS follows the winning cursor when another caller races to %s",
    {
      timeout: 120000,
    },

    /** DBOS follows the winning ticket when another caller cancels or submits. */
    async function followWinningTicket(action, { signal }) {
      await fixture(
        /** Race a restart against another caller's cancellation or submission and verify the outcome. */
        async function raceRestartWithCaller(service) {
          const host = client(service.options);

          await start(plan(route), host);

          const current = await until(host, action === "cancel" ? "observe" : "send");

          if (action === "cancel") {
            await database().runPromise(completion(current, service.options));
          }

          /** Cancel the run or submit it and wait for service completion. */
          async function compete() {
            if (action === "cancel") {
              await cancel(current.ticket, host);

              return;
            }

            await step(current.ticket, host);

            await database().runPromise(completion(await read(host), service.options));
          }

          const code = await restart(
            service.options,
            connection(),
            current.ticket,
            compete,
            signal,
          );

          expectWorkerExit(code, 0);

          await reconnect();

          const result = await read(host);

          expectWinningTransition(
            result,
            action === "cancel" ? "cancelled" : "succeeded",
            action === "cancel" ? 1 : 2,
          );

          /** An uninterrupted winning attempt keeps its passing verdict. */
          function passingVerdict() {
            return {
              status: "passed",
            };
          }

          const nodesSettled = allNodesSettled(result);

          expectAllNodesSettled(nodesSettled, true);

          expectWinningAttemptObservation(result.progress.attempts[0], {
            operationId: current.pending?.operationId,
            observation: expect.any(String),
            verdict: action === "cancel" ? null : passingVerdict(),
          });

          expectOperationCount(await database().runPromise(operations), 1);

          expectServiceCount(service.calls(), 1);

          expectServiceCount(service.prompts(), 1);

          /** The winning restart command determines both status and spending. */
          function expectWinningTransition(
            observed: typeof result,
            expectedStatus: string,
            expectedSpent: number,
          ) {
            expect(observed.status).toBe(expectedStatus);
            expect(observed.spent).toBe(expectedSpent);
          }
        },
        "complete",
      );
    },
  );

  /** The first attempt records the operation's observation; submission passes, while cancellation leaves no verdict. */
  function expectWinningAttemptObservation(observed: unknown, expected: object) {
    expect(observed).toMatchObject(expected);
  }
}

/** Allow cleanup to finish after the grant for new work disappears. */
function withdrawnAdmission({ database, start, read, step, until }: HarnessContext) {
  test.each(["outer", "expiry", "revoked"] as const)(
    "withdrawing admission cannot prevent automatic cleanup: %s",

    /** Revoking admission cannot prevent automatic cancellation or timeout cleanup. */
    async function completeCleanupWithoutAdmission(reason) {
      await fixture(
        /** Withdraw admission during an active request and verify cancellation or timeout. */
        async function withdrawAdmissionDuringRun(service) {
          const host = client(service.options);

          await start(plan(route), host);

          const active = await until(host, "observe");

          await service.waitForRequest();

          if (reason !== "revoked") {
            await database().runPromise(stopCondition(reason));
          }

          const restricted = {
            ...host,
            /** Deny every request for admission on this host. */
            admit: () => false,
          };

          const target = reason === "expiry" ? "timeout" : "cancelled";

          const stopping = await step(active.ticket, restricted);

          expectHarnessState(await read(), {
            ticket: stopping,
            status: "stopping",
            progress: {
              stop: target,
            },
          });

          const done = await until(restricted, target);

          expectHarnessState(done, {
            spent: 1,
            output: null,
          });

          const nodesSettled = allNodesSettled(done);

          expectAllNodesSettled(nodesSettled, true);

          expectServiceCount(service.calls(), 1);
        },
      );
    },
    120000,
  );
}

/**
 * Match only a request ending in the exact command suffix.
 * @param request - Input passed to the test transport.
 * @param suffix - Command path including its leading slash.
 * @returns Whether the command should be intercepted, without stripping query parameters.
 */
function targetsCommand(request: Parameters<typeof fetch>[0], suffix: string) {
  const url = request instanceof Request ? request.url : String(request);

  return url.endsWith(suffix);
}

/** Disconnect before any prompt reaches the service, forwarding other requests unchanged. */
async function disconnectPrompt(request: Parameters<typeof fetch>[0], init?: RequestInit) {
  if (targetsCommand(request, "/prompt")) {
    throw Error("Disconnected");
  }

  return fetch(request, init);
}

/** Both loss points must expose the same failure to the client. */
function missingInterruptReply(): never {
  throw Error("Interrupt acknowledgement lost");
}

/**
 * Count interrupt attempts and hide replies from the client that requested cancellation.
 * @param options - Service connection for this run.
 * @param sendInterrupt - Transport applied only to interrupt commands.
 * @returns A client and its live interrupt counter.
 */
function interruptClient(options: Options, sendInterrupt: typeof fetch) {
  let attempts = 0;

  /** Fail before dispatch or consume the entire reply before reporting loss. */
  async function withholdReply(request: Parameters<typeof fetch>[0], init?: RequestInit) {
    if (!targetsCommand(request, "/interrupt")) {
      return fetch(request, init);
    }

    // Count before dispatch so an immediate failure cannot hide a retry.
    attempts++;

    const response = await sendInterrupt(request, init);

    await response.arrayBuffer();

    return missingInterruptReply();
  }

  const disconnected = client({
    ...options,
    fetch: withholdReply,
  });

  /** Include any retries made through this disconnected client. */
  function interrupts() {
    return attempts;
  }

  return {
    disconnected,
    interrupts,
  };
}

/** Count the interrupts among the requests that a test transport is about to send. */
function interruptCounter() {
  let attempts = 0;

  /** Count an interrupt before dispatch, so an immediate failure cannot hide it. */
  function count(request: Parameters<typeof fetch>[0]) {
    if (targetsCommand(request, "/interrupt")) {
      attempts++;
    }
  }

  /** Read how many interrupts were counted. */
  function interrupts() {
    return attempts;
  }

  return {
    count,
    interrupts,
  };
}

/**
 * Count the interrupts of one client and leave every reply as it is.
 * @param options - Service connection for this run.
 * @returns A client and its live interrupt counter.
 */
function countingClient(options: Options) {
  const { count, interrupts } = interruptCounter();

  /** Count the request, then send it on unchanged. */
  async function countInterrupt(request: Parameters<typeof fetch>[0], init?: RequestInit) {
    count(request);

    return fetch(request, init);
  }

  const host = client({
    ...options,
    fetch: countInterrupt,
  });

  return {
    host,
    interrupts,
  };
}

/**
 * Replace the lists of children of some sessions. The archived part of each one is empty.
 * @param lists - Children of each session whose list the case replaces.
 * @returns An answer for the replaced lists, which leaves every other list to the service.
 */
function replacedLists(lists: ReadonlyMap<string, readonly ReturnType<typeof childEntry>[]>) {
  /** Answer one page of a replaced list. */
  function answerList({ parentID, archived }: ListQuery) {
    const children = lists.get(parentID);

    if (!children) {
      return undefined;
    }

    return Response.json(childPage(archived ? [] : children));
  }

  return answerList;
}

/** Show a working child of the session in another directory, so that its work cannot be read. */
function showChildElsewhere(options: Options, session: string) {
  const childSession = inventedSession(1);

  const elsewhere = `${options.directory}/elsewhere`;

  const tree = shownTree(options, {
    standIn: session,
    answerList: replacedLists(
      new Map([
        [session, [childEntry(childSession, session, elsewhere)]],
        [childSession, []],
      ]),
    ),
    working: [childSession],
  });

  return {
    childSession,
    tree,
  };
}

/** Show a resting child of the session with a working child of its own. */
function showWorkingGrandchild(options: Options, session: string) {
  const childSession = inventedSession(1);

  const grandchild = inventedSession(2);

  const tree = shownTree(options, {
    standIn: session,
    answerList: replacedLists(
      new Map([
        [session, [childEntry(childSession, session, options.directory)]],
        [childSession, [childEntry(grandchild, childSession, options.directory)]],
        [grandchild, []],
      ]),
    ),
    working: [grandchild],
  });

  return {
    grandchild,
    tree,
  };
}

/** Answer as the options do, but refuse this one action. */
function withoutRight(options: Options, refused: string): Options {
  /** Judge every other action as the options do. */
  function allow(...[subject, action]: Parameters<Options["allow"]>) {
    return action !== refused && options.allow(subject, action);
  }

  return {
    ...options,
    allow,
  };
}

/** Answer as the options do, but grant no right to request a cancellation. */
function withoutCancellationRight(options: Options): Options {
  return withoutRight(options, "requestCancellation");
}

/** Require one interrupt for each of these sessions and none for any other. */
function expectInterrupted(observed: readonly string[], expected: readonly string[]) {
  expect(observed.toSorted()).toEqual(expected.toSorted());
}

/** Name the submitted attempt as the harness names it to the runtime. */
const submittedAttempt = Effect.fn(function* (run: HarnessRun, workspace: string) {
  const work = run.progress.attempts.at(-1);

  if (work?._tag !== "observe") {
    throw Error("Expected an outstanding dispatch");
  }

  const target = yield* harnessTarget(run, work, workspace);

  return {
    target,
    session: work.session,
  };
});

/** Give the attempt a unit that no read reports, so that the runtime cannot decide about it. */
const enrollUnreportedUnit = Effect.fn(function* (target: Target) {
  const sql = yield* SqlClient.SqlClient;

  return yield* workStore(sql).enroll(
    target,
    {
      key: "unreported-command",
      kind: "command",
      needs: "outcome",
      native: {
        shell: "sh_unreported",
        session: "ses_unreported",
      },
    },
    1,
  );
});

/** Ask the runtime once for the state of the submitted attempt. */
function reconciledState(
  options: Options,
  handle: Effect.Success<ReturnType<typeof submittedAttempt>>,
) {
  /** Reconcile the named attempt without advancing the harness. */
  const probe = Effect.gen(function* () {
    const resolver = yield* Reconciliation;

    return yield* resolver.reconcile(handle);
  });

  return probe.pipe(Effect.provide(openCode(options)));
}

/** List the attempts of the execution whose cancellation the runtime has saved. */
const cancelledAttempts = Effect.fn(function* (target: Target) {
  const sql = yield* SqlClient.SqlClient;

  const attempts = yield* workStore(sql).read(target);

  const identifiers: string[] = [];

  for (const { attemptId, record } of attempts) {
    if (record.cancelled) {
      identifiers.push(attemptId);
    }
  }

  return identifiers;
});

/** Refuse the right to advance, which a step needs before it can send anything. */
function refuseAdvance(
  _key: Parameters<HarnessHost["allow"]>[0],
  action: Parameters<HarnessHost["allow"]>[1],
) {
  return action !== "advance";
}

/** Require the state that the runtime reports for the attempt. */
function expectRuntimeState(
  observed: {
    /** The state reported by reconciliation. */
    readonly state: string;
  },
  expected: string,
) {
  expect(observed.state).toBe(expected);
}

/** Require the number of interrupts that one client has sent. */
function expectInterruptCount(observed: number, expected: number) {
  expect(observed).toBe(expected);
}

/** Require exactly these attempts to carry a saved cancellation. */
function expectCancelledAttempts(observed: readonly string[], expected: readonly string[]) {
  expect(observed).toEqual(expected);
}

/**
 * Step an interrupt through a client that loses its reply, then connect to the database again.
 * @param context - Operations of the harness under test.
 * @param ticket - Interrupt ticket issued by the original client.
 * @param options - Service connection for the simulated disconnect.
 * @param sendInterrupt - Reject before dispatch or send and let the client lose the reply.
 * @returns How the step ended, the run after it and the disconnected client with its live counter.
 */
async function loseInterrupt(
  { step, reconnect, read }: HarnessContext,
  ticket: HarnessTicket,
  options: Options,
  sendInterrupt: typeof fetch,
) {
  const { disconnected, interrupts } = interruptClient(options, sendInterrupt);

  const outcomes = await Promise.allSettled([step(ticket, disconnected)]);

  await reconnect();

  return {
    outcomes,
    pending: await read(),
    disconnected,
    interrupts,
  };
}

/** A step saved the interruption as under way before it asked the runtime for it. */
function expectInterruptionUnderWay(observed: Snapshot) {
  expectHarnessState(observed, {
    status: "stopping",
    pending: {
      _tag: "cancelling",
    },
  });
}

/** The client learned nothing about its interrupt, and the cancellation is under way. */
function expectInterruptLost(observed: Awaited<ReturnType<typeof loseInterrupt>>, reason: string) {
  expectStepEnds(observed.outcomes, [failedFor(reason)]);

  expectInterruptionUnderWay(observed.pending);
}

/**
 * Reach an agent whose prompt the provider holds.
 * @param context - Operations of the harness under test.
 * @param host - Client that started this run.
 * @param service - Provider fixture with the connection and the request signal.
 * @returns The last observation and the name of the attempt at the runtime.
 */
async function reachWorkingAgent(
  { database, until }: HarnessContext,
  host: HarnessHost,
  service: {
    /** Connect to the isolated service. */
    options: Options;

    /** Resolve when the provider receives the request. */
    waitForRequest: () => Promise<void>;
  },
) {
  const active = await until(host, "observe");

  await service.waitForRequest();

  const handle = await database().runPromise(submittedAttempt(active, service.options.workspace));

  return {
    active,
    handle,
  };
}

/**
 * Step a requested interruption and read what that step left behind.
 * @param context - Operations of the harness under test.
 * @param requested - Ticket of the pending interruption.
 * @param host - Client that steps it.
 * @param target - Attempt that the interruption is for.
 * @returns The ticket of the step, the run after it and the attempts with a saved cancellation.
 */
async function passInterruptionOn(
  { database, read, step }: HarnessContext,
  requested: HarnessTicket,
  host: HarnessHost,
  target: Target,
) {
  const stopping = await step(requested, host);

  return {
    stopping,
    run: await read(host),
    cancelled: await database().runPromise(cancelledAttempts(target)),
  };
}

/** The step saved the cancellation of exactly these attempts and handed it on. */
function expectPassedOn(
  observed: Awaited<ReturnType<typeof passInterruptionOn>>,
  cancelled: readonly string[],
) {
  expectHarnessState(observed.run, {
    ticket: observed.stopping,
    status: "stopping",
    pending: {
      _tag: "draining",
    },
  });

  expectCancelledAttempts(observed.cancelled, cancelled);
}

/** Describe a step that gives its caller a failure with this reason. */
function failedFor(reason: string) {
  return {
    status: "rejected",
    reason: {
      reason,
    },
  };
}

/** Each step ends for its caller as described, and no other step was made. */
function expectStepEnds(
  observed: readonly PromiseSettledResult<HarnessTicket>[],
  expected: readonly object[],
) {
  expect(observed).toMatchObject(expected);
}

/** Reconcile a lost interrupt before and after the runtime accepts it. */
function interruptRecovery(context: HarnessContext) {
  const { database, connection, reconnect, start, read, step, cancel, until } = context;

  /**
   * Cancel only after the external provider has received the in-flight request.
   * @param host - Client that started this run.
   * @param service - Provider fixture that signals request arrival.
   * @returns The last observation and the ticket for the pending interrupt.
   */
  async function cancelActiveAgent(
    host: HarnessHost,
    service: {
      /** Resolve when the provider receives the request. */
      waitForRequest: () => Promise<void>;
    },
  ) {
    const active = await until(host, "observe");

    // Cancelling before the provider sees the prompt could bypass the interrupt entirely.
    await service.waitForRequest();

    const ticket = await cancel(active.ticket, host);

    return {
      active,
      ticket,
    };
  }

  test.each(["before", "after"] as const)(
    "lose the interrupt %s dispatch and reconcile without blind repetition",

    /** Cancellation recovers from interrupt loss before or after dispatch without blind retries. */
    async function recoverLostInterrupt(loss) {
      await fixture(
        /** Simulate interrupt loss and request cancellation again only for failures before dispatch. */
        async function reconcileInterruptLoss(service) {
          const host = client(service.options);

          await start(plan(route), host);

          const { ticket } = await cancelActiveAgent(host, service);

          const lost = await loseInterrupt(
            context,
            ticket,
            service.options,
            loss === "before" ? missingInterruptReply : fetch,
          );

          expectInterruptLost(lost, "UnknownOutcome");

          const { pending, disconnected, interrupts } = lost;

          if (loss === "before") {
            await expectHarnessRejection(step(pending.ticket, disconnected), {
              reason: "Uncertain",
            });

            expectUnchangedSnapshot(await read(host), pending);

            await cancel(pending.ticket, host);
          }

          const done = await until(loss === "before" ? host : disconnected, "cancelled");

          expectHarnessState(done, {
            spent: 1,
            output: null,
          });

          expectSingleInterruptAttempt(interrupts(), 1);

          expectServiceCount(service.calls(), 1);
        },
      );
    },
    120000,
  );

  /** The disconnected client attempts the interrupt exactly once. */
  function expectSingleInterruptAttempt(observed: number, expected: number) {
    expect(observed).toBe(expected);
  }

  test.for(["re-arm", "hold"] as const)(
    "DBOS reconciles a lost interrupt while the operator chooses to %s",
    {
      timeout: 120000,
    },

    /** DBOS leaves cancellation pending on hold and completes it after rearming. */
    async function respectOperatorInterruptChoice(decision, { signal }) {
      await fixture(
        /** Restart after interrupt loss and verify the operator's choice governs cancellation. */
        async function restartWithInterruptDecision(service) {
          const host = client(service.options);

          await start(plan(route), host);

          const { active, ticket } = await cancelActiveAgent(host, service);

          const lost = await loseInterrupt(context, ticket, service.options, missingInterruptReply);

          expectInterruptLost(lost, "UnknownOutcome");

          const { pending } = lost;

          /** Verify the pending state, then leave it unchanged or rearm the interrupt. */
          async function decide() {
            expectUnchangedSnapshot(await read(host), pending);

            if (decision === "hold") {
              return;
            }

            const armed = await cancel(pending.ticket, host);

            expectHarnessState(await read(host), {
              ticket: armed,
              pending: {
                _tag: "interrupt",
              },
            });
          }

          const code = await restart(service.options, connection(), pending.ticket, decide, signal);

          await reconnect();

          const result = await read(host);

          expectServiceCount(service.calls(), 1);

          expectServiceCount(service.prompts(), 1);

          expectPreservedAllocations(allocations(result), allocations(active));

          if (decision === "hold") {
            expectWorkerExit(code, 1);

            expectUnchangedSnapshot(result, pending);

            return;
          }

          expectWorkerExit(code, 0);

          expectHarnessState(result, {
            status: "cancelled",
            spent: 1,
            output: null,
          });

          const nodesSettled = allNodesSettled(result);

          expectAllNodesSettled(nodesSettled, true);
        },
      );
    },
  );

  test(
    "DBOS keeps watching a submitted prompt without its later tool until the deadline",
    /** A worker that lacks a later tool must still interrupt the working agent at the deadline. */
    async function watchPromptWithoutLaterTool({ signal }) {
      await fixture(
        /** Submit beside the tool, then let a worker without it watch until the forced expiry. */
        async function expireOnReducedWorker(service) {
          const digest = countedDigest(builtinDigest);

          const host = toolHost(client(service.options), [digest.registration], "builtin-digest");

          await start(digestRoute(), host);

          const observing = await until(host, "observe");

          // Expiring before the provider holds the prompt would leave nothing to interrupt.
          await service.waitForRequest();

          const submitted = await database().runPromise(operations);

          /** Expire the run while the worker waits after its first remote reply. */
          async function expireWhileWatching() {
            await database().runPromise(stopCondition("expiry"));
          }

          const code = await restart(
            service.options,
            connection(),
            observing.ticket,
            expireWhileWatching,
            signal,
          );

          await reconnect();

          const expired = await read(host);

          expectWorkerExit(code, 0);

          expectHarnessState(expired, {
            status: "timeout",
            spent: 1,
            output: null,
          });

          // The worker interrupts from its own process, which the fixture cannot count.
          expectHarnessAttempts(expired.progress.attempts, [
            {
              _tag: "done",
              stageId: agent.id,
              stopped: "timeout",
            },
          ]);

          expectOperations(await database().runPromise(operations), submitted);

          expectServiceCount(service.calls(), 1);

          expectServiceCount(service.prompts(), 1);

          expectRecorded(digest.calls, []);
        },
      );
    },
    120000,
  );
}

/** Pass an interruption on, or hold it back, while the state of the attempt is unknown. */
function unknownStateInterrupts(context: HarnessContext) {
  const { database, start, read, step, cancel } = context;

  /**
   * Reach a running agent and give its attempt a unit that the runtime cannot decide about.
   * @param host - Client that started this run.
   * @param service - Provider fixture with the connection and the request signal.
   * @returns The last observation, the name of the attempt and the state that the runtime reports.
   */
  async function reachUnknownAgent(
    host: HarnessHost,
    service: Parameters<typeof reachWorkingAgent>[2],
  ) {
    const reached = await reachWorkingAgent(context, host, service);

    await database().runPromise(enrollUnreportedUnit(reached.handle.target));

    return {
      ...reached,
      observed: await database().runPromise(reconciledState(service.options, reached.handle)),
    };
  }

  test(
    "pass an interruption on while the state of the agent is unknown",

    /** Watching stays blocked, but a requested cancellation still reaches the runtime. */
    async function interruptUnknownAgent() {
      await fixture(
        /** Step once without a cancellation, then once with it. */
        async function interruptThroughHarness(service) {
          const { host, interrupts } = countingClient(service.options);

          await start(plan(route), host);

          const { active, handle, observed } = await reachUnknownAgent(host, service);

          expectRuntimeState(observed, "unknown");

          await expectHarnessRejection(step(active.ticket, host), {
            reason: "Uncertain",
          });

          expectInterruptCount(interrupts(), 0);

          const requested = await cancel(active.ticket, host);

          const passed = await passInterruptionOn(context, requested, host, handle.target);

          expectPassedOn(passed, [handle.target.attemptId]);

          expectInterruptCount(interrupts(), 1);

          expectServiceCount(service.calls(), 1);
        },
      );
    },
    120000,
  );

  test(
    "send nothing for a caller without the right to advance while the state is unknown",

    /** A pending interrupt gives a caller no right that the host refuses. */
    async function refuseUnknownInterrupt() {
      await fixture(
        /** Request the cancellation with the right, then step without it. */
        async function stepWithoutRight(service) {
          const { host, interrupts } = countingClient(service.options);

          await start(plan(route), host);

          const { active, handle, observed } = await reachUnknownAgent(host, service);

          expectRuntimeState(observed, "unknown");

          const requested = await cancel(active.ticket, host);

          const pending = await read(host);

          await expectHarnessRejection(
            step(requested, {
              ...host,
              allow: refuseAdvance,
            }),
            {
              reason: "Denied",
            },
          );

          expectInterruptCount(interrupts(), 0);

          expectCancelledAttempts(
            await database().runPromise(cancelledAttempts(handle.target)),
            [],
          );

          expectUnchangedSnapshot(await read(host), pending);
        },
      );
    },
    120000,
  );

  test(
    "send nothing for a caller without the right to cancel while the state is unknown",

    /** The refused step leaves the interruption under way, and a new request sends it. */
    async function refuseUnknownCancellation() {
      await fixture(
        /** Step without the right to cancel, then request and step again with every right. */
        async function stepWithoutCancellationRight(service) {
          const host = client(service.options);

          const { host: limited, interrupts } = countingClient(
            withoutCancellationRight(service.options),
          );

          await start(plan(route), host);

          const { active, handle, observed } = await reachUnknownAgent(host, service);

          expectRuntimeState(observed, "unknown");

          const requested = await cancel(active.ticket, host);

          await expectHarnessRejection(step(requested, limited), {
            reason: "Denied",
          });

          const refused = await read(host);

          expectInterruptionUnderWay(refused);

          expectInterruptCount(interrupts(), 0);

          expectCancelledAttempts(
            await database().runPromise(cancelledAttempts(handle.target)),
            [],
          );

          const repeated = await cancel(refused.ticket, host);

          const passed = await passInterruptionOn(context, repeated, host, handle.target);

          expectPassedOn(passed, [handle.target.attemptId]);
        },
      );
    },
    120000,
  );

  test(
    "send no second interruption while a cancellation is under way",

    /** A lost reply leaves the cancellation under way, also while the state is unknown. */
    async function keepUnknownCancellation() {
      await fixture(
        /** Lose the reply to the first interrupt, then step again. */
        async function stepDuringCancellation(service) {
          const host = client(service.options);

          await start(plan(route), host);

          const { active, handle, observed } = await reachUnknownAgent(host, service);

          expectRuntimeState(observed, "unknown");

          const requested = await cancel(active.ticket, host);

          const lost = await loseInterrupt(context, requested, service.options, fetch);

          expectInterruptLost(lost, "UnknownOutcome");

          const { pending, disconnected, interrupts } = lost;

          expectRuntimeState(
            await database().runPromise(reconciledState(service.options, handle)),
            "unknown",
          );

          await expectHarnessRejection(step(pending.ticket, disconnected), {
            reason: "Uncertain",
          });

          expectUnchangedSnapshot(await read(host), pending);

          expectInterruptCount(interrupts(), 1);
        },
      );
    },
    120000,
  );
}

/** Configure the fixture model and let the agent use every tool. */
function allowEveryTool(home: string, directory: string, model: object) {
  return configureModel(home, directory, {
    ...model,
    permissions: [
      {
        action: "*",
        resource: "*",
        effect: "allow",
      },
    ],
  });
}

/** Write the call of the tool that starts one child in the background. */
function backgroundChildCall() {
  return {
    name: "subagent",
    arguments: JSON.stringify({
      agent: "general",
      description: "first",
      prompt: "work",
      background: true,
    }),
  };
}

/** Start one child in the background with the first reply and finish every later turn. */
function oneBackgroundChild(): Scenario {
  let asked = 0;

  /** Call the tool for the first request, which is the prompt of the harness. */
  function respond() {
    asked += 1;

    return asked === 1 ? backgroundChildCall() : undefined;
  }

  return {
    setup: allowEveryTool,
    respond,
  };
}

/** Read the ID of the first child that the service lists below a session. */
async function firstChildOf({ baseUrl, headers }: Options, parent: string) {
  const reply = await fetch(new URL(`/api/session?parentID=${parent}`, baseUrl), {
    headers,
  });

  /** Describe a list of sessions that holds at least one. */
  const listed = S.Struct({
    /** Hold the listed sessions. */
    data: S.NonEmptyArray(
      S.Struct({
        /** Identify the session. */
        id: S.String,
      }),
    ),
  });

  const { data } = S.decodeUnknownSync(listed)(await reply.json());

  return data[0].id;
}

/** Read the type of the newest entry that the first child of a session has at the service. */
async function newestEntryOfFirstChild(options: Options, parent: string) {
  const childSession = await firstChildOf(options, parent);

  const path = `/api/session/${childSession}/message?order=desc`;

  const reply = await fetch(new URL(path, options.baseUrl), {
    headers: options.headers,
  });

  /** Describe a history that holds at least one entry. */
  const history = S.Struct({
    /** Hold the entries, newest first. */
    data: S.NonEmptyArray(
      S.Struct({
        /** Name the kind of the entry. */
        type: S.String,
      }),
    ),
  });

  const { data } = S.decodeUnknownSync(history)(await reply.json());

  return data[0].type;
}

/** Answer the history of an invented session as empty and leave the rest to the given answer. */
function showEmptyHistory(
  session: string,
  answer: (request: Request, send: () => Promise<Response>) => Promise<Response>,
) {
  /** Answer for the invented session, which the service does not know. */
  async function answerHistories(request: Request, send: () => Promise<Response>) {
    const { pathname } = new URL(request.url);

    if (pathname === `/api/session/${session}/message`) {
      return Response.json({
        data: [],
        cursor: {
          next: null,
        },
      });
    }

    return answer(request, send);
  }

  return answerHistories;
}

/** Show in the history of a child a call that started a further session, which still runs. */
function showNestedCall(childSession: string, grandchild: string) {
  /** Accept the reads of the history of the child. */
  function readsChildHistory(request: Request) {
    return listsMessages(request) && request.url.includes(childSession);
  }

  /** Put the call behind the parts of the reply of the child. */
  function addCall(name: string, value: unknown) {
    const holdsParts = name === "content" && Array.isArray(value);

    if (!holdsParts) {
      return value;
    }

    return [
      ...value,
      {
        type: "tool",
        id: "call_nested",
        name: "subagent",
        state: {
          status: "completed",
          metadata: {
            status: "running",
            sessionID: grandchild,
          },
        },
      },
    ];
  }

  return showEmptyHistory(grandchild, rewritingReplies(readsChildHistory, addCall));
}

// No case comes near these limits by accident: one hour and a million tokens.
const generousLimits: ChildLimits = {
  elapsedMs: 3_600_000,
  cost: {
    unit: "tokens",
    atMost: 1_000_000,
  },
};

/** No session was interrupted after the earlier interrupts. */
function expectNoFurtherInterrupt(observed: readonly string[], earlier: readonly string[]) {
  expect(observed).toEqual(earlier);
}

/** Pass an interruption on, or leave it unconfirmed, while a child of a child is at work. */
function nestedChildInterrupts(context: HarnessContext) {
  const { database, start, read, step, cancel, until } = context;

  /**
   * Reach an agent whose child has answered, without a reconciliation. Such a read would save the
   * ends of the tree, and a saved end wins over a later cancellation. Leaving the read out does not
   * weaken a case: some cases add a nested call only after the answer, while a service shows such a
   * call before the child rests, and then no observation proves the end of that child.
   * @param options - Service connection for this run.
   * @returns The last observation, the name of the attempt, its child and the options of the run.
   */
  async function reachAnsweredChild(options: Options) {
    // The limits are part of the approval, so every client and read of the run names them.
    const boundedOptions = {
      ...options,
      children: generousLimits,
    };

    const host = client(boundedOptions);

    await start(plan(route), host);

    const active = await until(host, "observe");

    const handle = await database().runPromise(submittedAttempt(active, boundedOptions.workspace));

    /** Watch the child at the service itself. */
    function newestChildEntry() {
      return newestEntryOfFirstChild(boundedOptions, handle.session);
    }

    await expect
      .poll(newestChildEntry, {
        timeout: 30000,
      })
      .toBe("idle");

    return {
      active,
      handle,
      boundedOptions,
      childSession: await firstChildOf(boundedOptions, handle.session),
    };
  }

  test(
    "pass an interruption on while a child of a child keeps the state unknown",

    /** The call of the child blocks watching before any list names the session that it started. */
    async function interruptNestedChild() {
      await fixture(
        /** Show a working child with a call that started a further session. */
        async function interruptTree(service) {
          const { active, handle, boundedOptions, childSession } = await reachAnsweredChild(
            service.options,
          );

          const tree = shownTree(boundedOptions, {
            standIn: childSession,
            answerList: replacedLists(new Map()),
            working: [childSession],
          });

          // Without the added call the same tree is decided.
          expectRuntimeState(
            await database().runPromise(reconciledState(tree.options, handle)),
            "running",
          );

          const options = interceptedOptions(
            tree.options,
            showNestedCall(childSession, inventedSession(1)),
          );

          const nestedHost = client(options);

          expectRuntimeState(
            await database().runPromise(reconciledState(options, handle)),
            "unknown",
          );

          await expectHarnessRejection(step(active.ticket, nestedHost), {
            reason: "Uncertain",
          });

          expectInterrupted(tree.interrupted, []);

          const requested = await cancel(active.ticket, nestedHost);

          const passed = await passInterruptionOn(context, requested, nestedHost, handle.target);

          expectPassedOn(passed, [handle.target.attemptId]);

          expectInterrupted(tree.interrupted, [handle.session, childSession]);
        },
        oneBackgroundChild(),
      );
    },
    120000,
  );

  test(
    "leave an interruption unconfirmed after the limits stopped a child of a child",

    /** The limits have saved the cancellation and stopped the tree, so nothing is left to stop. */
    async function interruptStoppedTree() {
      await fixture(
        /** List the further session, so that the limits for children apply to it. */
        async function interruptTree(service) {
          const { active, handle, boundedOptions, childSession } = await reachAnsweredChild(
            service.options,
          );

          const grandchild = inventedSession(1);

          // The listed grandchild lies two levels down and so breaks the depth limit, which
          // `judgeChildren` checks first.
          const tree = shownTree(boundedOptions, {
            standIn: childSession,
            answerList: replacedLists(
              new Map([
                [childSession, [childEntry(grandchild, childSession, boundedOptions.directory)]],
                [grandchild, []],
              ]),
            ),
            working: [childSession, grandchild],
          });

          const nestedHost = client(
            interceptedOptions(tree.options, showNestedCall(childSession, grandchild)),
          );

          await expectHarnessRejection(step(active.ticket, nestedHost), {
            reason: "Uncertain",
          });

          expectInterrupted(tree.interrupted, [handle.session, childSession, grandchild]);

          expectCancelledAttempts(await database().runPromise(cancelledAttempts(handle.target)), [
            handle.target.attemptId,
          ]);

          const sentByLimits = [...tree.interrupted];

          const requested = await cancel(active.ticket, nestedHost);

          await expectHarnessRejection(step(requested, nestedHost), {
            reason: "UnknownOutcome",
          });

          expectInterruptionUnderWay(await read(nestedHost));

          expectNoFurtherInterrupt(tree.interrupted, sentByLimits);
        },
        oneBackgroundChild(),
      );
    },
    120000,
  );

  test(
    "interrupt a working child of a child once without limits for children",

    /** No limit stops the tree, so the interruption of the harness alone has to reach its work. */
    async function interruptUnlimitedTree() {
      await fixture(
        /** Show a resting child with a working child of its own, then request the interruption. */
        async function interruptTree(service) {
          const host = client(service.options);

          await start(plan(route), host);

          const { active, handle } = await reachWorkingAgent(context, host, service);

          const { grandchild, tree } = showWorkingGrandchild(service.options, handle.session);

          const treeHost = client(tree.options);

          const requested = await cancel(active.ticket, treeHost);

          const passed = await passInterruptionOn(context, requested, treeHost, handle.target);

          expectPassedOn(passed, [handle.target.attemptId]);

          // The child between them rests, so nothing asks it to stop.
          expectInterrupted(tree.interrupted, [handle.session, grandchild]);
        },
      );
    },
    120000,
  );
}

/** Keep or pass on an interruption while the work of the attempt cannot be read. */
function unreadableWorkInterrupts(context: HarnessContext) {
  const { database, start, read, step, cancel } = context;

  test(
    "pass an interruption on while nobody can read the children of the agent",

    /** A child in another directory makes the read fail, but not the cancellation. */
    async function interruptUnreadableTree() {
      await fixture(
        /** Show a working child that runs in another directory. */
        async function interruptTree(service) {
          const host = client(service.options);

          await start(plan(route), host);

          const { active, handle } = await reachWorkingAgent(context, host, service);

          // Without the shown child the same agent is decided.
          expectRuntimeState(
            await database().runPromise(reconciledState(service.options, handle)),
            "running",
          );

          const { childSession, tree } = showChildElsewhere(service.options, handle.session);

          const treeHost = client(tree.options);

          await expectHarnessRejection(
            database().runPromise(reconciledState(tree.options, handle)),
            {
              reason: "UnknownOutcome",
            },
          );

          await expectHarnessRejection(step(active.ticket, treeHost), {
            reason: "UnknownOutcome",
          });

          expectInterrupted(tree.interrupted, []);

          const requested = await cancel(active.ticket, treeHost);

          const passed = await passInterruptionOn(context, requested, treeHost, handle.target);

          expectPassedOn(passed, [handle.target.attemptId]);

          expectInterrupted(tree.interrupted, [handle.session, childSession]);

          // The stop requests were sent, but nobody can see the tree at rest.
          await expectHarnessRejection(step(passed.stopping, treeHost), {
            reason: "UnknownOutcome",
          });

          const drained = await read(treeHost);

          expectUnchangedSnapshot(drained, passed.run);

          expectAgentNodeHeld(drained);

          expectInterrupted(tree.interrupted, [handle.session, childSession]);
        },
      );
    },
    120000,
  );

  test(
    "send nothing for a caller without the right to cancel while the work cannot be read",

    /** The unreadable work does not turn the missing right into an unknown outcome. */
    async function refuseUnreadableCancellation() {
      await fixture(
        /** Request the cancellation with every right, then step without the one to cancel. */
        async function stepWithoutCancellationRight(service) {
          const host = client(service.options);

          await start(plan(route), host);

          const { active, handle } = await reachWorkingAgent(context, host, service);

          const { tree } = showChildElsewhere(service.options, handle.session);

          const limited = client(withoutCancellationRight(tree.options));

          await expectHarnessRejection(
            database().runPromise(reconciledState(tree.options, handle)),
            {
              reason: "UnknownOutcome",
            },
          );

          const requested = await cancel(active.ticket, host);

          await expectHarnessRejection(step(requested, limited), {
            reason: "Denied",
          });

          expectInterruptionUnderWay(await read(host));

          expectInterrupted(tree.interrupted, []);

          expectCancelledAttempts(
            await database().runPromise(cancelledAttempts(handle.target)),
            [],
          );
        },
      );
    },
    120000,
  );

  /**
   * Step a client whose reads fail, then send the same interruption through one that works.
   * @param requested - Ticket of the pending interruption.
   * @param blocked - Client whose reads fail.
   * @param options - Service connection that works.
   * @param target - Attempt that the interruption is for.
   * @returns What the failed step left behind and what the working client did next.
   */
  async function keepPendingUntilReadable(
    requested: HarnessTicket,
    blocked: HarnessHost,
    options: Options,
    target: Target,
  ) {
    const before = await read();

    const failed = await Promise.allSettled([step(requested, blocked)]);

    const after = await read();

    const cancelled = await database().runPromise(cancelledAttempts(target));

    const { host, interrupts } = countingClient(options);

    const passed = await passInterruptionOn(context, requested, host, target);

    return {
      before,
      failed,
      after,
      cancelled,
      passed,
      interrupts: interrupts(),
    };
  }

  /** The step failed as described, kept the interruption pending and saved as much. */
  function expectStillPending(
    observed: Awaited<ReturnType<typeof keepPendingUntilReadable>>,
    reason: string,
    cancelled: readonly string[],
  ) {
    expectStepEnds(observed.failed, [failedFor(reason)]);

    expectUnchangedSnapshot(observed.after, observed.before);

    expectHarnessState(observed.before, {
      pending: {
        _tag: "interrupt",
      },
    });

    expectCancelledAttempts(observed.cancelled, cancelled);
  }

  /** Fail a request before it reaches the service. */
  function dropConnection(): Promise<Response> {
    return Promise.reject(Error("Connection lost"));
  }

  test(
    "keep the interruption pending while the service cannot be reached",

    /** Without any answer nothing is saved, and the same ticket works later. */
    async function interruptUnreachableService() {
      await fixture(
        /** Step through a client without a connection, then through one with it. */
        async function interruptAfterOutage(service) {
          const host = client(service.options);

          await start(plan(route), host);

          const { active, handle } = await reachWorkingAgent(context, host, service);

          const requested = await cancel(active.ticket, host);

          const unreachable = client(interceptedOptions(service.options, dropConnection));

          const kept = await keepPendingUntilReadable(
            requested,
            unreachable,
            service.options,
            handle.target,
          );

          expectStillPending(kept, "UnknownOutcome", []);

          expectPassedOn(kept.passed, [handle.target.attemptId]);

          expectInterruptCount(kept.interrupts, 1);
        },
      );
    },
    120000,
  );

  /** Lose the list of children, and every read of a session once that list was asked for. */
  function loseAgentAfterList() {
    let listed = false;

    let lostReads = 0;

    const { count, interrupts: sent } = interruptCounter();

    /** Answer the list with a page that holds no list and lose the session from then on. */
    async function loseReads(request: Request, send: () => Promise<Response>) {
      if (listsSessions(request)) {
        listed = true;

        return Response.json({
          data: null,
        });
      }

      const isLostRead = listed && readsSession(request);

      if (isLostRead) {
        lostReads++;

        throw Error("Lost the session");
      }

      count(request);

      return send();
    }

    /** Read how often a read of the session was lost after the list was asked for. */
    function lost() {
      return lostReads;
    }

    return {
      loseReads,
      sent,
      lost,
    };
  }

  /** The lookup of the session was tried and lost, so the step did not just stop early. */
  function expectLostReads(observed: number) {
    expect(observed).toBeGreaterThan(0);
  }

  test(
    "send nothing when the agent cannot be found after a failed read",

    /** An interruption needs the saved session, so it stays pending without it. */
    async function interruptLostAgent() {
      await fixture(
        /** Lose the session together with its children, then read both again. */
        async function interruptAfterLoss(service) {
          const host = client(service.options);

          await start(plan(route), host);

          const { active, handle } = await reachWorkingAgent(context, host, service);

          const requested = await cancel(active.ticket, host);

          const { loseReads, sent, lost } = loseAgentAfterList();

          const blocked = client(interceptedOptions(service.options, loseReads));

          const kept = await keepPendingUntilReadable(
            requested,
            blocked,
            service.options,
            handle.target,
          );

          expectStillPending(kept, "UnknownOutcome", []);

          expectPassedOn(kept.passed, [handle.target.attemptId]);

          expectInterruptCount(kept.interrupts, 1);

          expectLostReads(lost());

          expectInterruptCount(sent(), 0);
        },
      );
    },
    120000,
  );

  test(
    "keep the interruption pending when the host refuses to look up the agent",

    /** The lookup after the lost read is refused, so the step is denied and not unknown. */
    async function interruptWithoutLookupRight() {
      await fixture(
        /** Step through a client that may not load the session, then through one that may. */
        async function interruptAfterRefusal(service) {
          const host = client(service.options);

          await start(plan(route), host);

          const { active, handle } = await reachWorkingAgent(context, host, service);

          const { tree } = showChildElsewhere(service.options, handle.session);

          const refusing = withoutRight(tree.options, "loadSession");

          // Watching is still allowed, so only the unreadable work fails this read.
          await expectHarnessRejection(database().runPromise(reconciledState(refusing, handle)), {
            reason: "UnknownOutcome",
          });

          const requested = await cancel(active.ticket, host);

          const kept = await keepPendingUntilReadable(
            requested,
            client(refusing),
            service.options,
            handle.target,
          );

          expectStillPending(kept, "Denied", []);

          expectInterrupted(tree.interrupted, []);

          expectPassedOn(kept.passed, [handle.target.attemptId]);

          expectInterruptCount(kept.interrupts, 1);
        },
      );
    },
    120000,
  );
}

/** Decide what a step does with an interruption from scripted answers of a runtime. */
function scriptedInterrupts({ start, read, step, cancel, until }: HarnessContext) {
  /** Answer one read of the session as the harness receives it. */
  type ReadAnswer = Effect.Effect<
    /** Report what the runtime saw. */
    | ObservationResult
    /** Report that no prompt exists. */
    | {
        /** Only this answer proves absence. */
        state: "absent";
      },
    RuntimeFailure
  >;

  /** Say what the replaced services of one step answer. */
  type ScriptedAnswers = {
    /** Answer every read of the session. */
    readonly read: ReadAnswer;

    /** Answer the lookup of the session. An absent key lets the runtime name it. */
    readonly lookup?: Effect.Effect<string | undefined, RuntimeFailure>;

    /** Answer a request to cancel. An absent key lets the runtime take it. */
    readonly cancel?: Effect.Effect<"requested", RuntimeFailure>;
  };

  /** Replace the read, the lookup and the cancellation of a runtime, and keep every request. */
  function scriptingRuntime(registration: Registration<Executor>, answers: ScriptedAnswers) {
    const { bind } = registration.implementation;

    const requests: string[] = [];

    /** Bind the original services and replace the three that a read can lead to. */
    function bindScripted(...[place, permit]: Parameters<Executor["bind"]>) {
      const bound = bind(place, permit);

      /** Wrap the bound services so that each request leaves a record. */
      const services = Effect.gen(function* () {
        const context = yield* ServiceLayer.build(bound);

        const { create, locate } = Context.get(context, Sessions);

        const { cancel: cancelAtRuntime } = Context.get(context, Cancellation);

        /** Record the read and give the scripted answer. */
        function readScripted() {
          requests.push("read");

          return answers.read;
        }

        /** Record the lookup, then answer as scripted or as the runtime does. */
        function locateScripted(target: Target) {
          requests.push("lookup");

          return answers.lookup ?? locate(target);
        }

        /** Record the cancellation, then answer as scripted or as the runtime does. */
        function cancelScripted(...request: Parameters<typeof cancelAtRuntime>) {
          requests.push("cancel");

          return answers.cancel ?? cancelAtRuntime(...request);
        }

        return context.pipe(
          Context.add(Reconciliation, {
            reconcile: readScripted,
          }),
          Context.add(Sessions, {
            create,
            locate: locateScripted,
          }),
          Context.add(Cancellation, {
            cancel: cancelScripted,
          }),
        );
      });

      return ServiceLayer.effectContext(services);
    }

    return {
      registration: {
        ...registration,
        implementation: {
          ...registration.implementation,
          bind: bindScripted,
        },
      },
      requests,
    };
  }

  /** Trust only the given runtime, as the default, so that a case needs no agent service. */
  function controlledOnly(registration: Registration<Executor>): HarnessHost {
    return {
      ...withExecutors(client(), registration),
      place: {
        directory: "/controlled",
        workspace: "WORKSPACE-controlled",
      },
      fallback: controlledDefault,
    };
  }

  /** Submit the prompt of a controlled stage through the normal answers of its runtime. */
  async function watchControlledPrompt() {
    const registration = controlledRuntime().executor();

    const host = controlledOnly(registration);

    await start(plan([agent]), host);

    const observing = await until(host, "observe");

    return {
      registration,
      host,
      ticket: observing.ticket,
    };
  }

  /** A run whose submitted prompt is under observation. */
  type ControlledRun = Awaited<ReturnType<typeof watchControlledPrompt>>;

  const lostReply = Effect.fail(
    new RuntimeFailure({
      reason: "UnknownOutcome",
    }),
  );

  const refusal = Effect.fail(
    new RuntimeFailure({
      reason: "Denied",
    }),
  );

  const running: ReadAnswer = Effect.succeed({
    state: "running",
  });

  const passedOn = {
    status: "fulfilled",
  };

  /** The scripted services received these requests in this order. */
  function expectRequests(observed: readonly string[], expected: readonly string[]) {
    expect(observed).toEqual(expected);
  }

  /** Request a cancellation, step once through these answers and observe that step. */
  async function stepCancellation(run: ControlledRun, answers: ScriptedAnswers) {
    const requested = await cancel(run.ticket, run.host);

    const scripted = scriptingRuntime(run.registration, answers);

    const outcomes = await Promise.allSettled([
      step(requested, controlledOnly(scripted.registration)),
    ]);

    return {
      outcomes,
      requests: scripted.requests,
    };
  }

  /** Describe one answer to a new interruption and what the step does with it. */
  type InterruptedRead = {
    /** State the outcome of the row. */
    readonly title: string;

    /** Script the services of the step. */
    readonly answers: ScriptedAnswers;

    /** Describe how the step ends for its caller. */
    readonly ended: object;

    /** List the requests of the step in their order. */
    readonly requests: readonly string[];

    /** Name the action that is pending after the step. */
    readonly pending:
      /** The cancellation was saved and handed on. */
      | "draining"
      /** Nothing was saved. */
      | "interrupt";
  };

  const interruptedReads: readonly InterruptedRead[] = [
    {
      title: "pass the interruption on when the lookup names the session of unreadable work",
      answers: {
        read: lostReply,
      },
      ended: passedOn,
      requests: ["read", "lookup", "cancel"],
      pending: "draining",
    },
    {
      title: "send nothing when the lookup names another session after a lost read",
      answers: {
        read: lostReply,
        lookup: Effect.succeed("controlled-another"),
      },
      ended: failedFor("UnknownOutcome"),
      requests: ["read", "lookup"],
      pending: "interrupt",
    },
    {
      title: "send nothing when the lookup names no session after a lost read",
      answers: {
        read: lostReply,
        lookup: Effect.succeed(undefined),
      },
      ended: failedFor("UnknownOutcome"),
      requests: ["read", "lookup"],
      pending: "interrupt",
    },
    {
      title: "send nothing when the lookup is lost like the read",
      answers: {
        read: lostReply,
        lookup: lostReply,
      },
      ended: failedFor("UnknownOutcome"),
      requests: ["read", "lookup"],
      pending: "interrupt",
    },
    {
      title: "give the caller the lost read when the lookup is unavailable",
      answers: {
        read: lostReply,
        lookup: Effect.fail(
          new RuntimeFailure({
            reason: "Unavailable",
          }),
        ),
      },
      ended: failedFor("UnknownOutcome"),
      requests: ["read", "lookup"],
      pending: "interrupt",
    },
    {
      title: "give the caller the denial of the lookup and send nothing",
      answers: {
        read: lostReply,
        lookup: refusal,
      },
      ended: failedFor("Denied"),
      requests: ["read", "lookup"],
      pending: "interrupt",
    },
    {
      title: "give the caller a denied read without looking the session up",
      answers: {
        read: refusal,
      },
      ended: failedFor("Denied"),
      requests: ["read"],
      pending: "interrupt",
    },
    {
      title: "give the caller an unavailable read without looking the session up",
      answers: {
        read: Effect.fail(
          new RuntimeFailure({
            reason: "Unavailable",
          }),
        ),
      },
      ended: failedFor("Unavailable"),
      requests: ["read"],
      pending: "interrupt",
    },
    {
      title: "pass the interruption on when the read answers unknown",
      answers: {
        read: Effect.succeed({
          state: "unknown",
        }),
      },
      ended: passedOn,
      requests: ["read", "cancel"],
      pending: "draining",
    },
    {
      title: "send nothing when the read reports that no prompt exists",
      answers: {
        read: Effect.succeed({
          state: "absent",
        }),
      },
      ended: failedFor("Uncertain"),
      requests: ["read"],
      pending: "interrupt",
    },
  ];

  test.each(interruptedReads)(
    "$title",

    /** Only the step under test reads through the scripted services. */
    async function interruptAfterScriptedRead({ answers, ended, requests, pending }) {
      const run = await watchControlledPrompt();

      const observed = await stepCancellation(run, answers);

      expectStepEnds(observed.outcomes, [ended]);

      expectRequests(observed.requests, requests);

      expectHarnessState(await read(run.host), {
        pending: {
          _tag: pending,
        },
      });
    },
    60000,
  );

  /** Leave the submitted prompt under observation, without any further step. */
  function leaveWatched(): Promise<readonly PromiseSettledResult<HarnessTicket>[]> {
    return Promise.resolve([]);
  }

  /** Lose the reply to a cancellation, which leaves it under way. */
  async function loseCancellationReply(run: ControlledRun) {
    const answers = {
      read: running,
      cancel: lostReply,
    };

    const { outcomes } = await stepCancellation(run, answers);

    return outcomes;
  }

  /** Hand a cancellation on to a working agent, which leaves the run draining. */
  async function drainCancellation(run: ControlledRun) {
    const answers = {
      read: running,
    };

    const { outcomes } = await stepCancellation(run, answers);

    return outcomes;
  }

  test.each([
    {
      title: "keep the read failure while a submitted prompt is watched",
      reach: leaveWatched,
      ends: [],
      pending: "observe",
    },
    {
      title: "keep the read failure while a cancellation is under way",
      reach: loseCancellationReply,
      ends: [failedFor("UnknownOutcome")],
      pending: "cancelling",
    },
    {
      title: "keep the read failure while a cancelled run drains",
      reach: drainCancellation,
      ends: [passedOn],
      pending: "draining",
    },
  ])(
    "$title",

    /** Without a pending interruption a lost read leads to no lookup and no cancellation. */
    async function keepReadFailure({ reach, ends, pending }) {
      const run = await watchControlledPrompt();

      const reached = await reach(run);

      expectStepEnds(reached, ends);

      const before = await read(run.host);

      expectHarnessState(before, {
        pending: {
          _tag: pending,
        },
      });

      const scripted = scriptingRuntime(run.registration, {
        read: lostReply,
      });

      await expectHarnessRejection(step(before.ticket, controlledOnly(scripted.registration)), {
        reason: "UnknownOutcome",
      });

      expectRequests(scripted.requests, ["read"]);

      expectUnchangedSnapshot(await read(run.host), before);
    },
    60000,
  );

  test(
    "send no second cancellation when the read of a draining run answers unknown",

    /** The control is the row which passes a new interruption on after the same answer. */
    async function keepDraining() {
      const run = await watchControlledPrompt();

      const drained = await drainCancellation(run);

      expectStepEnds(drained, [passedOn]);

      const before = await read(run.host);

      const scripted = scriptingRuntime(run.registration, {
        read: Effect.succeed({
          state: "unknown",
        }),
      });

      await expectHarnessRejection(step(before.ticket, controlledOnly(scripted.registration)), {
        reason: "Uncertain",
      });

      expectRequests(scripted.requests, ["read"]);

      expectHarnessState(await read(run.host), {
        pending: {
          _tag: "draining",
        },
      });
    },
    60000,
  );
}

/** Expire an active child and keep late results from reversing cancellation. */
function lateResults({
  database,
  connection,
  reconnect,
  start,
  read,
  cancel,
  drain,
  until,
}: HarnessContext) {
  test(
    "DBOS wakes a running child at expiry without another caller or observation",
    /** DBOS wakes the running child at expiry without another caller or observation. */
    async function wakeChildAtExpiry({ signal }) {
      await fixture(
        /** Restart DBOS during the request and verify the 15-second deadline triggers cleanup. */
        async function restartBeforeChildExpiry(service) {
          const host = client(service.options);

          const input = expiringRoute();

          await start(input, host);

          const active = await until(host, "observe");

          await service.waitForRequest();

          expectWorkerExit(
            await restart(service.options, connection(), active.ticket, "run", signal),
            0,
          );

          await reconnect();

          const expired = await read(host);

          expectHarnessState(expired, {
            status: "timeout",
            spent: 1,
            output: null,
          });

          expectHarnessNodes(expired.nodes, [
            {
              id: agent.id,
              status: "timeout",
              settled: true,
            },
            {
              id: nested.id,
              status: "timeout",
            },
            {
              id: check.id,
              status: "blocked",
              spent: 0,
            },
            {
              id: root.id,
              status: "timeout",
            },
          ]);

          expectServiceCount(service.calls(), 1);
        },
      );
    },
    120000,
  );

  test(
    "a late result cannot turn cancellation into a passing child",
    /** A late completion leaves cancellation intact and the child without a verdict. */
    async function preserveCancellationAfterLateCompletion() {
      await fixture(
        /** Cancel the run, finish the request, then verify the late observation receives no verdict. */
        async function finishServiceAfterCancellation(service) {
          const host = client(service.options);

          await start(plan(route), host);

          const active = await until(host, "observe");

          await service.waitForRequest();

          const stopping = await cancel(active.ticket, host);

          service.finish();

          const observation = await database().runPromise(completion(active, service.options));

          const done = await drain(stopping, host);

          expectHarnessState(done, {
            status: "cancelled",
            spent: 1,
            output: null,
          });

          expectHarnessAttempts(done.progress.attempts, [
            {
              observation,
              verdict: null,
            },
          ]);

          expectServiceCount(service.calls(), 1);
        },
      );
    },
    120000,
  );
}

/** Retain the submitted operation's slot while the outcome remains unknown. */
function unconfirmedDelivery({
  database,
  reconnect,
  start,
  read,
  step,
  cancel,
  until,
}: HarnessContext) {
  test(
    "an unconfirmed send keeps its slot across restart, expiry and cancellation",
    /** An unconfirmed send keeps its reservation across restart, expiry, and cancellation. */
    async function retainUnconfirmedSendSlot() {
      await fixture(
        /** Block prompt delivery after the claim and verify the reservation survives expiry and cancellation. */
        async function disconnectBeforePromptDelivery(service) {
          const host = client(service.options);

          const input = expiringRoute();

          await start(input, host);

          const ready = await until(host, "send");

          // Lose the process after the database claim but before any prompt reaches the service.
          const disconnected = client({
            ...service.options,
            fetch: disconnectPrompt,
          });

          const unknown = {
            reason: "UnknownOutcome",
          };

          await expectHarnessRejection(step(ready.ticket, disconnected), unknown);

          await reconnect();

          const sent = await read(host);

          expectObservationAfterReconnect(sent.pending?._tag, "observe");

          expectHarnessTicket(await step(ready.ticket, host), sent.ticket);

          await expectHarnessRejection(step(sent.ticket, host), unknown);

          expectUnchangedSnapshot(await read(host), sent);

          await expectDeadlinePassed(currentEpochMilliseconds, sent.deadline, {
            timeout: 25000,
          });

          const expired = await step(sent.ticket, host);

          expectHarnessTicket(await cancel(expired, host), expired);

          await expectHarnessRejection(step(expired, host), unknown);

          const held = await read(host);

          expectHarnessState(held, {
            status: "stopping",
            spent: 1,
            progress: {
              stop: "timeout",
            },
          });

          expectHarnessNodes(held.nodes, [
            {
              id: agent.id,
              settled: false,
              reservation: ready.nodes[0]?.reservation,
            },
            {
              id: nested.id,
              settled: false,
            },
            {
              id: check.id,
              settled: true,
              spent: 0,
            },
            {
              id: root.id,
              settled: false,
            },
          ]);

          expectOperationFields(await database().runPromise(operations), [
            {
              submitted: true,
            },
          ]);

          expectServiceCount(service.calls(), 0);
        },
      );
    },
    120000,
  );

  /** The run awaits observation after reconnection despite the unconfirmed send. */
  function expectObservationAfterReconnect(observed: PendingAction, expected: string) {
    expect(observed).toBe(expected);
  }
}

/** Carry cancellation through both parents during a competing submission. */
function submissionCancellation({
  reconnect,
  start,
  read,
  step,
  cancel,
  drain,
  until,
}: HarnessContext) {
  /** Race two submissions on one ticket, verify their outcomes, and return the active run. */
  async function raceSubmission(host: HarnessHost) {
    const ready = await until(host, "send");

    const attempts = await Promise.allSettled([step(ready.ticket, host), step(ready.ticket, host)]);

    const active = await read(host);

    expectSubmissionRace(
      active,
      attempts,
      {
        pending: {
          _tag: "observe",
        },
        spent: 1,
      },
      {
        status: "fulfilled",
        value: active.ticket,
      },
    );

    for (const result of attempts) {
      if (result.status === "rejected") {
        expectUnknownSubmissionRejection(result.reason, {
          reason: "UnknownOutcome",
        });
      } else {
        expectHarnessTicket(result.value, active.ticket);
      }
    }

    return active;

    /** Only the successful submission can charge the shared reservation. */
    function expectSubmissionRace(
      observedActive: typeof active,
      observedAttempts: typeof attempts,
      expectedRun: object,
      expectedTicket: unknown,
    ) {
      expect(observedActive).toMatchObject(expectedRun);
      expect(observedAttempts).toContainEqual(expectedTicket);
    }
  }

  /** Any rejected submission reports an unknown outcome. */
  function expectUnknownSubmissionRejection(observed: unknown, expected: object) {
    expect(observed).toMatchObject(expected);
  }

  test(
    "propagate cancellation through both parents and drain the held child after reconnect",
    /** Cancellation reaches both parents and the held child settles after reconnection. */
    async function propagateCancellationThroughParents() {
      await fixture(
        /** Race submissions, deny admission, then verify cancellation reaches both parents after reconnection. */
        async function cancelAfterSubmissionRace(service) {
          const host = client(service.options);

          const first = await start(plan(route), host);

          const active = await raceSubmission(host);

          await service.waitForRequest();

          await expectHarnessRejection(cancel(first, host), {
            reason: "Stale",
          });

          const revoked = {
            ...host,
            /** Deny all admission requests during cancellation and cleanup. */
            admit: () => false,
          };

          const cancelled = await cancel(active.ticket, revoked);

          await reconnect();

          const pending = await read(revoked);

          expectHarnessState(pending, {
            status: "stopping",
            ticket: cancelled,
            spent: 1,
          });

          /** Return whether the node still awaits settlement. */
          function isUnsettledNode(node: NonNullable<typeof pending.nodes>[number]) {
            return !node.settled;
          }

          /** Return the identifier of the unsettled node. */
          function unsettledNodeId(node: (typeof pending.nodes)[number]) {
            return node.id;
          }

          /** Identify outstanding nodes without dropping duplicate entries. */
          function unsettledNodes() {
            return pending.nodes.filter(isUnsettledNode).map(unsettledNodeId);
          }

          expectUnsettledAgentAndParents(unsettledNodes(), [agent.id, nested.id, root.id]);

          const done = await until(revoked, "cancelled");

          expectHarnessState(done, {
            spent: 1,
            output: null,
          });

          expectHarnessNodes(done.nodes, [
            {
              id: agent.id,
              status: "cancelled",
              settled: true,
            },
            {
              id: nested.id,
              status: "cancelled",
              settled: true,
            },
            {
              id: check.id,
              status: "blocked",
              spent: 0,
            },
            {
              id: root.id,
              status: "cancelled",
              settled: true,
            },
          ]);

          expectUnchangedSnapshot(await drain(first, revoked), done);

          expectServiceCount(service.calls(), 1);

          expectServiceCount(service.prompts(), 1);
        },
      );
    },
    120000,
  );

  /** Only the agent, nested parent, and root remain unsettled after reconnection. */
  function expectUnsettledAgentAndParents(observed: unknown, expected: readonly string[]) {
    expect(observed).toEqual(expected);
  }
}

/** Harnesses coordinate nested stages, enforce budgets, and recover interrupted work in PostgreSQL. */
function composeHarnessStages(fixture: DatabaseFixture) {
  const { database } = fixture;

  beforeEach(
    /** Migrate the database and start the owner execution before each test. */
    async function prepareTestExecution() {
      await database().runPromise(setup);
    },
  );

  const context = createHarnessContext(fixture);

  revisionBindings(context);

  planAdmission(context);

  parentOutcomes(context);

  correctionLimits(context);

  treeReservations(context);

  deadlinePersistence(context);

  agentEvidence(context);

  agentRecovery(context);

  submissionPrivileges(context);

  restartRaces(context);

  withdrawnAdmission(context);

  interruptRecovery(context);

  unknownStateInterrupts(context);

  nestedChildInterrupts(context);

  unreadableWorkInterrupts(context);

  scriptedInterrupts(context);

  lateResults(context);

  unconfirmedDelivery(context);

  submissionCancellation(context);

  adapterBindings(context);

  toolBindings(context);

  realExecutors(context);

  legacyRecords(context);
}

/** Refuse unknown keys, as the host does when it decodes a proposed plan. */
const strictPlan = {
  onExcessProperty: "error",
} as const;

/** Pin the exact field order of a definition stored before adapter bindings. */
const goldenDefinition = {
  plan: {
    schemaVersion: 1,
    projectId: "PROJECT-local",
    runId: "RUN-one",
    executionId: "EXEC-one",
    objective: {
      revision: "a".repeat(40),
      brief: "Identify the revision",
      selected: [],
    },
    bounds: {
      depth: 3,
      children: 8,
      concurrency: 1,
      timeoutMs: 120000,
      retries: 3,
    },
    stages: [
      {
        _tag: "agent",
        id: "STAGE-agent",
        parent: null,
        input: null,
        when: "always",
        failure: "block",
        units: 1,
        grants: ["loadSession", "dispatch", "observe", "requestCancellation"],
        maxAttempts: 1,
        instructions: "Return an observation",
      },
      {
        _tag: "check",
        id: "STAGE-check",
        parent: null,
        input: null,
        when: "always",
        failure: "block",
        units: 1,
        grants: ["check"],
        maxAttempts: 1,
        rule: "revision",
      },
    ],
  },
  registration: "a".repeat(64),
};

test(
  "keep the stored bytes of a harness definition without bindings",
  /** Plan decoding may not add or reorder anything that a pre-upgrade digest covers. */
  function keepLegacyHarnessBytes() {
    const definition = {
      plan: S.decodeUnknownSync(HarnessPlan, strictPlan)(plan([agent, check])),
      registration: goldenDefinition.registration,
    };

    expectStoredBytes(JSON.stringify(definition), JSON.stringify(goldenDefinition));
  },
);

/** The serialized definition matches the golden bytes exactly. */
function expectStoredBytes(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

test(
  "accept an adapter name on an agent stage",
  /** The stage's own choice survives strict decoding. */
  function acceptAgentAdapter() {
    const input = plan([
      {
        ...agent,
        adapter: "controlled",
      },
    ]);

    const decoded = S.decodeUnknownSync(HarnessPlan, strictPlan)(input);

    expectDecodedStage(decoded.stages[0], {
      adapter: "controlled",
    });
  },
);

/** The decoded stage keeps the required fields. */
function expectDecodedStage(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

test.each([
  {
    refused: "a sequence",
    stage: {
      ...root,
      adapter: "controlled",
    },
  },
  {
    refused: "a check",
    stage: {
      ...check,
      adapter: "controlled",
    },
  },
  {
    refused: "an agent with a blank name",
    stage: {
      ...agent,
      adapter: " ",
    },
  },
])(
  "reject the adapter key on $refused",
  /** Only agent work selects an executor, and it must name one. */
  function rejectAdapterKey({ stage }) {
    expectRejectedAdapter(plan([stage]));
  },
);

/** Strict decoding fails and names the rejected key. */
function expectRejectedAdapter(input: unknown) {
  expect(
    /** Decode the plan that must be refused. */
    function decodeRefusedPlan() {
      return S.decodeUnknownSync(HarnessPlan, strictPlan)(input);
    },
  ).toThrow("adapter");
}

/** Name the native extension of the controlled runtime as a plan spells it. */
const usageReportName = "controlled/usage-report";

/** Allow an agent its lifecycle and the preparation of a session. */
const preparingGrants = [...agentGrants, "prepareSession"];

/** List what one agent stage needs from its adapter. */
type Needs = {
  /** Name capabilities the stage cannot run without. */
  readonly required: readonly string[];
  /** Name capabilities whose absence is only recorded. */
  readonly optional: readonly string[];
};

const usageNeeds: Needs = {
  required: ["usage"],
  optional: [],
};

/** Plan one agent stage with these needs, which may prepare a session unless grants differ. */
function neededPlan(needs: Needs, grants: readonly string[] = preparingGrants) {
  return plan([
    {
      ...agent,
      grants,
      needs,
    },
  ]);
}

/** Declare these needs on the plain agent stage. */
function agentNeeding(required: readonly string[], optional: readonly string[]) {
  return {
    ...agent,
    needs: {
      required,
      optional,
    },
  };
}

test(
  "accept declared needs and the preparation grant on an agent stage",
  /** Both survive strict decoding. */
  function acceptAgentNeeds() {
    const decoded = S.decodeUnknownSync(HarnessPlan, strictPlan)(neededPlan(usageNeeds));

    expectDecodedStage(decoded.stages[0], {
      needs: usageNeeds,
      grants: preparingGrants,
    });
  },
);

test.each([
  {
    refused: "a sequence",
    stage: {
      ...root,
      needs: usageNeeds,
    },
  },
  {
    refused: "a check",
    stage: {
      ...check,
      needs: usageNeeds,
    },
  },
  {
    refused: "a repeated required name",
    stage: agentNeeding(["usage", "usage"], []),
  },
  {
    refused: "a repeated optional name",
    stage: agentNeeding([], ["usage", "usage"]),
  },
  {
    refused: "a blank required name",
    stage: agentNeeding([" "], []),
  },
  {
    refused: "a blank optional name",
    stage: agentNeeding([], [" "]),
  },
])(
  "reject needs on $refused",
  /** Only agent work has needs, and each name must be unique and nonblank. */
  function rejectNeeds({ stage }) {
    expectRejectedNeeds(plan([stage]));
  },
);

/** Strict decoding fails and names the rejected key. */
function expectRejectedNeeds(input: unknown) {
  expect(
    /** Decode the plan that must be refused. */
    function decodeRefusedNeeds() {
      return S.decodeUnknownSync(HarnessPlan, strictPlan)(input);
    },
  ).toThrow("needs");
}

/** Name the shared contract of the two sample implementations. */
const digestContract = {
  id: "content-digest",
  version: "1",
};

const digestInput = JSON.stringify({
  text: "abc",
});

/** Expect the published SHA-256 example for abc, as the JSON text a check observes. */
const digestOutput = JSON.stringify({
  sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
});

/** Give the plain check stage a sample tool call, varying the call as a case needs. */
function toolCheck(call: object = {}) {
  return {
    ...check,
    tool: {
      contract: digestContract,
      input: digestInput,
      ...call,
    },
  };
}

test.each([
  {
    call: "no adapter name",
    changes: {},
  },
  {
    call: "an adapter name",
    changes: {
      adapter: "builtin-digest",
    },
  },
  {
    call: "4,096 characters of input",
    changes: {
      input: JSON.stringify("a".repeat(4094)),
    },
  },
])(
  "accept a check stage tool with $call",
  /** The whole call survives strict decoding. */
  function acceptCheckTool({ changes }) {
    const stage = toolCheck(changes);

    const decoded = S.decodeUnknownSync(HarnessPlan, strictPlan)(plan([stage]));

    expectDecodedStage(decoded.stages[0], {
      tool: stage.tool,
    });
  },
);

test.each([
  {
    refused: "a sequence",
    stage: {
      ...root,
      tool: toolCheck().tool,
    },
  },
  {
    refused: "an agent",
    stage: {
      ...agent,
      tool: toolCheck().tool,
    },
  },
  {
    refused: "a check with blank input",
    stage: toolCheck({
      input: " ",
    }),
  },
  {
    refused: "a check with 4,097 characters of input",
    stage: toolCheck({
      input: JSON.stringify("a".repeat(4095)),
    }),
  },
])(
  "reject the tool key on $refused",
  /** Only a check calls a tool, with bounded nonblank input. */
  function rejectToolKey({ stage }) {
    expectRejectedTool(plan([stage]));
  },
);

/** Strict decoding fails and names the rejected key. */
function expectRejectedTool(input: unknown) {
  expect(
    /** Decode the plan that must be refused. */
    function decodeRefusedTool() {
      return S.decodeUnknownSync(HarnessPlan, strictPlan)(input);
    },
  ).toThrow("tool");
}

/** Trust exactly these executors, keeping the rest of the host's policy. */
function withExecutors(host: HarnessHost, ...entries: Registration<Executor>[]): HarnessHost {
  return {
    ...host,
    executors: Result.getOrThrow(createRegistry(entries)),
  };
}

/** Name the controlled runtime as the configured default. */
const controlledDefault = {
  adapter: "controlled",
  from: ["run:default.jsonc"],
} as const;

/** Name OpenCode as the configured default. */
const openCodeDefault = {
  adapter: "opencode",
  from: ["run:default.jsonc"],
} as const;

/** Name the implementation that one stage uses, as admission receives it. */
type AdmittedChoice = {
  /** Identify the stage. */
  readonly stage: string;

  /** Name the adapter that serves the stage. */
  readonly adapter: string;
};

/** Trust OpenCode and the supplied controlled registration, with the controlled one as default. */
function controlledHost(options: Options, controlled: Registration<Executor>): HarnessHost {
  const host = withExecutors(client(options), openCodeExecutor(options), controlled);

  return {
    ...host,
    fallback: controlledDefault,
  };
}

/** Put two agent stages in sequence, each with its own optional adapter choice. */
function pairedPlan(firstChoice: object, secondChoice: object) {
  const first = {
    ...agent,
    id: "STAGE-first",
    parent: root.id,
  };

  const second = {
    ...agent,
    id: "STAGE-second",
    parent: root.id,
  };

  return plan([
    {
      ...root,
      units: 2,
      result: second.id,
    },
    {
      ...first,
      ...firstChoice,
    },
    {
      ...second,
      ...secondChoice,
    },
  ]);
}

/** Put the given stages under the root, one unit each, with the last one as the result. */
function sequencePlan(
  stages: readonly {
    /** Identify the stage, so the root can name its result. */
    readonly id: string;
  }[],
) {
  const children: unknown[] = [];

  for (const stage of stages) {
    children.push({
      ...stage,
      parent: root.id,
    });
  }

  return plan([
    {
      ...root,
      units: stages.length,
      result: stages.at(-1)?.id,
    },
    ...children,
  ]);
}

/** Read the exact bytes and digest of every stored harness definition. */
const storedDefinitions = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql<{
    /** Receive the frozen definition as JSON text. */
    definition: string;

    /** Receive the digest of those bytes. */
    digest: string;
  }>`select definition,digest from tessera_harness`;
});

/** Parse the only stored definition, or an empty object when no run exists. */
function parseDefinition(
  rows: readonly {
    /** Receive the frozen definition as JSON text. */
    readonly definition: string;
  }[],
) {
  return JSON.parse(rows[0]?.definition ?? "{}");
}

/** The stored definition has exactly these keys, in this order. */
function expectDefinitionKeys(observed: object, expected: readonly string[]) {
  expect(Object.keys(observed)).toEqual(expected);
}

/** The stored value matches exactly, so an extra or missing binding fails. */
function expectStoredValue(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Fingerprint the OpenCode settings and the assigned place that a binding covers. */
function openCodeSettings({ baseUrl, directory, workspace, model }: Options) {
  const identity = [baseUrl, directory, workspace, model.providerID, model.id];

  const place = [directory, workspace];

  return jsonDigest([identity, place]);
}

/** Fingerprint the controlled endpoint and the assigned place that a binding covers. */
function controlledSettings({ directory, workspace }: Options) {
  const identity = ["controlled://default"];

  const place = [directory, workspace];

  return jsonDigest([identity, place]);
}

/** Build the binding that launch records for an agent stage without optional capabilities. */
function agentBinding(stage: string, adapter: string, origin: object, settings: string) {
  return {
    stage,
    contract: agentContract,
    adapter,
    origin,
    required: [...agentGrants],
    optional: [],
    gaps: [],
    settings,
  };
}

/** Count controlled and OpenCode effects together, so a substitute cannot hide. */
const countEffects = Effect.fn(function* (
  controlled: ReturnType<typeof controlledRuntime>,
  service: {
    /** Count the model calls made through OpenCode. */
    calls: () => number;
  },
) {
  const rows = yield* operations;

  return {
    sessions: controlled.sessions(),
    prompts: controlled.prompts(),
    openCodeOperations: rows.length,
    openCodeCalls: service.calls(),
  };
});

/** A refused or unstarted run leaves every external counter at zero. */
const noEffects = {
  sessions: 0,
  prompts: 0,
  openCodeOperations: 0,
  openCodeCalls: 0,
};

/** One finished OpenCode stage leaves the controlled runtime untouched. */
const openCodeFinished = {
  ...noEffects,
  openCodeOperations: 1,
  openCodeCalls: 1,
};

/** One finished controlled stage leaves OpenCode untouched. */
const controlledFinished = {
  ...noEffects,
  sessions: 1,
  prompts: 1,
};

/** One stage on each adapter finishes without any repeated effect. */
const bothFinished = {
  ...openCodeFinished,
  sessions: 1,
  prompts: 1,
};

/** The external counters match the permitted effects. */
function expectEffects(observed: typeof noEffects, expected: typeof noEffects) {
  expect(observed).toEqual(expected);
}

/** Select every way two stages of one run can reach different adapters. */
const mixedSelections = [
  {
    selection: "a stage choice beside the legacy adapter",
    first: {},
    second: {
      adapter: "controlled",
    },
    defaults: {},
    firstOrigin: {
      _tag: "legacy",
    },
    secondOrigin: {
      _tag: "stage",
      from: ["plan"],
    },
  },
  {
    selection: "a stage choice over a controlled default",
    first: {
      adapter: "opencode",
    },
    second: {},
    defaults: {
      fallback: controlledDefault,
    },
    firstOrigin: {
      _tag: "stage",
      from: ["plan"],
    },
    secondOrigin: {
      _tag: "default",
      from: controlledDefault.from,
    },
  },
];

/** Removed or moved adapters that must not serve a run bound to the original ones. */
function substituteHosts(
  host: HarnessHost,
  options: Options,
  controlled: ReturnType<typeof controlledRuntime>,
) {
  const moved = controlled.executor({
    endpoint: "controlled://moved",
  });

  const movedService = {
    ...options,
    baseUrl: "http://127.0.0.1:1",
  };

  const movedPlace = {
    directory: options.directory,
    workspace: "another-workspace",
  };

  return [
    client(),
    withExecutors(host, openCodeExecutor(options)),
    withExecutors(host, openCodeExecutor(options), moved),
    withExecutors(host, openCodeExecutor(movedService), controlled.executor()),
    {
      ...host,
      place: movedPlace,
    },
  ];
}

/** Choose how the controlled executor differs from the default one. */
type ExecutorFaults = Parameters<ReturnType<typeof controlledRuntime>["executor"]>[0];

/** Trust one controlled executor and grant native names from a set a case can change. */
function nativeHost(
  options: Options,
  controlled: Registration<Executor>,
  native: ReadonlySet<string>,
): HarnessHost {
  /** Read the native names current policy grants. */
  function currentNativeGrants() {
    return [...native];
  }

  return {
    ...controlledHost(options, controlled),
    nativeGrants: currentNativeGrants,
  };
}

/**
 * Grant the usage name for a fixed number of readings and withdraw it for every later one.
 * Counting readings lets the withdrawal fall between any two readings of one step.
 */
function grantsForReadings(host: HarnessHost, readings: number): HarnessHost {
  let remaining = readings;

  /** Spend one granted reading, then report no grant at all. */
  function readNativeGrants() {
    if (remaining === 0) {
      return [];
    }

    remaining -= 1;

    return ["usage"];
  }

  return {
    ...host,
    nativeGrants: readNativeGrants,
  };
}

/** Apply the next queued change inside the submission claim, after the probe has passed. */
function changingAtClaim(
  registration: Registration<Executor>,
  changes: (() => void)[],
): Registration<Executor> {
  /** Apply at most one queued change. */
  function applyNextChange() {
    changes.shift()?.();
  }

  /** Bind the executor with a permit that applies the change first. */
  function bindChanging(...[place, permit]: Parameters<Executor["bind"]>) {
    return registration.implementation.bind(
      place,
      Effect.andThen(Effect.sync(applyNextChange), permit),
    );
  }

  return {
    ...registration,
    implementation: {
      ...registration.implementation,
      bind: bindChanging,
    },
  };
}

/** Build the binding of the single agent stage on the controlled default. */
function controlledAgentBinding(options: Options) {
  const origin = {
    _tag: "default",
    from: controlledDefault.from,
  };

  return agentBinding(agent.id, "controlled", origin, controlledSettings(options));
}

/** Report whether a prompt enabled the usage report. */
function enablesReport(enabled: readonly string[]) {
  return enabled.includes(usageReportName);
}

/** Each accepted prompt, in order, did or did not enable the usage report. */
function expectReportEnabled(
  observed: readonly (readonly string[])[],
  expected: readonly boolean[],
) {
  expect(observed.map(enablesReport)).toEqual(expected);
}

/** Choose, keep and recover one executor binding for each agent stage. */
function adapterBindings({
  database,
  start,
  read,
  step,
  cancel,
  drain,
  stepUntilStatus,
  until,
}: HarnessContext) {
  /** Refuse each substitute host and leave the saved run as it was. */
  async function expectSubstitutesDenied(
    ticket: HarnessTicket,
    substitutes: readonly HarnessHost[],
  ) {
    const saved = await read();

    for (const substitute of substitutes) {
      await expectHarnessRejection(step(ticket, substitute), {
        reason: "Denied",
      });
    }

    expectUnchangedSnapshot(await read(), saved);
  }

  test.each(mixedSelections)(
    "run two stages on their own adapters: $selection",
    /** Each operation appears only in the store of the adapter its stage recorded. */
    async function runMixedAdapters({ first, second, defaults, firstOrigin, secondOrigin }) {
      await fixture(
        /** Finish both stages after the default is removed, then inspect the two stores. */
        async function finishOnBothAdapters(service) {
          const { options } = service;

          const controlled = controlledRuntime();

          const host = withExecutors(
            client(options),
            openCodeExecutor(options),
            controlled.executor(),
          );

          await start(pairedPlan(first, second), {
            ...host,
            ...defaults,
          });

          // Later steps use no default: a saved binding must never consult it again.
          const observing = await until(host, "observe");

          await database().runPromise(completion(observing, options));

          const done = await until(host, "succeeded");

          expectHarnessState(done, {
            spent: 2,
          });

          const definition = parseDefinition(await database().runPromise(storedDefinitions));

          expectDefinitionKeys(definition, ["plan", "registration", "bindings"]);

          expectStoredValue(definition.registration, jsonDigest(["fixture-v1", null]));

          expectStoredValue(definition.bindings, [
            agentBinding("STAGE-first", "opencode", firstOrigin, openCodeSettings(options)),
            agentBinding("STAGE-second", "controlled", secondOrigin, controlledSettings(options)),
          ]);

          const [openCodeAttempt, controlledAttempt] = done.progress.attempts;

          expectOperationFields(await database().runPromise(operations), [
            {
              operation_id: openCodeAttempt?.operationId,
            },
          ]);

          expectHarnessAttempts(done.progress.attempts.slice(1), [
            {
              session: `controlled-${controlledAttempt?.operationId}`,
            },
          ]);

          expectEffects(
            await database().runPromise(countEffects(controlled, service)),
            bothFinished,
          );

          expectServiceCount(service.prompts(), 1);
        },
        "complete",
      );
    },
    120000,
  );

  test.each([
    {
      change: "the executor registry is removed",
      /** Offer no executor and no place. */
      rebuild: () => client(),
    },
    {
      change: "the service target moves",
      /** Point OpenCode at another origin. */
      rebuild: (options: Options) =>
        client({
          ...options,
          baseUrl: "http://127.0.0.1:1",
        }),
    },
  ])(
    "finish a check-only run after $change",
    /** A run without agent stages depends on no adapter. */
    async function finishCheckOnlyRun({ rebuild }) {
      await fixture(
        /** Start with executors, then drive the run on the changed host. */
        async function driveWithoutOriginalService(service) {
          const controlled = controlledRuntime();

          const first = await start(plan([check]), client(service.options));

          const done = await drain(first, rebuild(service.options));

          expectHarnessState(done, {
            status: "succeeded",
            spent: 1,
          });

          const definition = parseDefinition(await database().runPromise(storedDefinitions));

          expectStoredValue(definition.bindings, []);

          expectStoredValue(definition.registration, jsonDigest(["fixture-v1", null]));

          expectEffects(await database().runPromise(countEffects(controlled, service)), noEffects);
        },
      );
    },
    60000,
  );

  test(
    "refuse an unusable executor before any harness record",
    /** Unknown, incompatible or unplaced executors fail closed at launch. */
    async function refuseUnusableExecutor() {
      await fixture(
        /** Offer each refused launch and verify that nothing was created. */
        async function launchRefused(service) {
          const { options } = service;

          const controlled = controlledRuntime();

          const host = withExecutors(
            client(options),
            openCodeExecutor(options),
            controlled.executor(),
          );

          const outdated = withExecutors(host, {
            ...controlled.executor(),
            contract: {
              ...agentContract,
              version: "2",
            },
          });

          const { place: _place, ...unplaced } = host;

          const chosen = plan([
            {
              ...agent,
              adapter: "controlled",
            },
          ]);

          const unknownChoice = plan([
            {
              ...agent,
              adapter: "missing",
            },
          ]);

          const unknownDefault = {
            ...host,
            fallback: {
              ...controlledDefault,
              adapter: "missing",
            },
          };

          for (const [target, input] of [
            [host, unknownChoice],
            [unknownDefault, plan([agent])],
            [outdated, chosen],
            [unplaced, chosen],
            [client(), plan([agent])],
          ] as const) {
            await expectHarnessRejection(start(input, target), {
              reason: "Invalid",
            });
          }

          expectStoredValue(await database().runPromise(storedDefinitions), []);

          expectEffects(await database().runPromise(countEffects(controlled, service)), noEffects);
        },
      );
    },
    60000,
  );

  test(
    "check only the selected executor's store before a harness is recorded",
    /** A plan on an unusable store is refused, and plans that do not use it still run. */
    async function refuseUnusableStore() {
      await fixture(
        /** Drop the OpenCode ledger, then launch each kind of plan on the same host. */
        async function launchWithoutLedger(service) {
          const { options } = service;

          const controlled = controlledRuntime();

          const host = withExecutors(
            client(options),
            openCodeExecutor(options),
            controlled.executor(),
          );

          await database().runPromise(dropLedger);

          await expectHarnessRejection(start(plan([agent]), host), {
            reason: "Invalid",
          });

          expectStoredValue(await database().runPromise(storedDefinitions), []);

          expectServiceCount(controlled.sessions(), 0);

          const chosen = plan([
            {
              ...agent,
              adapter: "controlled",
            },
          ]);

          await start(chosen, host);

          expectHarnessState(await until(host, "succeeded"), {
            status: "succeeded",
          });

          await database().runPromise(startSecondExecution);

          const checkOnly = {
            ...plan([check]),
            ...secondKey,
          };

          expectStartedExecution(await start(checkOnly, host), secondKey);

          expectServiceCount(service.calls(), 0);
        },
      );
    },
    60000,
  );

  /** The launch returns a ticket for the requested execution. */
  function expectStartedExecution(observed: HarnessTicket, expected: object) {
    expect(observed).toMatchObject(expected);
  }

  /** Record every probe that reaches this registration, without changing its answer. */
  function recordingProbes(
    registration: Registration<Executor>,
    probed: string[],
  ): Registration<Executor> {
    const { bind } = registration.implementation;

    /** Bind the original services and replace only their probe. */
    function bindRecording(...[place, permit]: Parameters<Executor["bind"]>) {
      const bound = bind(place, permit);

      /** Wrap the bound probe so that each request leaves a record. */
      const services = Effect.gen(function* () {
        const context = yield* ServiceLayer.build(bound);

        const { probe } = Context.get(context, AgentRuntime);

        /** Record the adapter, then answer as the original runtime does. */
        function recordProbe(...request: Parameters<typeof probe>) {
          probed.push(registration.adapter);

          return probe(...request);
        }

        return Context.add(context, AgentRuntime, {
          probe: recordProbe,
        });
      });

      return ServiceLayer.effectContext(services);
    }

    return {
      ...registration,
      implementation: {
        ...registration.implementation,
        bind: bindRecording,
      },
    };
  }

  /** Admit a plan only when every agent stage names the controlled adapter. */
  function admitControlledStages({ stages }: HarnessPlan) {
    /** The stage runs no agent, or names the allowed adapter. */
    function isAllowedStage(stage: HarnessPlan["stages"][number]) {
      return stage._tag !== "agent" || stage.adapter === "controlled";
    }

    return stages.every(isAllowedStage);
  }

  test.each([
    {
      name: "a registered",
      adapter: "opencode",
    },
    {
      name: "an unknown",
      adapter: "missing",
    },
  ])(
    "deny a refused plan that names $name adapter before binding it",
    /** A refused caller cannot learn from the answer whether the adapter exists. */
    async function denyBeforeBinding({ adapter }) {
      await fixture(
        /** Offer the refused plan, verify that nothing happened, then start an allowed one. */
        async function refuseThenAdmit(service) {
          const { options } = service;

          const controlled = controlledRuntime();

          const probed: string[] = [];

          const host = {
            ...withExecutors(
              client(options),
              recordingProbes(openCodeExecutor(options), probed),
              recordingProbes(controlled.executor(), probed),
            ),
            admit: admitControlledStages,
          };

          const refused = plan([
            {
              ...agent,
              adapter,
            },
          ]);

          const refusal = start(refused, host);

          await expectHarnessRejection(refusal, {
            reason: "Denied",
          });

          await expectNoRefusedStage(refusal);

          expectStoredValue(await database().runPromise(storedDefinitions), []);

          expectEffects(await database().runPromise(countEffects(controlled, service)), noEffects);

          expectStoredValue(probed, []);

          const allowed = plan([
            {
              ...agent,
              adapter: "controlled",
            },
          ]);

          expectStartedExecution(await start(allowed, host), key);
        },
      );
    },
    60000,
  );

  /** Admit a plan unless one of its stages would be served by the controlled adapter. */
  function admitWithoutControlled(_plan: HarnessPlan, choices: readonly AdmittedChoice[] = []) {
    /** The controlled adapter would serve this stage. */
    function choosesControlled({ adapter }: AdmittedChoice) {
      return adapter === "controlled";
    }

    return !choices.some(choosesControlled);
  }

  /** Record every request sent to OpenCode, then send it through the original transport. */
  function recordingRequests(options: Options, requests: string[]): Options {
    const send = options.fetch ?? fetch;

    /** Record the target before the request leaves. */
    async function recordRequest(request: Parameters<typeof fetch>[0], init?: RequestInit) {
      requests.push(String(request instanceof Request ? request.url : request));

      return send(request, init);
    }

    return {
      ...options,
      fetch: recordRequest,
    };
  }

  test.each([
    {
      phase: "send",
      interrupts: 0,
      effects: {
        ...noEffects,
        sessions: 1,
      },
    },
    {
      phase: "observe",
      interrupts: 1,
      effects: controlledFinished,
    },
  ] as const)(
    "stop a run at $phase when admission refuses the executor its binding saved",
    /** Admission judges the adapter that really serves the run, not the host's current default. */
    async function refuseSavedExecutor({ phase, interrupts, effects }) {
      await fixture(
        /** Move the default, refuse the saved executor, and follow the stop. */
        async function withdrawSavedExecutor(service) {
          const controlled = controlledRuntime();

          const runtime = runningUntilCancelled(controlled.executor());

          const requests: string[] = [];

          const host = controlledHost(
            recordingRequests(service.options, requests),
            runtime.registration,
          );

          await start(plan([agent]), host);

          const pending = await until(host, phase);

          const withdrawn = {
            ...host,
            fallback: openCodeDefault,
            admit: admitWithoutControlled,
          };

          const stopping = await step(pending.ticket, withdrawn);

          expectHarnessState(await read(withdrawn), {
            ticket: stopping,
            progress: {
              stop: "cancelled",
            },
          });

          expectHarnessState(await until(withdrawn, "cancelled"), {
            spent: 1,
            output: null,
          });

          expectServiceCount(runtime.interrupts(), interrupts);

          expectEffects(await database().runPromise(countEffects(controlled, service)), effects);

          expectStoredValue(requests, []);
        },
      );
    },
    60000,
  );

  /** Keep the choices of every admission question and answer all of them the same way. */
  function recordingAdmission(
    host: HarnessHost,
    received: (readonly AdmittedChoice[])[],
    admitted: boolean,
  ): HarnessHost {
    /** Record the choices, which are absent when the caller passes none. */
    function recordAdmission(_plan: HarnessPlan, choices: readonly AdmittedChoice[] = []) {
      received.push(choices);

      return admitted;
    }

    return {
      ...host,
      admit: recordAdmission,
    };
  }

  /** Name both defaults of a host, neither of which any registry holds. */
  function unregisteredDefaults(host: HarnessHost): HarnessHost {
    const { registration } = countedDigest(builtinDigest);

    return {
      ...toolHost(host, [registration], "host-tool"),
      fallback: {
        adapter: "host-executor",
        from: ["run:default.jsonc"],
      },
    };
  }

  /** Offer the digest tool without any default, and leave the executor default unset. */
  function withoutDefaults(host: HarnessHost): HarnessHost {
    const { registration } = countedDigest(builtinDigest);

    return toolHost(host, [registration]);
  }

  test.each([
    {
      naming: "stages and both defaults",
      configure: unregisteredDefaults,
      stages: [
        {
          ...agent,
          id: "STAGE-chosen-agent",
          adapter: "stage-executor",
        },
        {
          ...agent,
          id: "STAGE-default-agent",
        },
        {
          ...toolCheck({
            adapter: "stage-tool",
          }),
          id: "STAGE-chosen-check",
        },
        {
          ...toolCheck(),
          id: "STAGE-default-check",
        },
      ],
      choices: [
        {
          stage: "STAGE-chosen-agent",
          adapter: "stage-executor",
        },
        {
          stage: "STAGE-default-agent",
          adapter: "host-executor",
        },
        {
          stage: "STAGE-chosen-check",
          adapter: "stage-tool",
        },
        {
          stage: "STAGE-default-check",
          adapter: "host-tool",
        },
      ],
    },
    {
      naming: "nothing",
      configure: withoutDefaults,
      stages: [agent, toolCheck()],
      choices: [
        {
          stage: agent.id,
          adapter: "opencode",
        },
      ],
    },
  ])(
    "give admission the implementation names at launch, with $naming",
    /** Names follow precedence alone, so a refused plan never consults a registry. */
    async function admitLaunchChoices({ configure, stages, choices }) {
      const received: (readonly AdmittedChoice[])[] = [];

      const host = recordingAdmission(configure(client()), received, false);

      await expectHarnessRejection(start(sequencePlan(stages), host), {
        reason: "Denied",
      });

      expectStoredValue(received, [choices]);

      expectStoredValue(await database().runPromise(storedDefinitions), []);
    },
    60000,
  );

  /** At least one admission question was asked, and every one carried these choices. */
  function expectEveryAdmission(
    observed: readonly (readonly AdmittedChoice[])[],
    expected: readonly AdmittedChoice[],
  ) {
    expect(observed.length).toBeGreaterThan(0);

    for (const choices of observed) {
      expect(choices).toEqual(expected);
    }
  }

  test(
    "give admission the legacy adapter for a run stored without bindings",
    /** Such a run can only use OpenCode, whatever default the host names now. */
    async function admitLegacyChoice() {
      await fixture(
        /** Continue a seeded run beside a controlled default until its prompt is due. */
        async function continueSeededRun(service) {
          const { options } = service;

          const controlled = controlledRuntime();

          await database().runPromise(seedLegacyRun(legacyDefinition(plan([agent]), options)));

          const received: (readonly AdmittedChoice[])[] = [];

          const host = recordingAdmission(
            controlledHost(options, controlled.executor()),
            received,
            true,
          );

          await until(host, "send");

          expectEveryAdmission(received, [
            {
              stage: agent.id,
              adapter: "opencode",
            },
          ]);
        },
      );
    },
    60000,
  );

  test(
    "give admission the saved tool name after the host default changes",
    /** A check keeps its saved tool, so admission must judge that one and not the new default. */
    async function admitSavedTool() {
      const digest = digestPair();

      await start(plan([toolCheck()]), toolHost(client(), digest.entries, "builtin-digest"));

      const received: (readonly AdmittedChoice[])[] = [];

      const changed = recordingAdmission(
        toolHost(client(), digest.entries, "webcrypto-digest"),
        received,
        true,
      );

      // One step reserves the check and another calls its tool, both on the changed host.
      const done = await until(changed, "succeeded");

      expectHarnessState(done, {
        spent: 1,
      });

      expectRecorded(digest.calls, {
        "builtin-digest": ["reply"],
        "webcrypto-digest": [],
      });

      expectEveryAdmission(received, [
        {
          stage: check.id,
          adapter: "builtin-digest",
        },
      ]);
    },
    60000,
  );

  test(
    "keep the OpenCode target captured at registration",
    /** A later change to the caller's options cannot redirect the bound service or its model. */
    async function keepCapturedTarget() {
      await fixture(
        /** Change the registered options, then finish on the original service. */
        async function finishAfterOptionsChange(service) {
          const { options } = service;

          const registered = {
            ...options,
          };

          const host = withExecutors(client(options), openCodeExecutor(registered));

          registered.baseUrl = "http://127.0.0.1:1";

          registered.model = {
            providerID: "another-provider",
            id: "another-model",
          };

          await start(plan([agent]), host);

          const observing = await until(host, "observe");

          await database().runPromise(completion(observing, options));

          await until(host, "succeeded");

          expectOperationCount(await database().runPromise(operations), 1);

          expectServiceCount(service.calls(), 1);

          expectServiceCount(service.prompts(), 1);
        },
        "complete",
      );
    },
    120000,
  );

  test(
    "block a removed or moved executor without a substitute",
    /** Every binding of the run must resolve before any move, including a later stage's. */
    async function blockWithdrawnExecutor() {
      await fixture(
        /** Withdraw adapters during each stage, then finish on the original registrations. */
        async function withdrawExecutors(service) {
          const { options } = service;

          const controlled = controlledRuntime();

          const host = withExecutors(
            client(options),
            openCodeExecutor(options),
            controlled.executor(),
          );

          const substitutes = substituteHosts(host, options, controlled);

          const input = pairedPlan(
            {},
            {
              adapter: "controlled",
            },
          );

          const first = await start(input, host);

          await expectSubstitutesDenied(first, substitutes);

          expectEffects(await database().runPromise(countEffects(controlled, service)), noEffects);

          const observing = await until(host, "observe");

          await database().runPromise(completion(observing, options));

          const send = await until(host, "send");

          await expectSubstitutesDenied(send.ticket, substitutes);

          expectEffects(await database().runPromise(countEffects(controlled, service)), {
            ...openCodeFinished,
            sessions: 1,
          });

          const done = await until(host, "succeeded");

          expectHarnessState(done, {
            spent: 2,
          });

          expectEffects(
            await database().runPromise(countEffects(controlled, service)),
            bothFinished,
          );
        },
        "complete",
      );
    },
    120000,
  );

  /** Offer the same executors from hosts that differ only in where the work is assigned. */
  function relocatedHosts(host: HarnessHost, { directory, workspace }: Options): HarnessHost[] {
    const otherDirectory = {
      directory: `${directory}-moved`,
      workspace,
    };

    const otherWorkspace = {
      directory,
      workspace: "another-workspace",
    };

    return [
      {
        ...host,
        place: otherDirectory,
      },
      {
        ...host,
        place: otherWorkspace,
      },
    ];
  }

  test(
    "open no session from another directory or workspace",
    /** The saved binding covers the place even when the executor's identity omits it. */
    async function refuseRelocatedOpening() {
      await fixture(
        /** Offer the waiting run to relocated hosts, then finish it on the original one. */
        async function openOnOriginalPlace(service) {
          const { options } = service;

          const controlled = controlledRuntime();

          const host = controlledHost(options, controlled.executor());

          await start(plan([agent]), host);

          const open = await until(host, "open");

          await expectSubstitutesDenied(open.ticket, relocatedHosts(host, options));

          expectEffects(await database().runPromise(countEffects(controlled, service)), noEffects);

          const done = await drain(open.ticket, host);

          expectHarnessState(done, {
            status: "succeeded",
          });
        },
      );
    },
    60000,
  );

  test(
    "cancel a run whose executor was removed",
    /** Stopping needs no executor, so a withdrawn binding cannot trap the run. */
    async function cancelWithoutExecutor() {
      await fixture(
        /** Cancel before dispatch through a host that no longer trusts the bound adapter. */
        async function cancelOnReducedHost(service) {
          const { options } = service;

          const controlled = controlledRuntime();

          const host = controlledHost(options, controlled.executor());

          await start(plan([agent]), host);

          const send = await until(host, "send");

          const reduced = withExecutors(host, openCodeExecutor(options));

          await expectSubstitutesDenied(send.ticket, [reduced]);

          await cancel(send.ticket, reduced);

          expectHarnessState(await read(), {
            status: "cancelled",
            spent: 1,
            output: null,
          });

          expectEffects(await database().runPromise(countEffects(controlled, service)), {
            ...noEffects,
            sessions: 1,
          });
        },
      );
    },
    60000,
  );

  test.each([
    {
      lost: "session",
      before: "open",
      saved: "locate",
    },
    {
      lost: "prompt",
      before: "send",
      saved: "observe",
    },
  ] as const)(
    "resolve a lost $lost reply through the saved executor",
    /** The recorded intent is looked up, never repeated. */
    async function recoverLostExecutorReply({ lost, before, saved }) {
      await fixture(
        /** Lose one controlled reply, then finish the run and count its effects. */
        async function recoverThroughBinding(service) {
          const controlled = controlledRuntime();

          const faulty = controlled.executor({
            lose: lost,
          });

          const host = controlledHost(service.options, faulty);

          await start(plan([agent]), host);

          const pending = await until(host, before);

          await expectHarnessRejection(step(pending.ticket, host), {
            reason: "UnknownOutcome",
          });

          const recorded = await read(host);

          expectHarnessState(recorded, {
            pending: {
              _tag: saved,
            },
          });

          await until(host, "succeeded");

          expectEffects(
            await database().runPromise(countEffects(controlled, service)),
            controlledFinished,
          );
        },
      );
    },
    60000,
  );

  /** Trust one controlled executor on a host that natively grants both needs. */
  function grantedHost(options: Options, faults: ExecutorFaults) {
    const controlled = controlledRuntime();

    const native = new Set(["usage", usageReportName]);

    return {
      controlled,
      native,
      host: nativeHost(options, controlled.executor(faults), native),
    };
  }

  test(
    "finish a stage whose need only a session can prove",
    /** Permitted isolated preparation opens the session that then proves the need. */
    async function proveStageNeed() {
      await fixture(
        /** Run to completion and compare the recorded requirements. */
        async function finishProvenStage(service) {
          const { controlled, host } = grantedHost(service.options, {
            unverified: ["usage"],
          });

          await start(neededPlan(usageNeeds), host);

          await until(host, "succeeded");

          const definition = parseDefinition(await database().runPromise(storedDefinitions));

          expectStoredValue(definition.bindings, [
            {
              ...controlledAgentBinding(service.options),
              required: [...agentGrants, "usage"],
            },
          ]);

          expectEffects(
            await database().runPromise(countEffects(controlled, service)),
            controlledFinished,
          );
        },
      );
    },
    60000,
  );

  test.each([
    {
      policy: "grants no preparation",
      extra: [],
    },
    {
      policy: "names the plan grant as a native one",
      extra: ["prepareSession"],
    },
  ])(
    "open no session when policy $policy",
    /** Only the plan grant permits preparation, so a native source cannot supply it. */
    async function withholdSession({ extra }) {
      await fixture(
        /** Step the opening of a stage that lacks the plan grant. */
        async function openWithoutGrant(service) {
          const controlled = controlledRuntime();

          const executor = controlled.executor({
            unverified: ["usage"],
          });

          const host = nativeHost(service.options, executor, new Set(["usage", ...extra]));

          await start(neededPlan(usageNeeds, agentGrants), host);

          const open = await until(host, "open");

          await expectHarnessRejection(step(open.ticket, host), {
            reason: "Denied",
          });

          expectEffects(await database().runPromise(countEffects(controlled, service)), noEffects);
        },
      );
    },
    60000,
  );

  test(
    "send nothing while the session has not proven the need",
    /** Admission to a session is not readiness to send. */
    async function withholdUnprovenStagePrompt() {
      await fixture(
        /** Reach the send step and repeat it against a session that proves nothing. */
        async function repeatUnprovenSend(service) {
          const { controlled, host } = grantedHost(service.options, {
            unverified: ["usage"],
            proves: false,
          });

          await start(neededPlan(usageNeeds), host);

          const send = await until(host, "send");

          await expectHarnessRejection(step(send.ticket, host), {
            reason: "Denied",
          });

          await expectHarnessRejection(step((await read(host)).ticket, host), {
            reason: "Denied",
          });

          expectEffects(await database().runPromise(countEffects(controlled, service)), {
            ...noEffects,
            sessions: 1,
          });
        },
      );
    },
    60000,
  );

  test.each([
    {
      need: "a need that only unsafe preparation could prove",
      name: "usage",
      faults: {
        unverified: ["usage"],
        preparation: "unsafe",
      },
    },
    {
      need: "a required extension the adapter lacks",
      name: usageReportName,
      faults: {},
    },
  ] as const)(
    "refuse $need before any harness record",
    /** A need that can never be proven creates nothing. */
    async function refuseUnprovableStageNeed({ name, faults }) {
      await fixture(
        /** Offer the launch and verify that no record or effect exists. */
        async function launchUnprovable(service) {
          const { controlled, host } = grantedHost(service.options, faults);

          const input = neededPlan({
            required: [name],
            optional: [],
          });

          await expectHarnessRejection(start(input, host), {
            reason: "Invalid",
          });

          expectStoredValue(await database().runPromise(storedDefinitions), []);

          expectEffects(await database().runPromise(countEffects(controlled, service)), noEffects);
        },
      );
    },
    60000,
  );

  test.each([
    {
      moment: "before the send step",
      claimed: false,
      first: {
        reason: "Denied",
      },
    },
    {
      moment: "while the submission is claimed",
      claimed: true,
      // The adapter decides how a refused claim is reported; the next step names the denial.
      first: {},
    },
  ])(
    "send nothing after a native grant is revoked $moment",
    /** Current native grants gate every step, including the submission transaction. */
    async function revokeNativeGrant({ claimed, first }) {
      await fixture(
        /** Revoke at the send step, then restore the grant and finish. */
        async function revokeAndRestore(service) {
          const controlled = controlledRuntime();

          const native = new Set(["usage"]);

          const claimChanges: (() => void)[] = [];

          const executor = changingAtClaim(
            controlled.executor({
              unverified: ["usage"],
            }),
            claimChanges,
          );

          const host = nativeHost(service.options, executor, native);

          /** Withdraw the native grant. */
          function revoke() {
            native.delete("usage");
          }

          await start(neededPlan(usageNeeds), host);

          const send = await until(host, "send");

          if (claimed) {
            claimChanges.push(revoke);
          } else {
            revoke();
          }

          await expectHarnessRejection(step(send.ticket, host), first);

          await expectHarnessRejection(step((await read(host)).ticket, host), {
            reason: "Denied",
          });

          expectEffects(await database().runPromise(countEffects(controlled, service)), {
            ...noEffects,
            sessions: 1,
          });

          native.add("usage");

          await until(host, "succeeded");

          expectEffects(
            await database().runPromise(countEffects(controlled, service)),
            controlledFinished,
          );
        },
      );
    },
    60000,
  );

  test.each([
    {
      adapter: "lacks the extension",
      faults: {},
      granted: true,
      gaps: [usageReportName],
      delivered: false,
    },
    {
      adapter: "supplies the permitted extension",
      faults: {
        extension: true,
      },
      granted: true,
      gaps: [],
      delivered: true,
    },
    {
      adapter: "supplies an extension policy does not grant",
      faults: {
        extension: true,
      },
      granted: false,
      gaps: [],
      delivered: false,
    },
  ] as const)(
    "finish a stage with an optional extension when the adapter $adapter",
    /** An optional extension never blocks, and is enabled only when supplied and granted. */
    async function useOptionalStageExtension({ faults, granted, gaps, delivered }) {
      await fixture(
        /** Finish the stage and compare its gaps with what the prompt enabled. */
        async function finishWithOptionalNeed(service) {
          const { controlled, native, host } = grantedHost(service.options, faults);

          if (!granted) {
            native.delete(usageReportName);
          }

          const input = neededPlan({
            required: [],
            optional: [usageReportName],
          });

          await start(input, host);

          await until(host, "succeeded");

          const definition = parseDefinition(await database().runPromise(storedDefinitions));

          expectStoredValue(definition.bindings, [
            {
              ...controlledAgentBinding(service.options),
              optional: [usageReportName],
              gaps,
            },
          ]);

          expectReportEnabled(controlled.enabled(), [delivered]);
        },
      );
    },
    60000,
  );

  test(
    "stop and drain a run whose required native grant is withdrawn after submission",
    /** The submitted prompt must not keep running without the grant, and a regrant revives nothing. */
    async function stopOnWithdrawal() {
      await fixture(
        /** Revoke during observation with no other stop reason, then restore and drain. */
        async function revokeAndDrain(service) {
          const controlled = controlledRuntime();

          const runtime = runningUntilCancelled(
            controlled.executor({
              unverified: ["usage"],
            }),
          );

          const native = new Set(["usage"]);

          const host = nativeHost(service.options, runtime.registration, native);

          await start(neededPlan(usageNeeds), host);

          const observing = await until(host, "observe");

          native.delete("usage");

          const stopping = await step(observing.ticket, host);

          expectHarnessState(await read(host), {
            ticket: stopping,
            status: "stopping",
            progress: {
              stop: "cancelled",
            },
          });

          native.add("usage");

          expectHarnessState(await until(host, "cancelled"), {
            spent: 1,
            output: null,
          });

          expectServiceCount(runtime.interrupts(), 1);

          expectEffects(
            await database().runPromise(countEffects(controlled, service)),
            controlledFinished,
          );
        },
      );
    },
    60000,
  );

  test.each([0, 1, 2, 3])(
    "interrupt a submitted prompt when its required grant is withdrawn after %i more readings",
    /** A withdrawal between two readings of one step must still stop the run and interrupt. */
    async function stopOnWithdrawalMidStep(readings) {
      await fixture(
        /** Withdraw the grant at a chosen reading during observation and follow the stop. */
        async function withdrawAtReading(service) {
          const controlled = controlledRuntime();

          const runtime = runningUntilCancelled(
            controlled.executor({
              unverified: ["usage"],
            }),
          );

          const host = nativeHost(service.options, runtime.registration, new Set(["usage"]));

          await start(neededPlan(usageNeeds), host);

          await until(host, "observe");

          const withdrawing = grantsForReadings(host, readings);

          expectHarnessState(await stepUntilStatus(withdrawing, "cancelled"), {
            spent: 1,
            output: null,
          });

          expectServiceCount(runtime.interrupts(), 1);

          expectEffects(
            await database().runPromise(countEffects(controlled, service)),
            controlledFinished,
          );
        },
      );
    },
    60000,
  );

  test(
    "keep watching a submitted prompt after the runtime stops offering a required name",
    /** A lost offer must not end the watch, or nobody could interrupt the agent at the deadline. */
    async function watchWithoutOfferedName() {
      await fixture(
        /** Submit while the name is proven, then watch on a probe that no longer offers it. */
        async function watchThenExpire(service) {
          const controlled = controlledRuntime();

          const native = new Set(["usage"]);

          const offering = controlled.executor({
            unverified: ["usage"],
          });

          // Both registrations share one identity and declaration, so the saved binding resolves.
          const runtime = runningUntilCancelled(
            controlled.executor({
              unverified: ["usage"],
              proves: false,
            }),
          );

          const host = nativeHost(service.options, offering, native);

          const reduced = nativeHost(service.options, runtime.registration, native);

          await start(neededPlan(usageNeeds), host);

          const observing = await until(host, "observe");

          expectHarnessTicket(await step(observing.ticket, reduced), observing.ticket);

          expectHarnessTicket(await step(observing.ticket, reduced), observing.ticket);

          expectServiceCount(runtime.interrupts(), 0);

          await database().runPromise(stopCondition("expiry"));

          expectHarnessState(await stepUntilStatus(reduced, "timeout"), {
            spent: 1,
            output: null,
          });

          expectServiceCount(runtime.interrupts(), 1);

          expectEffects(
            await database().runPromise(countEffects(controlled, service)),
            controlledFinished,
          );
        },
      );
    },
    60000,
  );

  test(
    "keep a submitted prompt when an optional native grant is withdrawn",
    /** Only a required name stops submitted work. */
    async function keepOptionalWithdrawal() {
      await fixture(
        /** Revoke the optional grant during observation and finish the run. */
        async function revokeOptionalAndFinish(service) {
          const { controlled, native, host } = grantedHost(service.options, {
            extension: true,
          });

          const input = neededPlan({
            required: [],
            optional: [usageReportName],
          });

          await start(input, host);

          await until(host, "observe");

          native.delete(usageReportName);

          await until(host, "succeeded");

          expectReportEnabled(controlled.enabled(), [true]);

          expectEffects(
            await database().runPromise(countEffects(controlled, service)),
            controlledFinished,
          );
        },
      );
    },
    60000,
  );

  test(
    "cancel a run whose native grant was revoked while its prompt is observed",
    /** Cleanup needs only the lifecycle, so a withdrawn need cannot trap the run. */
    async function cancelAfterRevocation() {
      await fixture(
        /** Revoke after submission, then cancel and drain the original session. */
        async function stopWithoutGrant(service) {
          const { controlled, native, host } = grantedHost(service.options, {
            unverified: ["usage"],
          });

          await start(neededPlan(usageNeeds), host);

          const observing = await until(host, "observe");

          native.delete("usage");

          await cancel(observing.ticket, host);

          expectHarnessState(await until(host, "cancelled"), {
            spent: 1,
            output: null,
          });

          expectEffects(
            await database().runPromise(countEffects(controlled, service)),
            controlledFinished,
          );
        },
      );
    },
    60000,
  );

  test(
    "stop rather than deny when admission and a native grant are withdrawn together",
    /** A refused plan ends the run even though, before submission, the grant alone only denies. */
    async function stopRefusedPlan() {
      await fixture(
        /** Withdraw both before the send step and follow the stop. */
        async function withdrawBoth(service) {
          const { controlled, native, host } = grantedHost(service.options, {
            unverified: ["usage"],
          });

          await start(neededPlan(usageNeeds), host);

          await until(host, "send");

          native.delete("usage");

          const refusing = {
            ...host,
            admit: refuseAdmission,
          };

          expectHarnessState(await until(refusing, "cancelled"), {
            spent: 1,
          });

          expectEffects(await database().runPromise(countEffects(controlled, service)), {
            ...noEffects,
            sessions: 1,
          });
        },
      );
    },
    60000,
  );

  test.each([
    {
      ending: "the deadline passes",
      condition: "expiry",
      stop: "timeout",
    },
    {
      ending: "the execution ends",
      condition: "outer",
      stop: "cancelled",
    },
  ] as const)(
    "stop and drain a run whose required native grant was revoked when $ending",
    /** An ended run keeps its own stop reason when a required grant is also withdrawn. */
    async function stopAfterRevocation({ condition, stop }) {
      await fixture(
        /** Revoke after submission, end the run, then drain the original session. */
        async function drainEndedRun(service) {
          const { controlled, native, host } = grantedHost(service.options, {
            unverified: ["usage"],
          });

          await start(neededPlan(usageNeeds), host);

          const observing = await until(host, "observe");

          native.delete("usage");

          await database().runPromise(stopCondition(condition));

          const stopping = await step(observing.ticket, host);

          expectHarnessState(await read(host), {
            ticket: stopping,
            status: "stopping",
            progress: {
              stop,
            },
          });

          expectHarnessState(await until(host, stop), {
            spent: 1,
            output: null,
          });

          expectEffects(
            await database().runPromise(countEffects(controlled, service)),
            controlledFinished,
          );
        },
      );
    },
    60000,
  );

  test(
    "stop a refused run without its later executor, but hold it without its pending one",
    /** Stopping needs only the pending agent's executor, and nothing substitutes for it. */
    async function stopWithoutLaterExecutor() {
      await fixture(
        /** Refuse admission during the first agent's observation on each reduced host. */
        async function refuseOnReducedHosts(service) {
          const { options } = service;

          const controlled = controlledRuntime();

          const host = withExecutors(
            client(options),
            openCodeExecutor(options),
            controlled.executor(),
          );

          // The first stage chooses the controlled runtime, and the second keeps OpenCode.
          const input = pairedPlan(
            {
              adapter: "controlled",
            },
            {},
          );

          await start(input, host);

          const observing = await until(host, "observe");

          const withoutPending = {
            ...withExecutors(host, openCodeExecutor(options)),
            admit: refuseAdmission,
          };

          await expectSubstitutesDenied(observing.ticket, [withoutPending]);

          const withoutLater = {
            ...withExecutors(host, controlled.executor()),
            admit: refuseAdmission,
          };

          const stopping = await step(observing.ticket, withoutLater);

          expectHarnessState(await read(withoutLater), {
            ticket: stopping,
            status: "stopping",
            progress: {
              stop: "cancelled",
            },
          });

          const done = await until(withoutLater, "cancelled");

          expectHarnessState(done, {
            spent: 1,
            output: null,
          });

          expectHarnessAttempts(done.progress.attempts, [
            {
              _tag: "done",
              stageId: "STAGE-first",
              stopped: "cancelled",
            },
          ]);

          expectEffects(
            await database().runPromise(countEffects(controlled, service)),
            controlledFinished,
          );
        },
      );
    },
    60000,
  );

  test(
    "record a finished prompt without the later executor, then hold the run",
    /** The first result is saved, but the second stage is reserved only where its executor exists. */
    async function holdWithoutLaterExecutor() {
      await fixture(
        /** Finish the first agent's prompt on a host that lacks the second executor. */
        async function recordThenHoldOnReducedHost(service) {
          const { options } = service;

          const controlled = controlledRuntime();

          const host = withExecutors(
            client(options),
            openCodeExecutor(options),
            controlled.executor(),
          );

          // The first stage chooses the controlled runtime, and the second keeps OpenCode.
          const input = pairedPlan(
            {
              adapter: "controlled",
            },
            {},
          );

          await start(input, host);

          const observing = await until(host, "observe");

          const withoutLater = withExecutors(host, controlled.executor());

          const recorded = await step(observing.ticket, withoutLater);

          expectHarnessAttempts((await read(withoutLater)).progress.attempts, [
            {
              _tag: "done",
              stageId: "STAGE-first",
            },
          ]);

          await expectSubstitutesDenied(recorded, [withoutLater]);

          expectEffects(
            await database().runPromise(countEffects(controlled, service)),
            controlledFinished,
          );
        },
      );
    },
    60000,
  );

  test(
    "send nothing when an optional native grant is revoked while the submission is claimed",
    /** A name negotiated as enabled must still be granted when the prompt is claimed. */
    async function revokeOptionalGrantAtClaim() {
      await fixture(
        /** Revoke inside the claim, then let the next step negotiate again and finish. */
        async function revokeThenContinue(service) {
          const controlled = controlledRuntime();

          const native = new Set([usageReportName]);

          const claimChanges: (() => void)[] = [];

          const executor = changingAtClaim(
            controlled.executor({
              extension: true,
            }),
            claimChanges,
          );

          const host = nativeHost(service.options, executor, native);

          /** Withdraw the optional native grant. */
          function revoke() {
            native.delete(usageReportName);
          }

          const input = neededPlan({
            required: [],
            optional: [usageReportName],
          });

          await start(input, host);

          const send = await until(host, "send");

          claimChanges.push(revoke);

          // The adapter decides how a refused claim is reported.
          await expectHarnessRejection(step(send.ticket, host), {});

          expectHarnessState(await read(host), {
            pending: {
              _tag: "send",
            },
          });

          expectEffects(await database().runPromise(countEffects(controlled, service)), {
            ...noEffects,
            sessions: 1,
          });

          await until(host, "succeeded");

          expectEffects(
            await database().runPromise(countEffects(controlled, service)),
            controlledFinished,
          );

          expectReportEnabled(controlled.enabled(), [false]);
        },
      );
    },
    60000,
  );
}

/** Refuse the plan under current policy. */
function refuseAdmission() {
  return false;
}

/**
 * Keep accepted work running until an interrupt reaches the runtime, and record every interrupt.
 * The controlled runtime otherwise completes a prompt at once, which leaves nothing to stop.
 */
function runningUntilCancelled(registration: Registration<Executor>) {
  const { bind } = registration.implementation;

  const interrupted: string[] = [];

  /** Bind the original services and replace only their reconciliation and cancellation. */
  function bindRunning(...[place, permit]: Parameters<Executor["bind"]>) {
    const bound = bind(place, permit);

    /** Wrap the two services that decide whether work still needs an interrupt. */
    const services = Effect.gen(function* () {
      const context = yield* ServiceLayer.build(bound);

      const { reconcile } = Context.get(context, Reconciliation);

      const { cancel } = Context.get(context, Cancellation);

      /** Answer as the original runtime only after the work has been interrupted. */
      function reconcileInterrupted(...[work]: Parameters<typeof reconcile>) {
        if (interrupted.includes(work.session)) {
          return reconcile(work);
        }

        return Effect.succeed({
          state: "running" as const,
        });
      }

      /** Record the interrupt before the original runtime accepts it. */
      function recordInterrupt(...[work]: Parameters<typeof cancel>) {
        interrupted.push(work.session);

        return cancel(work);
      }

      return context.pipe(
        Context.add(Reconciliation, {
          reconcile: reconcileInterrupted,
        }),
        Context.add(Cancellation, {
          cancel: recordInterrupt,
        }),
      );
    });

    return ServiceLayer.effectContext(services);
  }

  /** Count the interrupts that reached the runtime so far. */
  function interrupts() {
    return interrupted.length;
  }

  return {
    registration: {
      ...registration,
      implementation: {
        ...registration.implementation,
        bind: bindRunning,
      },
    },
    interrupts,
  };
}

/** Register one sample implementation and record every call that reaches it. */
function countedDigest(register: typeof builtinDigest, script: Exchange[] = []) {
  const calls: Exchange[] = [];

  /** Take the next scripted outcome, replying once the script is used up. */
  function exchange() {
    const outcome = script.shift() ?? "reply";

    calls.push(outcome);

    return outcome;
  }

  return {
    registration: register(exchange),
    calls,
  };
}

/** Register both sample implementations, each with its own call record. */
function digestPair() {
  const builtin = countedDigest(builtinDigest);

  const webcrypto = countedDigest(webCryptoDigest);

  return {
    entries: [builtin.registration, webcrypto.registration],
    calls: {
      "builtin-digest": builtin.calls,
      "webcrypto-digest": webcrypto.calls,
    },
  };
}

/** Offer sample implementations on a host. Authorization follows the script, then permits. */
function toolHost(
  host: HarnessHost,
  entries: readonly Registration<Bound>[],
  fallback?: string,
  answers: boolean[] = [],
): HarnessHost {
  /** Take the next scripted answer. */
  function nextAnswer() {
    return answers.shift() ?? true;
  }

  /** Answer at the moment of each question, so a grant can change during a call. */
  function authorizeTool() {
    return Effect.sync(nextAnswer);
  }

  const operations: Operations = {
    registry: Result.getOrThrow(createRegistry(entries)),
    authorize: authorizeTool,
  };

  if (!fallback) {
    return {
      ...host,
      operations,
    };
  }

  return {
    ...host,
    operations: {
      ...operations,
      fallback: {
        adapter: fallback,
        from: ["host:operations"],
      },
    },
  };
}

/** Record what each check stage is evaluated with, then evaluate as before. */
function recordingChecks(host: HarnessHost, observed: (string | null)[]): HarnessHost {
  /** Keep the observation of check stages only. */
  function recordObservation(input: Evaluation) {
    if (input.stage._tag === "check") {
      observed.push(input.observation);
    }

    return host.evaluate(input);
  }

  return {
    ...host,
    evaluate: recordObservation,
  };
}

/** Name the origin of a tool that the host's default selected. */
const hostToolOrigin = {
  _tag: "default",
  from: ["host:operations"],
};

/** Name the origin of a choice that the plan's stage made. */
const planOrigin = {
  _tag: "stage",
  from: ["plan"],
};

/** Build the binding that launch records for the check stage's tool. */
function toolBinding(adapter: string, origin: object) {
  // Both sample implementations share one contract, so either one supplies these three values.
  const { id, version, capability } = countedDigest(builtinDigest).registration.implementation;

  return {
    stage: check.id,
    contract: digestContract,
    adapter,
    origin,
    required: [],
    optional: [],
    gaps: [],
    settings: jsonDigest([id, version, capability, adapter]),
  };
}

/** Put one agent stage and one check with a tool under the root, in either order. */
function digestRoute(choice: object = {}, call: object = {}, checkFirst = false) {
  const worker = {
    ...agent,
    ...choice,
    parent: root.id,
  };

  const verifier = {
    ...toolCheck(call),
    parent: root.id,
  };

  const children = checkFirst ? [verifier, worker] : [worker, verifier];

  return plan([
    {
      ...root,
      units: 2,
    },
    ...children,
  ]);
}

/** Report another service identity for the same implementation. */
function movedTool(entry: Registration<Bound>): Registration<Bound> {
  /** Keep the name but change what the settings fingerprint covers. */
  function identity() {
    return [entry.adapter, "moved"];
  }

  return {
    ...entry,
    identity,
  };
}

/** Keep the name and service identity, but call the tool under another capability. */
function repurposedTool(entry: Registration<Bound>): Registration<Bound> {
  return {
    ...entry,
    implementation: {
      ...entry.implementation,
      capability: "content-digest-export",
    },
  };
}

/** Hold the first call past a short deadline, then let the implementation answer. */
function stallingFirst(entry: Registration<Bound>): Registration<Bound> {
  const { implementation } = entry;

  let stalled = false;

  /** Never answer the first call. */
  function holdFirstCall(...call: Parameters<Bound["execute"]>) {
    if (stalled) {
      return implementation.execute(...call);
    }

    stalled = true;

    return Effect.never;
  }

  return {
    ...entry,
    implementation: {
      ...implementation,
      timeoutMs: 50,
      execute: holdFirstCall,
    },
  };
}

/** Recorded calls, observations or stored values match in order. */
function expectRecorded(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Bind a check stage's tool at launch and call only that implementation. */
function toolBindings({ database, start, read, step, cancel, drain, until }: HarnessContext) {
  test.each([
    {
      pair: "OpenCode with builtin-digest from the host default",
      executor: "opencode",
      choice: {},
      executorOrigin: {
        _tag: "legacy",
      },
      tool: "builtin-digest",
      call: {},
      toolOrigin: hostToolOrigin,
      checkFirst: false,
    },
    {
      pair: "OpenCode with webcrypto-digest from the stage",
      executor: "opencode",
      choice: {},
      executorOrigin: {
        _tag: "legacy",
      },
      tool: "webcrypto-digest",
      call: {
        adapter: "webcrypto-digest",
      },
      toolOrigin: planOrigin,
      checkFirst: false,
    },
    {
      pair: "the controlled runtime with webcrypto-digest, checked first",
      executor: "controlled",
      choice: {
        adapter: "controlled",
      },
      executorOrigin: planOrigin,
      tool: "webcrypto-digest",
      call: {
        adapter: "webcrypto-digest",
      },
      toolOrigin: planOrigin,
      checkFirst: true,
    },
  ])(
    "call the bound tool beside its executor: $pair",
    /** The check observes the tool's output, and the other implementation is never reached. */
    async function callBoundTool(row) {
      await fixture(
        /** Launch with a host default, then finish on a host that names none. */
        async function finishWithTool(service) {
          const { options } = service;

          const controlled = controlledRuntime();

          const digest = digestPair();

          const entries = row.checkFirst ? [...digest.entries].reverse() : digest.entries;

          const observed: (string | null)[] = [];

          const executors = withExecutors(
            client(options),
            openCodeExecutor(options),
            controlled.executor(),
          );

          const base = recordingChecks(executors, observed);

          const input = digestRoute(row.choice, row.call, row.checkFirst);

          await start(input, toolHost(base, entries, "builtin-digest"));

          const host = toolHost(base, entries);

          const observing = await until(host, "observe");

          if (row.executor === "opencode") {
            await database().runPromise(completion(observing, options));
          }

          const done = await until(host, "succeeded");

          const settings =
            row.executor === "controlled" ? controlledSettings(options) : openCodeSettings(options);

          const bindings = [
            agentBinding(agent.id, row.executor, row.executorOrigin, settings),
            toolBinding(row.tool, row.toolOrigin),
          ];

          const definition = parseDefinition(await database().runPromise(storedDefinitions));

          expectRecorded(definition.bindings, row.checkFirst ? bindings.reverse() : bindings);

          expectRecorded(observed, [digestOutput]);

          expectRecorded(digest.calls, {
            "builtin-digest": [],
            "webcrypto-digest": [],
            [row.tool]: ["reply"],
          });

          expectHarnessAttempts(checkAttempts(done), [
            {
              _tag: "done",
              observation: digestOutput,
            },
          ]);
        },
        "complete",
      );
    },
    120000,
  );

  /** Select the attempts of the check stage. */
  function isCheckAttempt({ stageId }: Snapshot["progress"]["attempts"][number]) {
    return stageId === check.id;
  }

  /** Return only the attempts of the check stage, in their recorded order. */
  function checkAttempts({ progress }: Snapshot) {
    return progress.attempts.filter(isCheckAttempt);
  }

  test.each([
    {
      stage: "with a tool",
      input: toolCheck(),
      bindings: [toolBinding("builtin-digest", hostToolOrigin)],
      observation: digestOutput,
      calls: ["reply"],
    },
    {
      stage: "without a tool",
      input: check,
      bindings: [],
      observation: null,
      calls: [],
    },
  ])(
    "finish a check-only run $stage and no executor",
    /** A tool needs neither an executor nor a place. */
    async function finishCheckOnlyTool({ input, bindings, observation, calls }) {
      const digest = countedDigest(builtinDigest);

      const observed: (string | null)[] = [];

      const base = recordingChecks(client(), observed);

      const host = toolHost(base, [digest.registration], "builtin-digest");

      const done = await drain(await start(plan([input]), host), host);

      expectHarnessState(done, {
        status: "succeeded",
        spent: 1,
      });

      const definition = parseDefinition(await database().runPromise(storedDefinitions));

      expectRecorded(definition.bindings, bindings);

      expectRecorded(observed, [observation]);

      expectRecorded(digest.calls, calls);

      expectOperations(await database().runPromise(operations), []);
    },
  );

  test.each([
    {
      refused: "a host without operations",
      operated: false,
      call: {},
      contract: {},
      implementation: {},
    },
    {
      refused: "a tool that nothing names",
      operated: true,
      call: {},
      contract: {},
      implementation: {},
    },
    {
      refused: "an unknown adapter",
      operated: true,
      call: {
        adapter: "missing",
      },
      contract: {},
      implementation: {},
    },
    {
      refused: "another contract version",
      operated: true,
      call: {
        adapter: "builtin-digest",
      },
      contract: {
        version: "2",
      },
      implementation: {},
    },
    {
      refused: "an implementation that is not pure",
      operated: true,
      call: {
        adapter: "builtin-digest",
      },
      contract: {},
      implementation: {
        cache: "never" as const,
      },
    },
  ])(
    "refuse $refused before any harness record",
    /** A check that could never call its tool safely creates nothing. */
    async function refuseUnusableTool({ operated, call, contract, implementation }) {
      const digest = countedDigest(builtinDigest);

      const { registration } = digest;

      const offered = {
        ...registration,
        contract: {
          ...registration.contract,
          ...contract,
        },
        implementation: {
          ...registration.implementation,
          ...implementation,
        },
      };

      const host = operated ? toolHost(client(), [offered]) : client();

      await expectHarnessRejection(start(plan([toolCheck(call)]), host), {
        reason: "Invalid",
      });

      expectRecorded(await database().runPromise(storedDefinitions), []);

      expectRecorded(digest.calls, []);
    },
  );

  test.each([
    {
      failure: "authorization is refused",
      script: [],
      answers: [false],
      stall: false,
      reason: "Denied",
      reached: [],
    },
    {
      failure: "authorization is withdrawn during the call",
      script: [],
      answers: [true, false],
      stall: false,
      reason: "Denied",
      reached: ["reply"],
    },
    {
      failure: "the reply is lost",
      script: ["lost"],
      answers: [],
      stall: false,
      reason: "Uncertain",
      reached: ["lost"],
    },
    {
      failure: "the call outlives its deadline",
      script: [],
      answers: [],
      stall: true,
      reason: "Uncertain",
      reached: [],
    },
    {
      failure: "the implementation fails",
      script: ["failure"],
      answers: [],
      stall: false,
      reason: "Invalid",
      reached: ["failure"],
    },
  ] as const)(
    "keep the check attempt when $failure",
    /** A failed call records and evaluates nothing, and a later step may read again. */
    async function keepFailedCheck({ script, answers, stall, reason, reached }) {
      const digest = countedDigest(builtinDigest, [...script]);

      const offered = stall ? stallingFirst(digest.registration) : digest.registration;

      const observed: (string | null)[] = [];

      const base = recordingChecks(client(), observed);

      const host = toolHost(base, [offered], "builtin-digest", [...answers]);

      await start(plan([toolCheck()]), host);

      const pending = await until(host, "check");

      await expectHarnessRejection(step(pending.ticket, host), {
        reason,
      });

      expectUnchangedSnapshot(await read(host), pending);

      expectRecorded(digest.calls, reached);

      expectRecorded(observed, []);

      await until(host, "succeeded");

      expectRecorded(digest.calls, [...reached, "reply"]);
    },
  );

  /** Refuse each substitute host and leave the saved run as it was. */
  async function expectToolSubstitutesDenied(
    ticket: HarnessTicket,
    substitutes: readonly HarnessHost[],
  ) {
    const saved = await read();

    for (const substitute of substitutes) {
      await expectHarnessRejection(step(ticket, substitute), {
        reason: "Denied",
      });
    }

    expectUnchangedSnapshot(await read(), saved);
  }

  test(
    "deny every step while the bound tool is removed or changed",
    /** No other implementation substitutes, before or after the attempt is reserved. */
    async function denyWithdrawnTool() {
      const digest = countedDigest(builtinDigest);

      const other = countedDigest(webCryptoDigest);

      const host = toolHost(client(), [digest.registration], "builtin-digest");

      const substitutes = [
        client(),
        toolHost(client(), [other.registration], "webcrypto-digest"),
        toolHost(client(), [movedTool(digest.registration), other.registration]),
        toolHost(client(), [repurposedTool(digest.registration), other.registration]),
      ];

      const first = await start(plan([toolCheck()]), host);

      await expectToolSubstitutesDenied(first, substitutes);

      const pending = await until(host, "check");

      await expectToolSubstitutesDenied(pending.ticket, substitutes);

      expectRecorded([...digest.calls, ...other.calls], []);

      await until(host, "succeeded");

      expectRecorded(digest.calls, ["reply"]);
    },
  );

  test(
    "drain a cancelled run whose tool was removed",
    /** Stopping needs no tool, so the agent session is still observed to its end. */
    async function cancelWithoutTool() {
      await fixture(
        /** Cancel during observation and drain on a host without operations. */
        async function drainWithoutTool(service) {
          const controlled = controlledRuntime();

          const digest = countedDigest(builtinDigest);

          const reduced = controlledHost(service.options, controlled.executor());

          const host = toolHost(reduced, [digest.registration], "builtin-digest");

          await start(digestRoute(), host);

          const observing = await until(host, "observe");

          await cancel(observing.ticket, reduced);

          const done = await until(reduced, "cancelled");

          expectHarnessAttempts(done.progress.attempts, [
            {
              _tag: "done",
              stageId: agent.id,
              stopped: "cancelled",
            },
          ]);

          expectRecorded(digest.calls, []);

          expectEffects(
            await database().runPromise(countEffects(controlled, service)),
            controlledFinished,
          );
        },
      );
    },
    60000,
  );

  test.each([
    {
      ending: "admission is refused",
      condition: null,
      admitted: false,
      stop: "cancelled",
    },
    {
      ending: "the deadline passes",
      condition: "expiry",
      admitted: true,
      stop: "timeout",
    },
    {
      ending: "the execution ends",
      condition: "outer",
      admitted: true,
      stop: "cancelled",
    },
  ] as const)(
    "stop and drain a run whose later tool was removed when $ending",
    /** A missing later tool ends neither the watch on a submitted prompt nor the ability to stop. */
    async function stopWithoutLaterTool({ condition, admitted, stop }) {
      await fixture(
        /** Watch the prompt without the tool, end the run, then drain on the reduced host. */
        async function endAndDrain(service) {
          const controlled = controlledRuntime();

          const runtime = runningUntilCancelled(controlled.executor());

          const digest = countedDigest(builtinDigest);

          const reduced = controlledHost(service.options, runtime.registration);

          const host = toolHost(reduced, [digest.registration], "builtin-digest");

          await start(digestRoute(), host);

          const observing = await until(host, "observe");

          // The submitted prompt is still working, so the missing later tool must not hold it.
          expectHarnessTicket(await step(observing.ticket, reduced), observing.ticket);

          expectHarnessTicket(await step(observing.ticket, reduced), observing.ticket);

          expectServiceCount(runtime.interrupts(), 0);

          if (condition) {
            await database().runPromise(stopCondition(condition));
          }

          const refusing = {
            ...reduced,
            admit: refuseAdmission,
          };

          const ending = admitted ? reduced : refusing;

          const stopping = await step(observing.ticket, ending);

          expectHarnessState(await read(ending), {
            ticket: stopping,
            status: "stopping",
            progress: {
              stop,
            },
          });

          const done = await until(ending, stop);

          expectHarnessState(done, {
            spent: 1,
            output: null,
          });

          expectHarnessAttempts(done.progress.attempts, [
            {
              _tag: "done",
              stageId: agent.id,
              stopped: stop,
            },
          ]);

          expectServiceCount(runtime.interrupts(), 1);

          expectRecorded(digest.calls, []);

          expectEffects(
            await database().runPromise(countEffects(controlled, service)),
            controlledFinished,
          );
        },
      );
    },
    60000,
  );

  test(
    "record a finished prompt without the later tool, then hold the run",
    /** The agent's result is saved, but the check is reserved only where its tool exists. */
    async function holdAfterFinishedPrompt() {
      await fixture(
        /** Record the finished prompt without the tool, then finish the run with it. */
        async function recordThenHold(service) {
          const controlled = controlledRuntime();

          const digest = countedDigest(builtinDigest);

          const reduced = controlledHost(service.options, controlled.executor());

          const host = toolHost(reduced, [digest.registration], "builtin-digest");

          await start(digestRoute(), host);

          const observing = await until(host, "observe");

          const recorded = await step(observing.ticket, reduced);

          expectHarnessAttempts((await read()).progress.attempts, [
            {
              _tag: "done",
              stageId: agent.id,
            },
          ]);

          await expectToolSubstitutesDenied(recorded, [reduced]);

          expectRecorded(digest.calls, []);

          expectHarnessState(await read(), {
            spent: 1,
          });

          await until(host, "succeeded");

          expectRecorded(digest.calls, ["reply"]);

          expectEffects(
            await database().runPromise(countEffects(controlled, service)),
            controlledFinished,
          );
        },
      );
    },
    60000,
  );

  test(
    "finish a run whose earlier tool was removed during its last stage",
    /** No stage remains after the last result, so a finished check needs its tool no longer. */
    async function finishWithoutEarlierTool() {
      await fixture(
        /** Reach the last prompt with the tool, then finish the run on a host without it. */
        async function finishOnReducedHost(service) {
          const controlled = controlledRuntime();

          const digest = countedDigest(builtinDigest);

          const reduced = controlledHost(service.options, controlled.executor());

          const host = toolHost(reduced, [digest.registration], "builtin-digest");

          await start(sequencePlan([toolCheck(), agent]), host);

          const observing = await until(host, "observe");

          const recorded = await step(observing.ticket, reduced);

          expectHarnessTicket(await step(recorded, reduced), recorded);

          expectHarnessState(await read(reduced), {
            status: "succeeded",
            spent: 2,
            output: {
              producer: agent.id,
            },
          });

          expectRecorded(digest.calls, ["reply"]);

          expectEffects(
            await database().runPromise(countEffects(controlled, service)),
            controlledFinished,
          );
        },
      );
    },
    60000,
  );

  test(
    "pass the operation of the pending attempt to the tool of a check stage",
    /** A repeated call keeps its operation, and a second attempt gets another one. */
    async function handOverAttemptOperation() {
      const digest = operationDigest(1);

      const host = toolHost(retryingOnce(client()), [digest.registration], "recording-digest");

      const stage = {
        ...toolCheck(),
        units: 2,
        maxAttempts: 2,
      };

      await start(plan([stage]), host);

      const first = await until(host, "check");

      await expectHarnessRejection(step(first.ticket, host), {
        reason: "Invalid",
      });

      await step(first.ticket, host);

      const second = await until(host, "check");

      await until(host, "succeeded");

      expectRecorded(digest.operations.map(receivedOperation), [
        pendingOperation(first),
        pendingOperation(first),
        pendingOperation(second),
      ]);

      expectNewOperation(pendingOperation(second), pendingOperation(first));
    },
  );

  test.each(["unavailable", "failing"] as const)(
    "refuse a launch before any record when the tool is %s",
    /** A tool that cannot run now stores no run and is not called. */
    async function refuseUnavailableLaunch(answer) {
      const digest = countedDigest(builtinDigest);

      const probe = availability();

      const tools = toolHost(client(), [digest.registration], "builtin-digest");

      const host = availableHost(tools, probe.available);

      probe.answer(answer);

      await expectHarnessRejection(start(plan([toolCheck()]), host), {
        reason: "Invalid",
      });

      expectRecorded(await database().runPromise(storedDefinitions), []);

      expectRecorded(digest.calls, []);
    },
  );

  test(
    "ask at launch about the bindings of tools only, then start",
    /** The agent stage has a binding too, but the host is not asked about it. */
    async function askAboutToolBindings() {
      await fixture(
        /** Launch a route with an agent and a check, and keep what was asked. */
        async function launchWithAvailableTool(service) {
          const controlled = controlledRuntime();

          const digest = countedDigest(builtinDigest);

          const probe = availability();

          const reduced = controlledHost(service.options, controlled.executor());

          const tools = toolHost(reduced, [digest.registration], "builtin-digest");

          const host = availableHost(tools, probe.available);

          await start(digestRoute(), host);

          expectRecorded(probe.asked, [toolBinding("builtin-digest", hostToolOrigin)]);

          await until(host, "succeeded");

          expectRecorded(digest.calls, ["reply"]);
        },
      );
    },
    60000,
  );

  test.each(["open", "locate", "send"] as const)(
    "hold the step before %s while the later tool is unavailable",
    /** No session and no prompt is created until the tool is available again. */
    async function holdUntilAvailable(action) {
      await fixture(
        /** Reach the action, refuse it twice, then finish the run. */
        async function holdThenContinue(service) {
          const controlled = controlledRuntime();

          const digest = countedDigest(builtinDigest);

          const probe = availability();

          const reduced = controlledHost(service.options, controlled.executor());

          const tools = toolHost(reduced, [digest.registration], "builtin-digest");

          const host = availableHost(tools, probe.available);

          await start(digestRoute(), host);

          const pending = await until(host, action);

          const effects = await database().runPromise(countEffects(controlled, service));

          for (const answer of ["unavailable", "failing"] as const) {
            probe.answer(answer);

            await expectHarnessRejection(step(pending.ticket, host), {
              reason: "Denied",
            });

            expectUnchangedSnapshot(await read(host), pending);

            expectRecorded(await database().runPromise(countEffects(controlled, service)), effects);
          }

          probe.answer("available");

          await until(host, "succeeded");

          expectRecorded(digest.calls, ["reply"]);

          expectEffects(
            await database().runPromise(countEffects(controlled, service)),
            controlledFinished,
          );
        },
      );
    },
    60000,
  );

  test(
    "never ask about availability for a sent prompt, an interruption or a stopping run",
    /** Watching and stopping need no tool, so an unavailable one holds neither. */
    async function stopWithoutAsking() {
      await fixture(
        /** Watch a running prompt, cancel it and drain while the tool is unavailable. */
        async function watchAndCancel(service) {
          const controlled = controlledRuntime();

          const runtime = runningUntilCancelled(controlled.executor());

          const digest = countedDigest(builtinDigest);

          const probe = availability();

          const reduced = controlledHost(service.options, runtime.registration);

          const tools = toolHost(reduced, [digest.registration], "builtin-digest");

          const host = availableHost(tools, probe.available);

          await start(digestRoute(), host);

          const observing = await until(host, "observe");

          const askedBefore = probe.asked.length;

          probe.answer("unavailable");

          expectHarnessTicket(await step(observing.ticket, host), observing.ticket);

          await cancel(observing.ticket, host);

          await until(host, "cancelled");

          expectRecorded(probe.asked.length, askedBefore);

          expectServiceCount(runtime.interrupts(), 1);

          expectRecorded(digest.calls, []);
        },
      );
    },
    60000,
  );
}

/** Script what a host answers about its tools, and keep every binding it was asked about. */
function availability() {
  const asked: Binding[] = [];

  let current: Availability = "available";

  /** Set the answer to all later questions. */
  function answer(next: Availability) {
    current = next;
  }

  /** Answer at the moment of the question with the current script. */
  function available(binding: Binding) {
    return Effect.suspend(
      /** Keep the binding, then answer or fail. */
      function answerNow() {
        asked.push(binding);

        if (current === "failing") {
          return Effect.fail("probe failed");
        }

        return Effect.succeed(current === "available");
      },
    );
  }

  return {
    asked,
    answer,
    available,
  };
}

/** Name what a scripted host answers about a tool. */
type Availability =
  /** The tool can run. */
  | "available"
  /** The tool cannot run. */
  | "unavailable"
  /** The question itself fails. */
  | "failing";

/** Add the availability answer to the operations of a host. */
function availableHost(
  host: HarnessHost,
  available: ReturnType<typeof availability>["available"],
): HarnessHost {
  const { operations } = host;

  if (!operations) {
    throw new Error("Expected a host with operations");
  }

  return {
    ...host,
    operations: {
      ...operations,
      available,
    },
  };
}

/** Offer one external digest that keeps the operation of every call and fails the first ones. */
function operationDigest(failures: number) {
  const operations: (AttemptOperation | undefined)[] = [];

  let remaining = failures;

  /** Keep the operation, then fail while failures remain. */
  async function digestWithOperation(
    _value: unknown,
    _signal: AbortSignal,
    operation?: AttemptOperation,
  ) {
    operations.push(operation);

    if (remaining-- > 0) {
      throw new Error("The digest service is down");
    }

    return {
      sha256: "a".repeat(64),
    };
  }

  const implementation = external(
    {
      id: "content-digest",
      version: "1",
      description: "Compute the SHA-256 digest of text",
      capability: "content-digest",
      input: S.Struct({
        /** Supply the text to hash. */
        text: S.String,
      }),
      output: S.Struct({
        /** Receive the digest as hexadecimal text. */
        sha256: S.String,
      }),
      timeoutMs: 1000,
      cache: "pure",
    },
    digestWithOperation,
  );

  /** The service has no settings, so its name is its whole identity. */
  function identity() {
    return ["recording-digest"];
  }

  const registration: Registration<Bound> = {
    adapter: "recording-digest",
    contract: digestContract,
    support: {
      capabilities: ["content-digest"],
      unverified: [],
      preparation: "isolated",
    },
    identity,
    implementation,
  };

  return {
    registration,
    operations,
  };
}

/** Accept the observation returned by the corrected attempt. */
function correctedProof(reference: unknown) {
  return {
    status: "passed",
    reference,
  };
}

/** Ask the agent to supply the missing evidence on a fresh attempt. */
function requestProof() {
  return {
    status: "retry",
    reference: "missing-proof",
  };
}

/** Ask once for a corrected result, then pass it, so a stage makes two attempts. */
function retryingOnce(host: HarnessHost): HarnessHost {
  /** Request proof until the attempt carries that feedback. */
  function evaluate({ attempt, observation }: Evaluation) {
    return attempt.feedback === "missing-proof" ? correctedProof(observation) : requestProof();
  }

  return {
    ...host,
    evaluate,
  };
}

/** Name what identifies the last attempt of a saved run to a tool, without the host's place. */
function pendingOperation({ ticket, progress }: Snapshot) {
  const attempt = progress.attempts.at(-1);

  return {
    projectId: ticket.projectId,
    runId: ticket.runId,
    executionId: ticket.executionId,
    stageId: attempt?.stageId,
    operationId: attempt?.operationId,
    attemptId: `ATTEMPT-${attempt?.operationId}`,
    snapshot: ticket.digest,
  };
}

/** Keep the same fields of a received operation, or nothing when the tool got none. */
function receivedOperation(operation: AttemptOperation | undefined) {
  if (!operation) {
    return undefined;
  }

  const { projectId, runId, executionId, stageId, operationId, attemptId, snapshot } = operation;

  return {
    projectId,
    runId,
    executionId,
    stageId,
    operationId,
    attemptId,
    snapshot,
  };
}

/** A second attempt runs under its own operation. */
function expectNewOperation(
  observed: ReturnType<typeof pendingOperation>,
  previous: ReturnType<typeof pendingOperation>,
) {
  expect(observed.operationId).not.toBe(previous.operationId);
}

/** Reproduce the registration digest that predates adapter bindings. */
function legacyRegistration({ baseUrl, directory, workspace, model }: Options) {
  return jsonDigest(["fixture-v1", [baseUrl, directory, workspace, model.providerID, model.id]]);
}

/** Build the bytes that a host without bindings stored for this plan. */
function legacyDefinition(input: unknown, options: Options) {
  return JSON.stringify({
    plan: S.decodeUnknownSync(HarnessPlan, strictPlan)(input),
    registration: legacyRegistration(options),
  });
}

/** Insert a run exactly as a pre-upgrade launch left it and return its ticket. */
const seedLegacyRun = Effect.fn(function* (definition: string) {
  const sql = yield* SqlClient.SqlClient;

  const digest = sha256(definition);

  yield* sql`insert into tessera_harness values(
    ${key.projectId},${key.runId},${key.executionId},${definition},${digest},
    ${Date.UTC(2099, 0, 1)},1,'{"stop":null,"attempts":[]}'::jsonb)`;

  return S.decodeUnknownSync(HarnessTicket)({
    ...key,
    digest,
    cursor: 1,
  });
});

/** Remove the evidence that links the started operation to its session. */
const deleteOperation = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`delete from tessera_opencode`;
});

/** Leave a reservation that never attached a session. */
const forgetSession = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update tessera_opencode set session_id=null,submitted=false`;
});

/** Point the operation at a session that the cursor never saved. */
const replaceSession = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update tessera_opencode set session_id='ses_another'`;
});

/** Continue a run without bindings only when its original operation is identified. */
function legacyRecords({ database, start, read, step, drain, until }: HarnessContext) {
  test.each([
    {
      route: "an agent",
      stages: route,
    },
    {
      route: "a check-only",
      stages: [check],
    },
  ])(
    "return the original run for a repeated pre-upgrade start of $route plan",
    /** A start replayed after the upgrade must not turn stale or rewrite its run. */
    async function replayLegacyHarnessStart({ stages }) {
      await fixture(
        /** Seed a run without bindings, then submit the same plan through the host. */
        async function repeatLegacyStart(service) {
          const definition = legacyDefinition(plan(stages), service.options);

          const original = await database().runPromise(seedLegacyRun(definition));

          const repeated = await start(plan(stages), client(service.options));

          expectHarnessTicket(repeated, original);

          expectStoredValue(await database().runPromise(storedDefinitions), [
            {
              definition,
              digest: sha256(definition),
            },
          ]);

          expectOperations(await database().runPromise(operations), []);

          expectServiceCount(service.calls(), 0);
        },
      );
    },
    60000,
  );

  test.each(["locate", "observe"] as const)(
    "continue a run without bindings on its original OpenCode operation from %s",
    /** One matching row identifies the work, whatever adapter the host now prefers. */
    async function continueLegacyOperation(saved) {
      await fixture(
        /** Reach the saved phase on a legacy record, then finish beside a controlled default. */
        async function continueOnOpenCode(service) {
          const { options } = service;

          const controlled = controlledRuntime();

          const host = controlledHost(options, controlled.executor());

          await database().runPromise(seedLegacyRun(legacyDefinition(plan([agent]), options)));

          await reachLegacyPhase(host, saved);

          const assignment = await database().runPromise(operations);

          const observing = await until(host, "observe");

          await database().runPromise(completion(observing, options));

          const done = await drain(observing.ticket, host);

          expectHarnessState(done, {
            status: "succeeded",
            spent: 1,
          });

          expectOperationFields(await database().runPromise(operations), [
            {
              operation_id: assignment[0]?.operation_id,
              session_id: assignment[0]?.session_id,
            },
          ]);

          expectEffects(
            await database().runPromise(countEffects(controlled, service)),
            openCodeFinished,
          );

          expectServiceCount(service.prompts(), 1);
        },
        "complete",
      );
    },
    120000,
  );

  /** Start the legacy operation and stop at the requested saved phase. */
  async function reachLegacyPhase(host: HarnessHost, saved: "locate" | "observe") {
    if (saved === "observe") {
      await until(host, "observe");

      return;
    }

    const opening = await until(host, "open");

    // One step records the lookup and creates the session, without attaching it.
    await step(opening.ticket, host);
  }

  test.each([
    {
      saved: "locate",
      evidence: "has no operation row",
      damage: deleteOperation,
    },
    {
      saved: "locate",
      evidence: "has no session",
      damage: forgetSession,
    },
    {
      saved: "observe",
      evidence: "has no operation row",
      damage: deleteOperation,
    },
    {
      saved: "observe",
      evidence: "has no session",
      damage: forgetSession,
    },
    {
      saved: "observe",
      evidence: "names another session",
      damage: replaceSession,
    },
  ] as const)(
    "block a run without bindings at $saved when the store $evidence",
    /** Missing or contradictory evidence never justifies new external work. */
    async function blockUnidentifiedOperation({ saved, damage }) {
      await fixture(
        /** Damage the legacy operation, then require a refusal without effects. */
        async function refuseDamagedEvidence(service) {
          const { options } = service;

          const host = client(options);

          await database().runPromise(seedLegacyRun(legacyDefinition(plan([agent]), options)));

          await reachLegacyPhase(host, saved);

          if (saved === "observe") {
            await service.waitForRequest();
          }

          await database().runPromise(damage);

          const rows = await database().runPromise(operations);

          const before = await read(host);

          const calls = service.calls();

          const prompts = service.prompts();

          await expectHarnessRejection(step(before.ticket, host), {
            reason: "Uncertain",
          });

          expectUnchangedSnapshot(await read(host), before);

          expectOperations(await database().runPromise(operations), rows);

          expectServiceCount(service.calls(), calls);

          expectServiceCount(service.prompts(), prompts);
        },
      );
    },
    60000,
  );
}

/** Name the model of the stand-in, which only the identity of the executor reads. */
const claudeModel = "stand-in-model";

/** Describe the Claude executor of one installation, with the tools a case needs. */
function claudeOptions(
  installation: ReturnType<typeof claudeInstallation>,
  model: string = claudeModel,
): ClaudeOptions {
  return {
    executable: installation.executable,
    model,
    tools: ["Read", "Write"],
    stateDirectory: installation.stateDirectory,

    /** Allow every action in the fixture. */
    allow: () => true,
  };
}

/** Trust OpenCode and the Claude adapter side by side, both at the place of the service. */
function pairedHost(service: Options, claude: ClaudeOptions): HarnessHost {
  return withExecutors(client(service), openCodeExecutor(service), claudeExecutor(claude));
}

/** Fingerprint the Claude settings and the assigned place that a binding covers. */
function claudeSettings(
  installation: ReturnType<typeof claudeInstallation>,
  { directory, workspace }: Options,
) {
  const identity = [
    "claude",
    installation.executable,
    claudeModel,
    "Read",
    "Write",
    installation.stateDirectory,
  ];

  const place = [directory, workspace];

  return jsonDigest([identity, place]);
}

/** Read every session of the Claude store. */
const claudeRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql<{
    /** Identify the operation that the session serves. */
    operation_id: string;

    /** Identify the session. */
    session_id: string | null;

    /** Say whether the prompt was claimed. */
    submitted: boolean;
  }>`select operation_id,session_id,submitted from tessera_claude`;
});

/** Receive what a case with both executors works with. */
type Paired = {
  /** The isolated OpenCode service. */
  readonly service: Parameters<Parameters<typeof fixture>[0]>[0];

  /** The stand-in for Claude Code. */
  readonly installation: ReturnType<typeof claudeInstallation>;

  /** The host that trusts both executors. */
  readonly host: HarnessHost;
};

/** Read the session that the pending observation waits for, or an empty string. */
function observedSession({ progress }: HarnessRun): string {
  const work = progress.attempts.at(-1);

  return work?._tag === "observe" ? work.session : "";
}

/** Choose the adapter of one stage of a two-stage run. */
type StageAdapter =
  /** The stage runs on OpenCode. */
  | "opencode"
  /** The stage runs on Claude Code. */
  | "claude";

const artifact = "artifact-content-canary";

const artifactPath = "artifact.txt";

const subjectPath = "subject.txt";

const acceptedSubject = "accepted subject";

const checkedStageId = "STAGE-checked";

const producerInstructions = "producer-instructions-canary";

/** Describe the shared contract of the file reader. */
const fileTextContract = {
  id: "file-text",
  version: "1",
  description: "Read one file of the leased directory",
  capability: "file-text",
  input: S.Struct({
    /** Name the file inside the leased directory. */
    path: S.String,
  }),
  output: S.Struct({
    /** Receive the whole content of the file. */
    text: S.String,
  }),
  timeoutMs: 1000,
  cache: "pure" as const,
};

/** Register a pure tool that reads one file of the given directory. */
function fileTextTool(directory: string): Registration<Bound> {
  /** Read the named file when the check runs. */
  function readText({ path }: typeof fileTextContract.input.Type) {
    /** Return the content in the shape of the output contract. */
    function content() {
      return {
        text: readFileSync(join(directory, path), "utf8"),
      };
    }

    return Effect.sync(content);
  }

  /** The adapter has no settings, so its name is its whole identity. */
  function identity() {
    return [fileTextContract.id];
  }

  return {
    adapter: fileTextContract.id,
    contract: {
      id: fileTextContract.id,
      version: fileTextContract.version,
    },
    support: {
      capabilities: [fileTextContract.capability],
      unverified: [],
      preparation: "isolated",
    },
    identity,
    implementation: builtin(fileTextContract, readText),
  };
}

/** Plan the check that reads one file through the pure tool. */
function fileCheck(path: string) {
  return {
    ...check,
    id: checkedStageId,
    tool: {
      contract: {
        id: fileTextContract.id,
        version: fileTextContract.version,
      },
      input: JSON.stringify({
        path,
      }),
    },
  };
}

/** Plan the agent stage that works before the check. */
function producerStage(adapter: StageAdapter) {
  return {
    ...agent,
    id: "STAGE-producer",
    adapter,
    instructions: producerInstructions,
  };
}

/** Plan the agent stage that takes its input from the check. */
function consumerStage(adapter: StageAdapter) {
  return {
    ...agent,
    id: "STAGE-consumer",
    adapter,
    input: checkedStageId,
  };
}

/** Plan one agent stage of an arrangement in front of the gate. */
function agentStage(adapter: StageAdapter) {
  return {
    ...agent,
    id: `STAGE-${adapter}`,
    adapter,
  };
}

/** Pass every check, handing on what it observed or else the fixed artifact. */
function passingArtifact(host: HarnessHost): HarnessHost {
  /** Leave agent stages to the fixture evaluator. */
  function evaluate(input: Evaluation) {
    if (input.stage._tag !== "check") {
      return host.evaluate(input);
    }

    return {
      status: "passed",
      reference: input.observation ?? artifact,
    };
  }

  return {
    ...host,
    evaluate,
  };
}

/** Judge a check by its observation alone and record everything the judgement reads. */
function judgingSubject(host: HarnessHost, evaluations: unknown[]): HarnessHost {
  const accepted = JSON.stringify({
    text: acceptedSubject,
  });

  /** Leave agent stages to the fixture evaluator. */
  function evaluate(input: Evaluation) {
    const { stage, objective, observation } = input;

    if (stage._tag !== "check") {
      return host.evaluate(input);
    }

    evaluations.push({
      stage,
      objective,
      observation,
    });

    return {
      status: observation === accepted ? "passed" : "failed",
      reference: "gate",
    };
  }

  return {
    ...host,
    evaluate,
  };
}

/** Name the agent stages that can work in front of the gate. */
const gateArrangements: readonly {
  /** Describe what precedes the check. */
  readonly arrangement: string;

  /** List the adapters of the preceding stages in order. */
  readonly agents: readonly StageAdapter[];
}[] = [
  {
    arrangement: "alone",
    agents: [],
  },
  {
    arrangement: "behind OpenCode",
    agents: ["opencode"],
  },
  {
    arrangement: "behind Claude",
    agents: ["claude"],
  },
  {
    arrangement: "behind both",
    agents: ["opencode", "claude"],
  },
];

/** Judge both subjects in one arrangement. */
function subjectRows(arranged: (typeof gateArrangements)[number]) {
  return [
    {
      ...arranged,
      subject: "passing",
      text: acceptedSubject,
      status: "succeeded",
    },
    {
      ...arranged,
      subject: "failing",
      text: "rejected subject",
      status: "failed",
    },
  ];
}

const gateRows = gateArrangements.flatMap(subjectRows);

/** Name the native feature that only the OpenCode adapter declares. */
const usageCapability = "opencode/usage-report";

/** Plan one agent stage on the named adapter with these needs. */
function neededOn(adapter: string, required: readonly string[], optional: readonly string[]) {
  return plan([
    {
      ...agent,
      adapter,
      grants: preparingGrants,
      needs: {
        required,
        optional,
      },
    },
  ]);
}

/** Grant the native names that a case can change while it runs. */
function granting(host: HarnessHost, native: ReadonlySet<string>): HarnessHost {
  /** Read the native names current policy grants. */
  function currentNativeGrants() {
    return [...native];
  }

  return {
    ...host,
    nativeGrants: currentNativeGrants,
  };
}

/** Offer an executor that declares one more capability. */
function declaring(entry: Registration<Executor>, name: string): Registration<Executor> {
  return {
    ...entry,
    support: {
      ...entry.support,
      capabilities: [...entry.support.capabilities, name],
    },
  };
}

/** Run OpenCode and the Claude adapter side by side under one harness. */
function realExecutors(context: HarnessContext) {
  const { database, start, read, step, until } = context;

  /** Give a case both executors, and remove the installation whatever happens. */
  async function withBoth(
    scenario: (paired: Paired) => Promise<void>,
    behavior: Parameters<typeof claudeInstallation>[0] = {},
    reply: Parameters<typeof fixture>[1] = "complete",
  ) {
    const installation = claudeInstallation(behavior);

    try {
      await database().runPromise(claudeStore.migrate);

      await fixture(
        /** Trust both executors at the place of this service. */
        async function runPaired(service) {
          const host = pairedHost(service.options, claudeOptions(installation));

          await scenario({
            service,
            installation,
            host,
          });
        },
        reply,
      );
    } finally {
      installation.dispose();
    }
  }

  /** Bring one agent stage to its end. OpenCode needs its outcome awaited outside the harness. */
  async function finishStage(host: HarnessHost, adapter: StageAdapter, options: Options) {
    const observing = await until(host, "observe");

    if (adapter === "opencode") {
      await database().runPromise(completion(observing, options));
    }

    return observing;
  }

  test.each([
    {
      order: "OpenCode before Claude",
      first: "opencode",
      second: "claude",
    },
    {
      order: "Claude before OpenCode",
      first: "claude",
      second: "opencode",
    },
  ] as const)(
    "bind, admit and record each stage on its own executor: $order",
    /** Each adapter gets one operation in its own store and one start. */
    async function runBothAdapters({ first, second }) {
      await withBoth(
        /** Record what admission receives, then finish both stages. */
        async function finishBoth({ service, installation, host }) {
          const { options } = service;

          const admitted: unknown[] = [];

          /** Keep the choices that admission received before the first effect. */
          function recordChoices(_: unknown, choices: readonly unknown[]) {
            admitted.push({
              choices,
              starts: installation.starts().length,
              calls: service.calls(),
            });

            return true;
          }

          const watched: HarnessHost = {
            ...host,
            admit: recordChoices,
          };

          const input = pairedPlan(
            {
              adapter: first,
            },
            {
              adapter: second,
            },
          );

          await start(input, watched);

          const launched = admitted[0];

          const sessions = {
            opencode: "",
            claude: "",
          };

          sessions[first] = observedSession(await finishStage(watched, first, options));

          await until(watched, "open");

          sessions[second] = observedSession(await finishStage(watched, second, options));

          const done = await until(watched, "succeeded");

          const settings = {
            opencode: openCodeSettings(options),
            claude: claudeSettings(installation, options),
          };

          const origin = {
            _tag: "stage",
            from: ["plan"],
          };

          const definition = parseDefinition(await database().runPromise(storedDefinitions));

          expectRecorded(definition.bindings, [
            agentBinding("STAGE-first", first, origin, settings[first]),
            agentBinding("STAGE-second", second, origin, settings[second]),
          ]);

          expectRecorded(launched, {
            choices: [
              {
                stage: "STAGE-first",
                adapter: first,
              },
              {
                stage: "STAGE-second",
                adapter: second,
              },
            ],
            starts: 0,
            calls: 0,
          });

          expectHarnessState(done, {
            status: "succeeded",
            spent: 2,
          });

          expectOperationFields(await database().runPromise(operations), [
            {
              session_id: sessions.opencode,
              submitted: true,
            },
          ]);

          expectOperationFields(await database().runPromise(claudeRows), [
            {
              session_id: sessions.claude,
              submitted: true,
            },
          ]);

          expectRecorded(installation.starts().length, 1);

          expectServiceCount(service.calls(), 1);

          expectServiceCount(service.prompts(), 1);
        },
      );
    },
    120000,
  );

  test(
    "hand a file written by Claude to an OpenCode stage through a check",
    /** Only the artifact crosses, never the conversation. */
    async function handArtifactToOpenCode() {
      const bodies: string[] = [];

      /** Keep every model request and answer with text. */
      function recordBody(body: string): undefined {
        bodies.push(body);
      }

      await withBoth(
        /** Write with Claude, read with the tool, then continue on OpenCode. */
        async function finishThroughArtifact({ service, host }) {
          const { options } = service;

          const checked = toolHost(
            passingArtifact(host),
            [fileTextTool(options.directory)],
            "file-text",
          );

          const input = sequencePlan([
            producerStage("claude"),
            fileCheck(artifactPath),
            consumerStage("opencode"),
          ]);

          await start(input, checked);

          await finishStage(checked, "claude", options);

          await until(checked, "open");

          await finishStage(checked, "opencode", options);

          expectHarnessState(await until(checked, "succeeded"), {
            status: "succeeded",
            spent: 3,
          });

          expect(bodies).toHaveLength(1);

          expect(bodies[0]).toContain(artifact);

          expect(bodies[0]).not.toContain(producerInstructions);

          expect(bodies[0]).not.toContain("answer canary");
        },
        {
          writes: {
            path: artifactPath,
            text: artifact,
          },
        },
        {
          setup: configureModel,
          respond: recordBody,
        },
      );
    },
    120000,
  );

  test(
    "hand fixed content from a check to a Claude stage behind OpenCode",
    /** Claude receives the checked content and nothing of the first session. */
    async function handContentToClaude() {
      await withBoth(
        /** Finish on OpenCode, pass the check, then continue on Claude. */
        async function finishThroughContent({ service, installation, host }) {
          const { options } = service;

          const checked = passingArtifact(host);

          const contentCheck = {
            ...check,
            id: checkedStageId,
          };

          const input = sequencePlan([
            producerStage("opencode"),
            contentCheck,
            consumerStage("claude"),
          ]);

          await start(input, checked);

          await finishStage(checked, "opencode", options);

          await until(checked, "open");

          await finishStage(checked, "claude", options);

          expectHarnessState(await until(checked, "succeeded"), {
            status: "succeeded",
            spent: 3,
          });

          const starts = installation.starts();

          expect(starts).toHaveLength(1);

          expect(starts[0]?.prompt).toContain(artifact);

          expect(starts[0]?.prompt).not.toContain(producerInstructions);

          // The model of the fixture answers every turn with this word.
          expect(starts[0]?.prompt).not.toContain("Done");
        },
      );
    },
    120000,
  );

  /** A refused launch leaves no record and no effect on either side. */
  async function expectNothingCreated({ service, installation }: Paired) {
    expectStoredValue(await database().runPromise(storedDefinitions), []);

    expectOperations(await database().runPromise(operations), []);

    expectOperations(await database().runPromise(claudeRows), []);

    expectRecorded(installation.starts(), []);

    expectServiceCount(service.calls(), 0);
  }

  test.each([
    {
      adapter: "opencode",
      name: "confirmedCancellation",
    },
    {
      adapter: "claude",
      name: "confirmedCancellation",
    },
    {
      adapter: "claude",
      name: usageCapability,
    },
  ] as const)(
    "refuse $adapter at launch when it cannot supply the required $name",
    /** Only an adapter that declares the name is admitted. */
    async function refuseUndeclaredNeed({ adapter, name }) {
      await withBoth(
        /** Offer the launch to the adapter, then to a twin that declares the name. */
        async function refuseThenAdmit(paired) {
          const { service, installation, host } = paired;

          const { options } = service;

          await expectHarnessRejection(start(neededOn(adapter, [name], []), host), {
            reason: "Invalid",
            stage: agent.id,
          });

          await expectNothingCreated(paired);

          const twin = withExecutors(
            host,
            openCodeExecutor(options),
            claudeExecutor(claudeOptions(installation)),
            declaring(controlledRuntime().executor(), name),
          );

          await start(neededOn("controlled", [name], []), twin);

          const definition = parseDefinition(await database().runPromise(storedDefinitions));

          expectRecorded(definition.bindings, [
            {
              ...agentBinding(agent.id, "controlled", planOrigin, controlledSettings(options)),
              required: [...agentGrants, name],
            },
          ]);
        },
      );
    },
    120000,
  );

  test.each([
    {
      adapter: "opencode",
      gaps: [],
    },
    {
      adapter: "claude",
      gaps: [usageCapability],
    },
  ] as const)(
    "finish a stage with an optional OpenCode usage report on $adapter",
    /** The adapter without the report records a gap and still does the work. */
    async function recordOptionalGap({ adapter, gaps }) {
      await withBoth(
        /** Grant the name, finish the stage and compare the recorded gap. */
        async function finishWithOptional({ service, installation, host }) {
          const { options } = service;

          const granted = granting(host, new Set([usageCapability]));

          await start(neededOn(adapter, [], [usageCapability]), granted);

          await finishStage(granted, adapter, options);

          expectHarnessState(await until(granted, "succeeded"), {
            status: "succeeded",
            spent: 1,
          });

          const settings = {
            opencode: openCodeSettings(options),
            claude: claudeSettings(installation, options),
          };

          const definition = parseDefinition(await database().runPromise(storedDefinitions));

          expectRecorded(definition.bindings, [
            {
              ...agentBinding(agent.id, adapter, planOrigin, settings[adapter]),
              optional: [usageCapability],
              gaps,
            },
          ]);
        },
      );
    },
    120000,
  );

  test(
    "finish an OpenCode stage that requires the usage report it is granted",
    /** Declared support and a native grant together admit the requirement. */
    async function finishRequiredReport() {
      await withBoth(
        /** Run the stage to its end. */
        async function finishRequired({ service, installation, host }) {
          const granted = granting(host, new Set([usageCapability]));

          await start(neededOn("opencode", [usageCapability], []), granted);

          await finishStage(granted, "opencode", service.options);

          expectHarnessState(await until(granted, "succeeded"), {
            status: "succeeded",
            spent: 1,
          });

          expectServiceCount(service.calls(), 1);

          expectRecorded(installation.starts(), []);
        },
      );
    },
    120000,
  );

  test(
    "open nothing on OpenCode without the grant of a required usage report",
    /** Support alone does not permit a native name. */
    async function withholdRequiredReport() {
      await withBoth(
        /** Launch, then refuse the first step that would open a session. */
        async function refuseWithoutGrant({ service, host }) {
          await start(neededOn("opencode", [usageCapability], []), host);

          const open = await until(host, "open");

          await expectHarnessRejection(step(open.ticket, host), {
            reason: "Denied",
          });

          expectOperations(await database().runPromise(operations), []);

          expectServiceCount(service.calls(), 0);
        },
      );
    },
    120000,
  );

  test(
    "refuse an unknown adapter beside a usable default",
    /** A wrong name never falls back to another executor. */
    async function refuseUnknownAdapter() {
      await withBoth(
        /** Misspell the adapter, then name it correctly. */
        async function refuseThenRun(paired) {
          const { service, installation, host } = paired;

          const defaulted = {
            ...host,
            fallback: openCodeDefault,
          };

          await expectHarnessRejection(start(neededOn("claude-code", [], []), defaulted), {
            reason: "Invalid",
            stage: agent.id,
          });

          await expectNothingCreated(paired);

          await start(neededOn("claude", [], []), defaulted);

          expectHarnessState(await until(defaulted, "succeeded"), {
            status: "succeeded",
            spent: 1,
          });

          expectRecorded(installation.starts().length, 1);

          expectOperations(await database().runPromise(operations), []);

          expectServiceCount(service.calls(), 0);
        },
      );
    },
    120000,
  );

  test(
    "name the refused stage of a plan with two executors",
    /** Only the stage whose executor lacks a need is named. */
    async function nameRefusedStage() {
      await withBoth(
        /** Require too much of the second stage, then drop the need. */
        async function refuseThenStart(paired) {
          const { host } = paired;

          const first = agentStage("opencode");

          const second = agentStage("claude");

          const demanding = {
            ...second,
            needs: {
              required: ["confirmedCancellation"],
              optional: [],
            },
          };

          await expectHarnessRejection(start(sequencePlan([first, demanding]), host), {
            reason: "Invalid",
            stage: second.id,
          });

          await expectNothingCreated(paired);

          expect(await start(sequencePlan([first, second]), host)).toMatchObject(key);
        },
      );
    },
    120000,
  );

  test(
    "send nothing once the grant of an OpenCode feature is withdrawn",
    /** The session waits for the grant and takes one prompt after it returns. */
    async function holdWithoutNativeGrant() {
      await withBoth(
        /** Withdraw the name at the send step, then grant it again. */
        async function withdrawAndRestore({ service, installation, host }) {
          const native = new Set<string>([usageCapability]);

          const granted = granting(host, native);

          await start(neededOn("opencode", [usageCapability], []), granted);

          const send = await until(granted, "send");

          native.delete(usageCapability);

          await expectHarnessRejection(step(send.ticket, granted), {
            reason: "Denied",
          });

          // The status already names the stage that waits, so the refusal of a step needs no field.
          expectHarnessState(await read(granted), {
            pending: {
              _tag: "send",
              stageId: agent.id,
            },
          });

          const opened = await database().runPromise(operations);

          expectOperationFields(opened, [
            {
              session_id: expect.any(String),
              submitted: false,
            },
          ]);

          expectServiceCount(service.calls(), 0);

          native.add(usageCapability);

          await finishStage(granted, "opencode", service.options);

          await until(granted, "succeeded");

          expectOperations(await database().runPromise(operations), [
            {
              ...opened[0],
              submitted: true,
            },
          ]);

          expectServiceCount(service.calls(), 1);

          expectRecorded(installation.starts(), []);
        },
      );
    },
    120000,
  );

  /** Wait until the stand-in has noted its one start, which happens in its own process. */
  async function expectOneStart(installation: ReturnType<typeof claudeInstallation>) {
    /** Count the starts seen so far. */
    function countStarts() {
      return installation.starts().length;
    }

    await expect
      .poll(countStarts, {
        timeout: 30000,
      })
      .toBe(1);
  }

  test.each([
    {
      substitute: "without a Claude executor",
      model: null,
    },
    {
      substitute: "whose Claude executor names another model",
      model: "another-model",
    },
  ])(
    "keep a held Claude session from a host $substitute",
    /** Only the original executor continues the session, and never with a second start. */
    async function denySubstituteHost({ model }) {
      await withBoth(
        /** Hold the session, offer it to the substitute, then finish on the original host. */
        async function refuseThenFinish({ service, installation, host }) {
          const { options } = service;

          await start(neededOn("claude", [], []), host);

          const observing = await until(host, "observe");

          await expectOneStart(installation);

          const rows = await database().runPromise(claudeRows);

          const starts = installation.starts();

          const others = model === null ? [] : [claudeExecutor(claudeOptions(installation, model))];

          const substitute = withExecutors(host, openCodeExecutor(options), ...others);

          await expectHarnessRejection(step(observing.ticket, substitute), {
            reason: "Denied",
          });

          expectOperations(await database().runPromise(claudeRows), rows);

          expectRecorded(installation.starts(), starts);

          expectRecorded(observedSession(await read(host)), observedSession(observing));

          installation.release();

          expectHarnessState(await until(host, "succeeded"), {
            status: "succeeded",
            spent: 1,
          });

          expectOperations(await database().runPromise(claudeRows), rows);

          expectRecorded(installation.starts(), starts);
        },
        {
          holds: true,
        },
      );
    },
    120000,
  );

  test.each(gateRows)(
    "judge a $subject subject the same way $arrangement",
    /** Who worked before the check changes neither its input nor its verdict. */
    async function judgeAlike({ agents, text, status }) {
      await withBoth(
        /** Finish the agent stages, then record what the check is evaluated with. */
        async function evaluateBehind({ service, host }) {
          const { options } = service;

          writeFileSync(join(options.directory, subjectPath), text);

          const evaluations: unknown[] = [];

          const gate = toolHost(
            judgingSubject(host, evaluations),
            [fileTextTool(options.directory)],
            "file-text",
          );

          const stages = agents.map(agentStage);

          await start(sequencePlan([...stages, fileCheck(subjectPath)]), gate);

          for (const [index, adapter] of agents.entries()) {
            if (index > 0) {
              await until(gate, "open");
            }

            await finishStage(gate, adapter, options);
          }

          expectHarnessState(await until(gate, status), {
            status,
            spent: agents.length + 1,
          });

          expectRecorded(evaluations, [
            {
              stage: {
                ...fileCheck(subjectPath),
                parent: root.id,
              },
              objective,
              observation: JSON.stringify({
                text,
              }),
            },
          ]);
        },
      );
    },
    120000,
  );

  /** Receive what a case with the installed Claude Code works with. */
  type Live = {
    /** The isolated OpenCode service. */
    readonly service: Paired["service"];

    /** The installed Claude Code and the controls of its sessions. */
    readonly installation: ReturnType<typeof liveInstallation>;

    /** The settings of the Claude executor. */
    readonly claude: ClaudeOptions;

    /** Every request that reached the local model of OpenCode. */
    readonly bodies: readonly string[];
  };

  /** Give a case OpenCode and the installed Claude Code, and remove its sessions afterwards. */
  async function withLive(scenario: (live: Live) => Promise<void>) {
    if (liveProgram === undefined) {
      throw Error("The case needs the installed Claude Code");
    }

    const installation = liveInstallation(liveProgram);

    const bodies: string[] = [];

    /** Keep every model request and answer with text. */
    function recordBody(body: string): undefined {
      bodies.push(body);
    }

    try {
      await database().runPromise(claudeStore.migrate);

      await fixture(
        /** Run the case at the place of this service. */
        async function runLive(service) {
          await scenario({
            service,
            installation,
            claude: installation.options(["Read", "Write"]),
            bodies,
          });
        },
        {
          setup: configureModel,
          respond: recordBody,
        },
      );
    } finally {
      installation.dispose();
    }
  }

  /** Read the process of every session of the Claude store. */
  const claudeProcesses = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql<{
      /** Identify the process of the session. */
      pid: number;

      /** Identify the session. */
      session_id: string;
    }>`select pid,session_id from tessera_claude`;
  });

  /** Follow the dispatched live session until the harness records its end. */
  async function finishLiveStage(host: HarnessHost, installation: Live["installation"]) {
    await until(host, "observe");

    for (const { pid, session_id } of await database().runPromise(claudeProcesses)) {
      installation.track({
        pid,
        session: session_id,
      });
    }

    /** Observe the session once, unless its end is already recorded. */
    async function observeSession() {
      const current = await read(host);

      if (current.pending?._tag !== "observe") {
        return "ended";
      }

      await step(current.ticket, host);

      return "working";
    }

    await expect
      .poll(observeSession, {
        timeout: 90000,
        interval: 500,
      })
      .toBe("ended");
  }

  /** Run the gate with nothing before it, in an execution of its own, and read its end. */
  async function judgeAlone(gate: HarnessHost, status: string) {
    await database().runPromise(startSecondExecution);

    await start(
      {
        ...sequencePlan([fileCheck(subjectPath)]),
        ...secondKey,
      },
      gate,
    );

    /** Advance the second run once unless it has ended. */
    async function advanceAlone() {
      const current = await database().runPromise(readHarness(gate, secondKey));

      if (current.status !== status) {
        await step(current.ticket, gate);
      }

      return current.status;
    }

    await expect
      .poll(advanceAlone, {
        timeout: 30000,
      })
      .toBe(status);

    return database().runPromise(readHarness(gate, secondKey));
  }

  /** Pass the artifact check only for the expected word, and hand on what the file holds. */
  function judgingArtifact(host: HarnessHost, stageId: string, word: string): HarnessHost {
    /** Leave every other stage to the given host. */
    function evaluate(input: Evaluation) {
      if (input.stage.id !== stageId) {
        return host.evaluate(input);
      }

      const { text } = S.decodeUnknownSync(fileTextContract.output)(
        JSON.parse(input.observation ?? "{}"),
      );

      const content = text.trim();

      return content === word
        ? {
            status: "passed",
            reference: content,
          }
        : {
            status: "failed",
            reference: "rejected artifact",
          };
    }

    return {
      ...host,
      evaluate,
    };
  }

  /** Name one choice that admission receives. */
  type LiveChoice = Parameters<HarnessHost["admit"]>[1][number];

  /** Keep the stage and adapter of one choice or saved binding. */
  function choiceOf({ stage, adapter }: LiveChoice) {
    return {
      stage,
      adapter,
    };
  }

  /** Read the verdict of the last attempt, which only a finished attempt has. */
  function lastVerdict({ progress }: Awaited<ReturnType<typeof read>>) {
    const last = progress.attempts.at(-1);

    return last?._tag === "done" ? last.verdict : undefined;
  }

  /** Report whether a file of the state directory holds the events of a session. */
  function isEventFile(name: string) {
    return name.endsWith(".out");
  }

  test.runIf(liveProgram !== undefined).each([
    {
      ending: "pass",
      text: acceptedSubject,
      status: "succeeded",
      verdict: "passed",
    },
    {
      ending: "fail",
      text: "rejected subject",
      status: "failed",
      verdict: "failed",
    },
  ])(
    "$ending one gate behind OpenCode and the installed Claude Code",
    /** A real second runtime hands on its artifact and leaves the verdict of the gate as it was. */
    async function judgeBehindLive({ text, status, verdict }) {
      await withLive(
        /** Judge the subject alone, then behind a stage on each executor. */
        async function compareGate({ service, installation, claude, bodies }) {
          const { options } = service;

          const word = `word-${crypto.randomUUID().slice(0, 8)}`;

          const answer = `done-${crypto.randomUUID().slice(0, 8)}`;

          const artifactStageId = "STAGE-artifact";

          writeFileSync(join(options.directory, subjectPath), text);

          const evaluations: unknown[] = [];

          const gate = toolHost(
            judgingSubject(pairedHost(options, claude), evaluations),
            [fileTextTool(options.directory)],
            "file-text",
          );

          const admitted: unknown[] = [];

          /** Keep the choices that admission received and the effects made by then. */
          function recordChoices(_: unknown, choices: readonly LiveChoice[]) {
            admitted.push({
              choices: choices.map(choiceOf),
              sessionFiles: readdirSync(claude.stateDirectory).length,
              calls: service.calls(),
            });

            return true;
          }

          const mixed: HarnessHost = {
            ...judgingArtifact(gate, artifactStageId, word),
            admit: recordChoices,
          };

          const producer = {
            ...producerStage("claude"),
            instructions: `Write the file ${artifactPath} with exactly the word ${word} and no other text, then answer ${answer}. ${producerInstructions}`,
          };

          const artifactCheck = {
            ...fileCheck(artifactPath),
            id: artifactStageId,
          };

          const consumer = {
            ...consumerStage("opencode"),
            input: artifactStageId,
          };

          const choices = [
            {
              stage: producer.id,
              adapter: "claude",
            },
            {
              stage: artifactStageId,
              adapter: "file-text",
            },
            {
              stage: consumer.id,
              adapter: "opencode",
            },
            {
              stage: checkedStageId,
              adapter: "file-text",
            },
          ];

          const alone = await judgeAlone(gate, status);

          await start(
            sequencePlan([producer, artifactCheck, consumer, fileCheck(subjectPath)]),
            mixed,
          );

          const launched = admitted[0];

          await finishLiveStage(mixed, installation);

          await until(mixed, "open");

          await finishStage(mixed, "opencode", options);

          const behind = await until(mixed, status);

          const judged = {
            status: verdict,
            reference: "gate",
          };

          expectRecorded([lastVerdict(alone), lastVerdict(behind)], [judged, judged]);

          const evaluation = {
            stage: {
              ...fileCheck(subjectPath),
              parent: root.id,
            },
            objective,
            observation: JSON.stringify({
              text,
            }),
          };

          expectRecorded(evaluations, [evaluation, evaluation]);

          expectHarnessState(behind, {
            status,
            spent: 4,
          });

          expectRecorded(launched, {
            choices,
            sessionFiles: 0,
            calls: 0,
          });

          /** Say what of the first stage a request carries, without printing the request. */
          function carriedBy(body: string) {
            return {
              artifact: body.includes(word),
              objective: body.includes(producerInstructions),
              answer: body.includes(answer),
            };
          }

          expectRecorded(bodies.map(carriedBy), [
            {
              artifact: true,
              objective: false,
              answer: false,
            },
          ]);

          expectOperationFields(await database().runPromise(claudeRows), [
            {
              submitted: true,
            },
          ]);

          expectOperationFields(await database().runPromise(operations), [
            {
              submitted: true,
            },
          ]);

          expectRecorded(readdirSync(claude.stateDirectory).filter(isEventFile).length, 1);

          expectServiceCount(service.calls(), 1);

          expectServiceCount(service.prompts(), 1);

          const rows = await database().runPromise(storedDefinitions);

          /** Select the definition of the mixed run, which alone names the first stage. */
          function isMixedDefinition({ definition }: (typeof rows)[number]) {
            return definition.includes(producer.id);
          }

          const definition = parseDefinition(rows.filter(isMixedDefinition));

          expectRecorded(definition.bindings.map(choiceOf), choices);
        },
      );
    },
    180000,
  );
}

postgresSuite("composable harnesses", composeHarnessStages);
