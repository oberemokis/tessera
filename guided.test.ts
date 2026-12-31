import { existsSync, readFileSync } from "node:fs";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  Context,
  Effect,
  Layer as ServiceLayer,
  Logger,
  type Redacted,
  Result,
  Schedule,
  Schema as S,
} from "effect";
import { constant, identity } from "effect/Function";

import { SqlClient, type SqlConnection } from "effect/sql";
import { expect, test } from "vitest";
import type { Receipt } from "./api/operations.ts";
import { expectWorkerExit } from "./workflow-assertions.ts";
import { guidedWorkerExit, type GuidedCrash, workerExit } from "./workflow-fixture.ts";
import {
  Blocked,
  Launch,
  LaunchInput,
  type Progress,
  type Run,
  type Ticket,
} from "./core/guided.ts";
import { jsonDigest, sha256 } from "./digest.ts";
import { actGuided, readGuided, startGuided, stepGuided, type GuidedHost } from "./guided.ts";
import {
  builtinDigest,
  webCryptoDigest,
  type Exchange,
} from "./orchestration/content-digest-fixture.ts";
import type { Layer } from "./orchestration/settings.ts";
import type { Bound } from "./orchestration/tools.ts";
import {
  agentContract,
  createRegistry,
  type Executor,
  type Registration,
} from "./runtime/adapters.ts";
import { claudeInstallation } from "./runtime/claude-fixture.ts";
import { claudeStore } from "./runtime/claude-store.ts";
import { claudeExecutor } from "./runtime/claude.ts";
import { controlledRuntime } from "./runtime/controlled-fixture.ts";
import {
  approverClient,
  operatorClient,
  completedSession,
  denyGuidedStart,
  guidedInProgress,
  launch,
  repository,
} from "./guided-fixture.ts";
import { changeDuringInsert, control, listen, owner, sessionGrant } from "./local-api-fixture.ts";
import { openCodeExecutor, type Options } from "./runtime/opencode.ts";
import { migrateOperations } from "./runtime/operations.ts";
import { AgentRuntime } from "./runtime/runtime.ts";
import { expectServiceCount } from "./runtime/service-assertions.ts";
import { fixture } from "./runtime/service-fixture.ts";
import { migrate } from "./state/migrations.ts";
import { type DatabaseFixture, postgresSuite } from "./state/postgres-fixture.ts";
import { beginGuided, claimGuided, migrateGuided } from "./state/postgres-guided.ts";
import { allocate, leaseReceiptPath, renew } from "./workspace/allocation.ts";
import { git } from "./workspace/git-root.ts";
import { provision as provisionRoots } from "./workspace/roots.ts";

/** Observe the durable tail of the guided execution. */
type LastJournalEvent =
  /** Name of the last recorded event. */
  | string
  /** No event has been recorded. */
  | undefined;

/** The fixture callback receives a service with options and request counters. */
type Service = Parameters<Parameters<typeof fixture>[0]>[0];

/** Run the guided worker, returning its exit code or throwing on signal termination. */
async function restart(
  service: Options,
  connection: Redacted.Redacted<string>,
  ticket: Ticket,
  crash: typeof GuidedCrash.Type,
  signal: AbortSignal,
) {
  const exited = guidedWorkerExit(service, constant(connection), ticket, crash, signal);

  return workerExit(exited, crash);
}

/** Collect ordered journal tags with outbox entries, verified report digests, and submitted operation identifiers. */
const receipts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const journal = yield* sql<{
    /** Each journal row supplies the recorded event type as text. */
    tag: string;
  }>`select event->>'_tag' as tag
 from tessera_journal join tessera_outbox using(event_id) order by sequence`;

  const reports = yield* sql<{
    /** Each evidence report supplies its verified SHA-256 digest in hexadecimal. */
    digest: string;
  }>`select a.digest from tessera_artifacts a
 join tessera_evidence using(project_id,owner_id,digest)
 where a.digest=encode(sha256(a.content),'hex')`;

  const submissions = yield* sql<{
    /** Each submission supplies its operation identifier as text. */
    operation_id: string;
  }>`select operation_id from tessera_opencode where submitted`;

  /** Return the event type from one journal entry. */
  function journalEventType(row: NonNullable<typeof journal>[number]) {
    return row.tag;
  }

  /** List event types in journal order for events with outbox entries. */
  function collectJournalEventTypes() {
    return journal.map(journalEventType);
  }

  /** Return the verified digest from one evidence report. */
  function verifiedReportDigest(row: NonNullable<typeof reports>[number]) {
    return row.digest;
  }

  /** Collect digests from evidence reports whose contents match their hashes. */
  function collectEvidenceDigests() {
    return reports.map(verifiedReportDigest);
  }

  return {
    journal: collectJournalEventTypes(),
    reports: collectEvidenceDigests(),
    submissions,
  };
});

/** Remove the column that the OpenCode store's own check requires. */
const outdateLedger = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`alter table tessera_opencode drop column read_grant`;
});

/** Bind run operations to the active database accessor so reconnects replace the pool. */
function guidedRuns({ database, connection, reconnect }: DatabaseFixture) {
  /** Apply core, operation, and guided delivery database migrations in order. */
  async function migrateDatabase() {
    await database().runPromise(migrate);

    await database().runPromise(migrateOperations);

    await database().runPromise(migrateGuided);
  }

  /** Return the initial run, base commit, and host, defaulting to approved contents. */
  async function begin(options: Options, contents = "approved") {
    const base = repository(options.directory, contents);

    const host = await operatorClient(options);

    await migrateDatabase();

    const first = await database().runPromise(startGuided(host, launch(base)));

    return {
      first,
      base,
      host,
    };
  }

  /** Read the guided run associated with the supplied ticket. */
  const read = (host: GuidedHost, ticket: Ticket) =>
    database().runPromise(readGuided(host, ticket));

  /** Attempt one guided step and return the resulting ticket. */
  const step = (host: GuidedHost, ticket: Ticket) =>
    database().runPromise(stepGuided(host, ticket));

  /** Apply the requested action to the ticket and return the updated run. */
  const act = (host: GuidedHost, ticket: Ticket, action: Parameters<typeof actGuided>[2]) =>
    database().runPromise(actGuided(host, ticket, action));

  /** Approve the guided run using a client with approval authority. */
  async function approve(options: Options, ticket: Ticket) {
    const approver = await approverClient(options);

    return act(approver, ticket, "approve");
  }

  /** Advance until success, failure, cancellation, or 35 repeats spaced 100 milliseconds apart. */
  function settle(host: GuidedHost, ticket: Ticket) {
    /** Record session completion during observation, advance once, then reread the run. */
    const tick = Effect.gen(function* () {
      const current = yield* readGuided(host, ticket);

      // OpenCode publishes idle history and the session outcome separately.
      if (current.progress._tag === "observe") {
        yield* completedSession(host, current);
      }

      yield* stepGuided(host, current.ticket);

      return yield* readGuided(host, ticket);
    });

    return database().runPromise(
      tick.pipe(
        Effect.repeat({
          while: guidedInProgress,
          times: 35,
          schedule: Schedule.spaced(100),
        }),
      ),
    );
  }

  /** Open an approved run on a detached external checkout and prepare competing allocation. */
  async function externalRun(options: Options) {
    const base = repository(options.directory, "approved");

    const path = join(dirname(options.directory), "linked");

    await git(options.directory, "worktree", "add", "--detach", path, base);

    const host = await operatorClient(options);

    await migrateDatabase();

    const proposal = {
      ...launch(base),
      externalPath: path,
    };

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

    return {
      options,
      host,
      path,
      open,
      acquire: allocate(host.project, next, {}),
    };
  }

  return {
    database,
    connection,
    reconnect,
    migrateDatabase,
    begin,
    read,
    step,
    act,
    approve,
    settle,
    externalRun,
  };
}

/** Run operations shared by checkout ownership and submission scenarios. */
type GuidedRuns = ReturnType<typeof guidedRuns>;

/** Callers receive the host, checkout path, open ticket, and competing allocation request. */
type ExternalRun = Awaited<ReturnType<GuidedRuns["externalRun"]>>;

/** Check ownership changes against the open run rather than a cached lease. */
function checkoutWriters({ read }: GuidedRuns) {
  /** Prepare lease renewal or throw if the lease or external checkout is missing. */
  async function rotateWriter({ host, open }: ExternalRun) {
    const { definition, progress } = await read(host, open);

    if (!("lease" in progress)) {
      throw Error("Missing external writer");
    }

    if (!definition.external) {
      throw Error("Missing external writer");
    }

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

  return {
    rotateWriter,
  };
}

/** Prepare send and observation tickets and read the matching evidence after restart. */
function promptOperations({ database, begin, read, step, approve }: GuidedRuns) {
  /** Start and approve a run, then return its host and send ticket. */
  async function prepareSubmission(options: Options) {
    const { first, host } = await begin(options);

    const ready = await approve(options, first.ticket);

    const open = await step(host, ready.ticket);

    const send = await step(host, open);

    return {
      host,
      send,
    };
  }

  /** Submit the prompt and return the host and observation ticket. */
  async function submitPrompt(options: Options) {
    const { host, send } = await prepareSubmission(options);

    const observe = await step(host, send);

    return {
      host,
      observe,
    };
  }

  /** List denied events and reasons in ascending audit ID order. */
  const denials = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql`select event, reason from tessera_audit where result='denied' order by id`;
  });

  /** Read dispatch evidence from the reopened database and the same running service. */
  async function dispatchState(host: GuidedHost, send: Ticket, service: Service) {
    const run = await read(host, send);

    const { submissions } = await database().runPromise(receipts);

    return {
      run,
      submissions,
      prompts: service.prompts(),
      calls: service.calls(),
    };
  }

  return {
    prepareSubmission,
    submitPrompt,
    denials,
    dispatchState,
  };
}

/** Share only bound operations; each test supplies its own host and execution. */
function createGuidedContext(fixture: DatabaseFixture) {
  const runs = guidedRuns(fixture);

  return {
    ...runs,
    ...checkoutWriters(runs),
    ...promptOperations(runs),
  };
}

/** Guided cases resolve state through the same fixture after every reconnect. */
type GuidedContext = ReturnType<typeof createGuidedContext>;

/** Edit the fixture file or advance the checkout with an empty commit. */
async function changeCheckout(
  path: string,
  change:
    /** Callers select an empty commit to advance the checkout's current revision. */
    | "HEAD"
    /** Callers select a local edit to the checkout's fixture file. */
    | "contents",
) {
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

/** Rebuild the host's executor registry around the supplied registrations. */
function withExecutors(host: GuidedHost, ...entries: Registration<Executor>[]): GuidedHost {
  return {
    ...host,
    executors: Result.getOrThrow(createRegistry(entries)),
  };
}

/** Rebuild the registry around OpenCode with changed service options. */
function withService(host: GuidedHost, service: Options): GuidedHost {
  return withExecutors(host, openCodeExecutor(service));
}

/** Return a host that applies a change after the first service lookup. */
function duringLookup(host: GuidedHost, service: Options, change: () => Promise<void>): GuidedHost {
  let pending = true;

  /** Fetch the response and apply the pending change once before returning it. */
  const lookup: typeof fetch = async (input, init) => {
    const response = await (service.fetch ?? fetch)(input, init);

    if (pending) {
      pending = false;

      await change();
    }

    return response;
  };

  return withService(host, {
    ...service,
    fetch: lookup,
  });
}

/** Return a host that applies the change during retry authorization after lookup. */
function duringGrant(
  host: GuidedHost,
  service: Options,
  change: Effect.Effect<unknown, Blocked>,
): GuidedHost {
  let lookedUp = false;

  const remote = duringLookup(
    host,
    service,
    /** Record that the runtime lookup has completed. */
    async function markLookupComplete() {
      lookedUp = true;
    },
  );

  return {
    ...remote,

    /** Apply the change before evaluating authorization facts for post-lookup retries only. */
    authority: (scope, event) => {
      const facts = host.authority(scope, event);

      /** The lookup remains incomplete or the event is not a retry. */
      function lookupPendingOrNotRetry() {
        return !lookedUp || event !== "retry";
      }

      if (lookupPendingOrNotRetry()) {
        return facts;
      }

      return Effect.andThen(change, facts);
    },
  };
}

/** Return a host limiting the operator to observation and cancellation requests. */
function revoked(host: GuidedHost): GuidedHost {
  return {
    ...host,

    /** Keep the current scope and identify its actor as an operator without access grants. */
    authority: (scope) =>
      Effect.succeed({
        caller: {
          actorId: scope.actorId,
          projectId: scope.projectId,
          role: "operator",
        },
        live: scope,
        access: {},
      }),

    /** Limit policy capabilities to observation and cancellation requests. */
    policy: () => ({
      ...host.policy(),
      capabilities: ["observe", "requestCancellation"],
    }),
  };
}

/** Return a host whose policy grants no capability. */
function withoutCapabilities(host: GuidedHost): GuidedHost {
  /** Keep the current policy and withdraw every capability. */
  function emptiedPolicy() {
    return {
      ...host.policy(),
      capabilities: [],
    };
  }

  return {
    ...host,
    policy: emptiedPolicy,
  };
}

/** Record every interrupt sent to OpenCode, then send it through the original transport. */
function recordingInterrupts(service: Options, interrupts: string[]): Options {
  const send = service.fetch ?? fetch;

  /** Record an interrupt command before it leaves. */
  async function recordInterrupt(request: Parameters<typeof fetch>[0], init?: RequestInit) {
    const { pathname } = new URL(request instanceof Request ? request.url : request);

    if (pathname.endsWith("/interrupt")) {
      interrupts.push(pathname);
    }

    return send(request, init);
  }

  return {
    ...service,
    fetch: recordInterrupt,
  };
}

/** An unconsumed send ticket must survive restart without a local or remote submission. */
function expectUnsent(
  observed: Awaited<ReturnType<GuidedContext["dispatchState"]>>,
  ticket: Ticket,
  submissions: readonly unknown[],
  prompts: number,
  calls: number,
) {
  expect(observed.run).toMatchObject({
    ticket,
    progress: {
      _tag: "send",
    },
  });

  expect(observed.submissions).toEqual(submissions);
  expect(observed.prompts).toBe(prompts);
  expect(observed.calls).toBe(calls);
}

/**
 * Check the current stage of the guided run.
 * @param observed - Stage in the observed progress.
 * @param expected - Required stage.
 * @returns Nothing; a mismatch fails the test.
 */
function expectGuidedStage(observed: Progress["_tag"], expected: string) {
  expect(observed).toBe(expected);
}

/**
 * Compare the full ticket, including its cursor and run identity.
 * @param observed - Returned ticket.
 * @param expected - Ticket that must survive the operation.
 * @returns Nothing; a mismatch fails the test.
 */
function expectGuidedTicket(observed: Ticket, expected: Ticket) {
  expect(observed).toEqual(expected);
}

/**
 * Check the failure of a guided operation that would return a run.
 * @param observed - Pending run operation.
 * @param expected - Required failure fields.
 * @returns Resolves only if the rejection matches the expected failure.
 */
async function expectRunRejection(observed: Promise<Run>, expected: object) {
  await expect(observed).rejects.toMatchObject(expected);
}

/**
 * Check the failure of a guided operation that would return a ticket.
 * @param observed - Pending ticket operation.
 * @param expected - Required failure fields.
 * @returns Resolves only if the rejection matches the expected failure.
 */
async function expectTicketRejection(observed: Promise<Ticket>, expected: object) {
  await expect(observed).rejects.toMatchObject(expected);
}

/**
 * Compare the complete progress record, including stage-specific details.
 * @param observed - Recorded progress.
 * @param expected - Required progress record.
 * @returns Nothing; a mismatch fails the test.
 */
function expectGuidedProgress(observed: Progress, expected: unknown) {
  expect(observed).toEqual(expected);
}

/**
 * Check the complete ordered audit record for a denied operation.
 * @param observed - Rows read from the ledger.
 * @param expected - Required entries in order.
 * @returns Nothing; a mismatch fails the test.
 */
function expectDenialRows(observed: readonly SqlConnection.Row[], expected: unknown) {
  expect(observed).toEqual(expected);
}

/**
 * Check which event closes the committed journal prefix.
 * @param observed - Last recorded event, if present.
 * @param expected - Required event name.
 * @returns Nothing; a mismatch fails the test.
 */
function expectLastJournalEvent(observed: LastJournalEvent, expected: string) {
  expect(observed).toBe(expected);
}

/** Exercise approval, pause and restart around both sides of a single dispatch. */
function workflowRecovery({
  database,
  connection,
  reconnect,
  begin,
  read,
  step,
  act,
  approve,
}: GuidedContext) {
  /** Verify approval restrictions across reconnection and return the unchanged waiting ticket. */
  async function waitForApproval(options: Options) {
    const { first, base, host } = await begin(options);

    expectGuidedStage(first.progress._tag, "waiting");

    expectGuidedTicket(await step(host, first.ticket), first.ticket);

    await expectRunRejection(act(host, first.ticket, "approve"), {
      reason: "Denied",
    });

    const edited = launch(base, 1);

    await reconnect();

    const next = await operatorClient(options);

    const conflict = await database().runPromise(Effect.result(startGuided(next, edited)));

    expectEditedLaunchStale(conflict, {
      _tag: "Failure",
      failure: {
        reason: "Stale",
      },
    });

    const pending = await read(next, first.ticket);

    expectFrozenApproval(pending, first, 2);

    expectGuidedTicket(await step(next, pending.ticket), first.ticket);

    return pending.ticket;

    /** Waiting for approval preserves the original attempt policy. */
    function expectFrozenApproval(
      observed: typeof pending,
      expectedPrevious: Run,
      expectedMaxAttempts: number,
    ) {
      expect(observed).toEqual(expectedPrevious);
      expect(observed.definition.snapshot.profile.orchestrator.maxAttempts).toBe(
        expectedMaxAttempts,
      );
    }
  }

  /** After reconnection, the host rejects the edited launch as stale. */
  function expectEditedLaunchStale(observed: Result.Result<unknown, unknown>, expected: object) {
    expect(observed).toMatchObject(expected);
  }

  /** Approve, pause, and resume the run, then verify policy and model restrictions. */
  async function pauseAndResume(options: Options, ticket: Ticket) {
    const ready = await approve(options, ticket);

    const operator = await operatorClient(options);

    const paused = await act(operator, ready.ticket, "pause");

    expectGuidedStage(paused.progress._tag, "paused");

    await reconnect();

    const next = await operatorClient(options);

    expectGuidedTicket(await step(next, paused.ticket), paused.ticket);

    const stale = await database().runPromise(
      Effect.result(actGuided(next, ready.ticket, "cancel")),
    );

    expectStaleCancellationRejected(stale, {
      _tag: "Failure",
      failure: {
        reason: "Stale",
      },
    });

    const resumed = await act(next, paused.ticket, "resume");

    const denied = {
      ...next,
      /** Replace the existing policy's required checks with one new check. */
      policy: () => ({
        ...next.policy(),
        requiredChecks: ["new-check"],
      }),
    };

    const blocked = await database().runPromise(Effect.result(stepGuided(denied, resumed.ticket)));

    expectNewRequirementDenied(blocked, {
      _tag: "Failure",
      failure: {
        reason: "Denied",
      },
    });

    const changed = withService(next, {
      ...options,
      model: {
        ...options.model,
        id: "other",
      },
    });

    await expectTicketRejection(step(changed, resumed.ticket), {
      reason: "Drift",
    });

    expectResumedRunPreserved(await read(next, resumed.ticket), resumed);

    return {
      next,
      ticket: resumed.ticket,
    };
  }

  /** The host rejects cancellation with the earlier approval ticket as stale. */
  function expectStaleCancellationRejected(
    observed: Result.Result<unknown, unknown>,
    expected: object,
  ) {
    expect(observed).toMatchObject(expected);
  }

  /** The host denies the resumed step under the changed check policy. */
  function expectNewRequirementDenied(observed: Result.Result<unknown, unknown>, expected: object) {
    expect(observed).toMatchObject(expected);
  }

  /** The original host reads the resumed run unchanged after both rejections. */
  function expectResumedRunPreserved(observed: Run, expected: Run) {
    expect(observed).toEqual(expected);
  }

  test(
    "replay one DBOS workflow across two crashes without reselecting or dispatching twice",
    /** One workflow survives two crashes without repeating selection or dispatch. */
    async function replayWorkflowAcrossCrashes({ signal }) {
      await fixture(
        /** Simulate crashes before and after submission, then verify one successful dispatch. */
        async function recoverGuidedWorkflow(service) {
          const { options } = service;

          const pending = await waitForApproval(options);

          const { next, ticket } = await pauseAndResume(options, pending);

          expectServiceCount(service.calls(), 0);

          expectWorkerExit(await restart(options, connection(), ticket, "before", signal), 71);

          const attached = await read(next, ticket);

          expectGuidedStage(attached.progress._tag, "send");

          expectServiceCount(service.calls(), 0);

          expectWorkerExit(await restart(options, connection(), ticket, "after", signal), 72);

          const submitted = await read(next, ticket);

          expectGuidedProgress(submitted.progress, {
            ...attached.progress,
            _tag: "observe",
          });

          await database().runPromise(completedSession(next, submitted));

          expectWorkerExit(await restart(options, connection(), ticket, "never", signal), 0);

          const done = await read(next, ticket);

          expectGuidedStage(done.progress._tag, "succeeded");
          if (done.progress._tag !== "succeeded") {
            throw Error("Missing evidence");
          }

          const proof = await database().runPromise(receipts);

          const expectedRecoveredApproval = {
            journal: [
              "ExecutionStarted",
              "ApprovalRequested",
              "ApprovalGranted",
              "ExecutionSucceeded",
            ],
            reports: [done.progress.evidence],
            submissionCount: 1,
          };

          expectRecoveredApproval(proof, expectedRecoveredApproval);

          expectServiceCount(service.calls(), 1);

          await expectRunRejection(act(next, done.ticket, "cancel"), {
            reason: "Stale",
          });

          /** Resuming preserves journal order and the original evidence without a second submission. */
          function expectRecoveredApproval(
            observed: typeof proof,
            expected: typeof expectedRecoveredApproval,
          ) {
            expect(observed.journal).toEqual(expected.journal);
            expect(observed.reports).toEqual(expected.reports);
            expect(observed.submissions).toHaveLength(expected.submissionCount);
          }
        },
        "complete",
      );
    },
    120000,
  );
}

/** Check that rejecting a launch records only the denial. */
function launchDenials({ database, migrateDatabase }: GuidedContext) {
  test(
    "preserve a rejected start audit without opening an execution",
    /** A denied start leaves an audit record without opening an execution. */
    async function auditRejectedStart() {
      await fixture(
        /** Simulate a grant denial and verify the audit record and empty journal. */
        async function recordDeniedLaunch({ options }) {
          const base = repository(options.directory, "approved");

          const host = await operatorClient(options);

          await migrateDatabase();

          const rejected = denyGuidedStart(host);

          const result = await database().runPromise(
            Effect.result(startGuided(rejected, launch(base))),
          );

          expectStartDenied(result, {
            _tag: "Failure",
            failure: {
              reason: "Denied",
            },
          });

          const decisions = await database().runPromise(
            Effect.gen(
              /** Retrieve outcomes and reasons for all audited start requests. */
              function* readStartDecisions() {
                const sql = yield* SqlClient.SqlClient;

                return yield* sql`select result,reason from tessera_audit where event='start'`;
              },
            ),
          );

          expectDenialRows(decisions, [
            {
              result: "denied",
              reason: "grant",
            },
          ]);

          expectEmptyStartJournal((await database().runPromise(receipts)).journal, []);
        },
      );
    },
    30000,
  );

  /** The host denies the request to start guided execution. */
  function expectStartDenied(observed: Result.Result<unknown, unknown>, expected: object) {
    expect(observed).toMatchObject(expected);
  }

  /** The rejected start leaves the execution journal empty. */
  function expectEmptyStartJournal(observed: readonly string[], expected: readonly []) {
    expect(observed).toEqual(expected);
  }
}

/** Distinguish uncertain checks, exhausted attempts and missing measurements. */
function checkOutcomes({ database, reconnect, begin, read, step, approve, settle }: GuidedContext) {
  test(
    "block a second check when the first reply is lost",
    /** A lost reply prevents a second check even after reconnection. */
    async function blockRepeatedCheck() {
      await fixture(
        /** Discard the check reply, reconnect, and verify that no second check runs. */
        async function simulateLostCheckReply(service) {
          const { first, host } = await begin(service.options);

          const ready = await approve(service.options, first.ticket);

          const attempts: string[] = [];

          const lost: GuidedHost = {
            ...host,

            /** Record the trial, run the check, then throw a lost-reply error. */
            test: async (plan) => {
              attempts.push(plan.trial);

              await host.test(plan);

              throw Error("Lost check reply");
            },
          };

          await expectRunRejection(settle(lost, ready.ticket), {
            reason: "Uncertain",
          });

          await reconnect();

          const pending = await read(host, ready.ticket);

          expectGuidedStage(pending.progress._tag, "checking");

          await expectTicketRejection(step(lost, pending.ticket), {
            reason: "Uncertain",
          });

          expectSingleCheckAttempt(attempts, 1);

          const proof = await database().runPromise(receipts);

          expectLastJournalEvent(proof.journal.at(-1), "ApprovalGranted");

          expectNoUnconfirmedReports(proof.reports, []);

          expectServiceCount(service.calls(), 1);
        },
        "complete",
      );
    },
    60000,
  );

  /** The host attempts the check exactly once despite the lost reply. */
  function expectSingleCheckAttempt(observed: readonly string[], expected: number) {
    expect(observed).toHaveLength(expected);
  }

  /** The lost reply leaves no verified evidence reports. */
  function expectNoUnconfirmedReports(observed: readonly string[], expected: readonly []) {
    expect(observed).toEqual(expected);
  }

  test(
    "exhaust two fresh failed checks on distinct attempts and pin both reports",
    /** Two distinct failed checks exhaust the attempt limit and preserve both reports. */
    async function exhaustDistinctCheckAttempts() {
      await fixture(
        /** Run checks against content needing correction and verify both attempts and reports. */
        async function runFailingChecks(service) {
          const { first, host } = await begin(service.options, "needs correction");

          const ready = await approve(service.options, first.ticket);

          const done = await settle(host, ready.ticket);

          expectGuidedProgress(done.progress, {
            _tag: "failed",
            reason: "exhausted",
          });

          const proof = await database().runPromise(receipts);

          expectLastJournalEvent(proof.journal.at(-1), "ExecutionFailed");

          expectTwoFailureReports(proof.reports, 2);

          /** Return the operation identifier from one submission. */
          function submittedOperationId(row: NonNullable<typeof proof.submissions>[number]) {
            return row.operation_id;
          }

          /** Preserve submission order across workflow retries. */
          function submittedOperations() {
            return proof.submissions.map(submittedOperationId);
          }

          expectDistinctSubmittedOperations(new Set(submittedOperations()).size, 2);

          expectServiceCount(service.prompts(), 2);

          expectServiceCount(service.calls(), 2);
        },
        "complete",
      );
    },
    60000,
  );

  /** The run retains two verified reports from the failed checks. */
  function expectTwoFailureReports(observed: readonly string[], expected: number) {
    expect(observed).toHaveLength(expected);
  }

  /** The submissions reference exactly two distinct operation identifiers. */
  function expectDistinctSubmittedOperations(observed: number, expected: number) {
    expect(observed).toBe(expected);
  }

  test(
    "a successful prompt with no fresh measurements cannot pass",
    /** A successful prompt cannot pass without fresh check measurements. */
    async function rejectMissingMeasurements() {
      await fixture(
        /** Run a successful prompt without measurements and verify the recorded failure. */
        async function simulateEmptyMeasurements(service) {
          const { first, host } = await begin(service.options);

          const ready = await approve(service.options, first.ticket);

          const done = await settle(
            {
              ...host,
              /** Return no measurements for the requested check. */
              test: async () => [],
            },
            ready.ticket,
          );

          expectGuidedProgress(done.progress, {
            _tag: "failed",
            reason: "inconclusive",
          });

          expectServiceCount(service.calls(), 1);

          expectLastJournalEvent(
            (await database().runPromise(receipts)).journal.at(-1),
            "ExecutionFailed",
          );
        },
        "complete",
      );
    },
    60000,
  );
}

/** Change the revision, contents or lease during the final authorization checks. */
function checkoutDrift({
  database,
  reconnect,
  step,
  externalRun,
  rotateWriter,
  denials,
  dispatchState,
}: GuidedContext) {
  test.each(["HEAD", "contents"] as const)(
    "refuse external %s drift during runtime lookup before the first prompt",

    /** A commit or file change during lookup blocks the first prompt. */
    async function rejectCheckoutChangesDuringLookup(change) {
      await fixture(
        /** Alter the external checkout during lookup and verify denial before the first prompt. */
        async function exerciseLookupDrift(service) {
          const { host, open, path } = await externalRun(service.options);

          const send = await step(host, open);

          const changed = duringLookup(
            host,
            service.options,
            /** Apply the selected commit or file edit to the external checkout. */
            function changeCheckoutAfterLookup() {
              return changeCheckout(path, change);
            },
          );

          await expectTicketRejection(step(changed, send), {
            reason: "Denied",
          });

          await reconnect();

          expectUnsent(await dispatchState(host, send, service), send, [], 0, 0);
        },
      );
    },
    60000,
  );

  /** Arrange a commit, file edit, or lease renewal during final retry authorization. */
  async function changeDuringGrant(
    run: ExternalRun,
    change:
      /** Callers choose an empty commit to advance the checkout revision during authorization. */
      | "HEAD"
      /** Callers choose a local file edit during final authorization. */
      | "contents"
      /** Callers choose writer lease renewal to change its generation during authorization. */
      | "generation",
  ) {
    const edit =
      change === "generation"
        ? Effect.orDie(await rotateWriter(run))
        : Effect.promise(
            /** Apply the requested commit or file edit to the run's checkout. */
            function editCheckoutDuringGrant() {
              return changeCheckout(run.path, change);
            },
          );

    return duringGrant(run.host, run.options, edit);
  }

  test.each(["HEAD", "contents", "generation"] as const)(
    "reject external %s drift during final grant resolution",

    /** Commit, file, or writer generation changes during final authorization block dispatch. */
    async function rejectFinalGrantDrift(change) {
      await fixture(
        /** Verify that checkout or lease changes block dispatch and produce a denial record. */
        async function exerciseFinalGrantDrift(service) {
          const run = await externalRun(service.options);

          const send = await step(run.host, run.open);

          const changed = await changeDuringGrant(run, change);

          await expectTicketRejection(step(changed, send), {
            reason: "Denied",
          });

          await reconnect();

          expectUnsent(await dispatchState(run.host, send, service), send, [], 0, 0);

          expectDenialRows(await database().runPromise(denials), [
            {
              event: "retry",
              reason: "checkout",
            },
          ]);
        },
      );
    },
    60000,
  );
}

/** The next writer acquires the original external checkout path. */
function expectSameCheckoutPath(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** Renewing the next writer's lease changes its generation. */
function expectNewLeaseGeneration(observed: string, expected: string) {
  expect(observed).not.toBe(expected);
}

/** The competing checkout request fails with a lease conflict. */
function expectCompetingLeaseConflict(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** Check writer ownership across transaction rollback, commit and cancellation replay. */
function checkoutCancellation({ database, reconnect, read, step, externalRun }: GuidedContext) {
  /** Run cancellation in an outer transaction so a failed continuation rolls it back. */
  function cancelTransaction<E>(cancel: Effect.Effect<Run, E, SqlClient.SqlClient>) {
    return database().runPromise(
      Effect.gen(
        /** Enclose the command and its continuation in the same transaction. */
        function* runCancellationTransaction() {
          const sql = yield* SqlClient.SqlClient;

          return yield* sql.withTransaction(cancel);
        },
      ),
    );
  }

  test(
    "recover external writer release after committed cancellation before session creation",
    /** Replaying committed cancellation releases the external checkout before session creation. */
    async function recoverExternalWriterRelease() {
      await fixture(
        /** Contrast rollback with committed cancellation and verify reassignment preserves user files. */
        async function compareCancellationOutcomes(service) {
          const run = await externalRun(service.options);

          const note = join(run.path, "user-note");

          await writeFile(note, "keep");

          const rollback = Effect.andThen(
            actGuided(run.host, run.open, "cancel"),
            Effect.fail("rollback"),
          );

          await expectForcedRollback(cancelTransaction(rollback), "rollback");

          expectGuidedStage((await read(run.host, run.open)).progress._tag, "open");

          const conflict = await Effect.runPromise(Effect.flip(run.acquire));

          expectCompetingLeaseConflict(conflict, {
            _tag: "LeaseConflict",
          });

          // Simulate losing the response after the outer command transaction committed.
          const cancelled = await cancelTransaction(actGuided(run.host, run.open, "cancel"));

          await reconnect();

          expectGuidedTicket(await step(run.host, cancelled.ticket), cancelled.ticket);

          const next = await Effect.runPromise(run.acquire);

          expectSameCheckoutPath(next.path, run.path);

          const replayed = await step(run.host, cancelled.ticket);

          expectGuidedTicket(replayed, cancelled.ticket);

          const renewed = await Effect.runPromise(renew(run.host.project, next));

          expectNewLeaseGeneration(renewed.generation, next.generation);

          expectUserNotePreserved(await readFile(note, "utf8"), "keep");

          expectLastJournalEvent(
            (await database().runPromise(receipts)).journal.at(-1),
            "ExecutionCancelled",
          );

          expectServiceCount(service.prompts(), 0);
        },
      );
    },
    60000,
  );

  /** The cancellation transaction fails with the requested rollback reason. */
  async function expectForcedRollback(observed: Promise<Run>, expected: string) {
    await expect(observed).rejects.toBe(expected);
  }

  /** The user's note retains its original contents after checkout reassignment. */
  function expectUserNotePreserved(observed: string, expected: string) {
    expect(observed).toBe(expected);
  }

  test(
    "return the external checkout on API cancellation and preserve its next writer on replay",
    /** API cancellation releases the checkout, and replay preserves the next writer's lease. */
    async function preserveWriterAcrossCancellationReplay() {
      await fixture(
        /** Cancel through the API, reacquire the checkout, replay cancellation, and renew the new lease. */
        async function replayApiCancellation(service) {
          const run = await externalRun(service.options);

          const binding = {
            ...owner,
            guided: run.host,
            /** Allow every request through the test API's access policy. */
            allow: () => true,
            /** Complete API preparation without performing any setup. */
            prepare: () => Effect.void,
          };

          const cancel = Effect.gen(
            /** Request cancellation through the control API and return its reply. */
            function* cancelExternalRun() {
              const api = yield* listen(binding);

              return yield* api.control({
                payload: control(run.open, "cancel"),
              });
            },
          ).pipe(Effect.scoped);

          const first = await database().runPromise(cancel);

          const next = await Effect.runPromise(run.acquire);

          expectOriginalCancellationReply(await database().runPromise(cancel), first);

          expectGuidedStage((await read(run.host, first.ticket)).progress._tag, "cancelled");

          await Effect.runPromise(renew(run.host.project, next));
        },
      );
    },
    60000,
  );

  /** Replaying cancellation after checkout reassignment returns the original API reply. */
  function expectOriginalCancellationReply(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  test(
    "report a held external lease when access ends before a committed cancellation is cleaned up",
    /** The caller may only learn that access ended, so the operator needs a separate record. */
    async function reportHeldLease() {
      await fixture(
        /** End host access between commit and cleanup, then repeat the cancellation with access. */
        async function endAccessBeforeCleanup(service) {
          const run = await externalRun(service.options);

          const { allow, revoke } = sessionGrant();

          const { failure, entries } = await cancelThenRevoke(run, allow, revoke);

          expectLostAccess(failure);

          expectHeldLeaseReport(entries, run.open.executionId, "Denied");

          const conflict = await Effect.runPromise(Effect.flip(run.acquire));

          expectCompetingLeaseConflict(conflict, {
            _tag: "LeaseConflict",
          });

          const { ticket } = await database().runPromise(
            cancelThroughApi(run, run.host.allow, identity),
          );

          expectGuidedStage((await read(run.host, ticket)).progress._tag, "cancelled");

          const next = await Effect.runPromise(run.acquire);

          expectSameCheckoutPath(next.path, run.path);
        },
      );
    },
    60000,
  );

  test(
    "report a held external lease when the host policy breaks during cleanup",
    /** An unexpected error holds the lease just like a refusal, and its text stays private. */
    async function reportBrokenCleanup() {
      await fixture(
        /** Let the policy answer inside the transaction and throw from the cleanup on. */
        async function breakPolicyBeforeCleanup(service) {
          const run = await externalRun(service.options);

          const { allow, revoke } = sessionGrant();

          /** Throw private text once the grant has ended, as a broken host could. */
          function answerOrThrow() {
            if (!allow()) {
              throw Error("private-policy");
            }

            return true;
          }

          const { failure, entries } = await cancelThenRevoke(run, answerOrThrow, revoke);

          expectGenericFailure(failure);

          expectNoPolicyText([failure, entries], "private-policy");

          expectHeldLeaseReport(entries, run.open.executionId, "Defect");

          const conflict = await Effect.runPromise(Effect.flip(run.acquire));

          expectCompetingLeaseConflict(conflict, {
            _tag: "LeaseConflict",
          });
        },
      );
    },
    60000,
  );

  /** A broken host gives the caller a plain 500 with no reason. */
  function expectGenericFailure(observed: unknown) {
    expect(observed).toMatchObject({
      _tag: "InternalServerError",
    });
  }

  /** Neither the caller nor the operator may see the text of a private error. */
  function expectNoPolicyText(observed: unknown, forbidden: string) {
    expect(JSON.stringify(observed)).not.toContain(forbidden);
  }

  /**
   * Cancel through the API and end the grant after its last check inside the transaction.
   * @returns The failure the caller got and the entries the server logged.
   */
  async function cancelThenRevoke(
    run: ExternalRun,
    allow: GuidedHost["allow"],
    revoke: () => void,
  ) {
    const { entries, capture } = capturedLogs();

    /** Hold the receipt, which is written after every grant check inside the transaction. */
    function revokeBeforeCommit(request: Cancellation) {
      return changeDuringInsert(
        Effect.flip(request),
        Effect.sync(revoke),
        "tessera_client_commands",
      );
    }

    const failure = await database().runPromise(
      cancelThroughApi(run, allow, revokeBeforeCommit).pipe(Effect.provide(capture)),
    );

    return {
      failure,
      entries,
    };
  }

  /** Cancel the open run through a host with the supplied grant. The listener opens before the send. */
  function cancelThroughApi<A, E, R>(
    run: ExternalRun,
    allow: GuidedHost["allow"],
    send: (request: Cancellation) => Effect.Effect<A, E, R>,
  ) {
    const binding = {
      ...owner,
      guided: {
        ...run.host,
        allow,
      },
      /** Leave the session grant in place, so only the host refuses. */
      allow: () => true,
      /** Cancellation needs no launch settings. */
      prepare: () => Effect.void,
    };

    return Effect.gen(
      /** Send one cancellation and close its listener. */
      function* cancelRun() {
        const api = yield* listen(binding);

        const request = api.control({
          payload: control(run.open, "cancel"),
        });

        return yield* send(request);
      },
    ).pipe(Effect.scoped);
  }

  /** Keep structured server entries instead of printing them. */
  function capturedLogs() {
    const entries: LogEntry[] = [];

    /** Keep the message, level and annotations that an operator would see. */
    function keepEntry(options: Logger.Options<unknown>) {
      const { level, message, annotations } = Logger.formatStructured.log(options);

      entries.push({
        level,
        message,
        annotations,
      });
    }

    return {
      entries,
      capture: Logger.layer([Logger.make(keepEntry)]),
    };
  }

  /** The former caller learns only that access was refused. */
  function expectLostAccess(observed: unknown) {
    expect(observed).toMatchObject({
      _tag: "Forbidden",
      message: "",
    });
  }

  /** Require one entry naming the execution and failure category, with no other detail. */
  function expectHeldLeaseReport(
    observed: readonly LogEntry[],
    executionId: string,
    failure: string,
  ) {
    expect(observed).toEqual([
      {
        level: "ERROR",
        message: "Cancellation committed, but its external lease may still be held",
        annotations: {
          executionId,
          failure,
        },
      },
    ]);
  }
}

/** One control request that a scenario can delay or invert. */
type Cancellation = Effect.Effect<typeof Receipt.Type, unknown>;

/** Part of a server log entry that an operator can act on. */
type LogEntry = {
  /** Severity that an operator can filter by. */
  level: string;
  /** Fixed text without details of the failure. */
  message: unknown;
  /** Named values attached to the entry. */
  annotations: Record<string, unknown>;
};

/** Hold the writer through submission, rollback and corrective edits. */
function checkoutSubmission({
  database,
  reconnect,
  step,
  act,
  settle,
  externalRun,
  rotateWriter,
  dispatchState,
}: GuidedContext) {
  /** Return a host that attempts writer rotation immediately after commit and logs outcomes. */
  async function competeAtCommit(run: ExternalRun) {
    const rotate = await rotateWriter(run);

    const outcomes: string[] = [];

    /** Attempt writer rotation and record renewal or the failure type. */
    const compete = Effect.gen(function* () {
      const result = yield* Effect.result(rotate);

      outcomes.push(result._tag === "Failure" ? result.failure._tag : "renewed");
    });

    const sql = await database().runPromise(SqlClient.SqlClient);

    // Compete as soon as the outer transaction commits, before the adapter sends the prompt.
    return {
      host: duringGrant(run.host, run.options, sql.afterCommit(compete)),
      outcomes,
    };
  }

  /** Install a database trigger that aborts updates marking prompts as submitted. */
  const interruptSubmission = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`create function stop_submission() returns trigger language plpgsql as $$
      begin raise exception 'abort submission'; end $$`;

    yield* sql`create trigger stop_submission before update on tessera_opencode
      for each row when (new.submitted) execute function stop_submission()`;
  });

  test(
    "release the checkout lock on rollback without submitting the prompt",
    /** Rolling back submission releases the checkout lock without sending the prompt. */
    async function releaseCheckoutOnRollback() {
      await fixture(
        /** Force submission rollback and verify checkout reassignment without sending a prompt. */
        async function forceSubmissionRollback(service) {
          const run = await externalRun(service.options);

          const send = await step(run.host, run.open);

          const rotate = await rotateWriter(run);

          await database().runPromise(interruptSubmission);

          await expectTicketRejection(step(run.host, send), {
            _tag: "RuntimeFailure",
            reason: "UnknownOutcome",
          });

          await reconnect();

          expectUnsent(await dispatchState(run.host, send, service), send, [], 0, 0);

          const next = await Effect.runPromise(rotate);

          expectOriginalCheckoutPath(next.path, run.path);
        },
      );
    },
    60000,
  );

  /** The next writer receives the original checkout path after rollback. */
  function expectOriginalCheckoutPath(observed: string, expected: string) {
    expect(observed).toBe(expected);
  }

  test(
    "hold the external writer until the submitted prompt drains",
    /** The run retains its external writer until the submitted prompt drains. */
    async function holdWriterUntilPromptDrains() {
      await fixture(
        /** Attempt writer rotation at commit, then verify reservation through cancellation and eventual reassignment. */
        async function contestCheckoutAtCommit(service) {
          const run = await externalRun(service.options);

          const send = await step(run.host, run.open);

          const probe = await competeAtCommit(run);

          const observe = await step(probe.host, send);

          expectSingleLeaseConflict(probe.outcomes, ["LeaseConflict"]);

          await service.waitForRequest();

          const requested = await act(run.host, observe, "cancel");

          expectGuidedStage(requested.progress._tag, "interrupt");

          const conflict = await Effect.runPromise(Effect.flip(run.acquire));

          expectCompetingLeaseConflict(conflict, {
            _tag: "LeaseConflict",
          });

          const done = await settle(run.host, requested.ticket);

          expectGuidedStage(done.progress._tag, "cancelled");

          const next = await Effect.runPromise(run.acquire);

          expectSameCheckoutPath(next.path, run.path);

          const replayed = await step(run.host, done.ticket);

          expectGuidedTicket(replayed, done.ticket);

          const renewed = await Effect.runPromise(renew(run.host.project, next));

          expectNewLeaseGeneration(renewed.generation, next.generation);

          expectServiceCount(service.prompts(), 1);
        },
      );
    },
    60000,
  );

  /** The competing writer encounters exactly one lease conflict immediately after commit. */
  function expectSingleLeaseConflict(observed: readonly string[], expected: readonly string[]) {
    expect(observed).toEqual(expected);
  }

  test(
    "retain external edits for a correction and release only after final review",
    /** The run preserves edits during correction and releases the checkout only after final review. */
    async function preserveEditsThroughReview() {
      await fixture(
        /** Edit the checkout and verify the change survives correction and reassignment. */
        async function editCheckoutBeforeCorrection(service) {
          const run = await externalRun(service.options);

          const send = await step(run.host, run.open);

          const observe = await step(run.host, send);

          await changeCheckout(run.path, "contents");

          const done = await settle(run.host, observe);

          expectExhaustedCorrections(done.progress, {
            _tag: "failed",
            reason: "exhausted",
          });

          expectServiceCount(service.prompts(), 2);

          const next = await Effect.runPromise(run.acquire);

          expectSameCheckoutPath(next.path, run.path);

          const replayed = await step(run.host, done.ticket);

          expectGuidedTicket(replayed, done.ticket);

          const renewed = await Effect.runPromise(renew(run.host.project, next));

          expectNewLeaseGeneration(renewed.generation, next.generation);

          expectLocalEditPreserved(
            await readFile(join(run.path, "fixture.txt"), "utf8"),
            "local edit",
          );
        },
        "complete",
      );
    },
    60000,
  );

  /** The run fails after exhausting its correction attempts. */
  function expectExhaustedCorrections(observed: Progress, expected: object) {
    expect(observed).toMatchObject(expected);
  }

  /** The fixture file retains the local edit after checkout reassignment. */
  function expectLocalEditPreserved(observed: string, expected: string) {
    expect(observed).toBe(expected);
  }
}

/** Remove approval authority during a check and while the run waits. */
function approvalRevocation({
  database,
  reconnect,
  begin,
  read,
  act,
  settle,
  externalRun,
  step,
  denials,
}: GuidedContext) {
  /** Return a host that records trials, then restricts policy and optionally authority. */
  function changeAfterCheck(
    host: GuidedHost,
    reason:
      /** Choose approval to restrict both authority and policy after the check returns. */
      | "approval"
      /** Choose policy to restrict capabilities after the check without changing authority. */
      | "policy",
    attempts: string[],
  ) {
    const restricted = revoked(host);

    return {
      ...host,

      /** Run the host's check, record its trial identifier, and return the outcome. */
      test: async (plan) => {
        const result = await host.test(plan);

        attempts.push(plan.trial);

        return result;
      },

      /** Restrict authority only for approval changes after at least one recorded trial. */
      authority: (scope, event) => {
        /** The caller selected approval and the host has recorded a trial. */
        function isApprovalChangeAfterTrial() {
          return attempts.length && reason === "approval";
        }

        const current = isApprovalChangeAfterTrial() ? restricted : host;

        return current.authority(scope, event);
      },

      /** Apply the restricted policy after the first recorded trial regardless of reason. */
      policy: () => (attempts.length ? restricted : host).policy(),
    } satisfies GuidedHost;
  }

  test.each(["approval", "policy"] as const)(
    "finish a returned check and release the external writer if %s changes before commit",

    /** An approval or policy change before commit ends execution and releases the external writer. */
    async function releaseWriterOnAuthorizationChange(reason) {
      await fixture(
        /** Change authorization after the check returns, then verify failure, reassignment, and submission records. */
        async function revokeAfterReturnedCheck(service) {
          const run = await externalRun(service.options);

          const attempts: string[] = [];

          const changed = changeAfterCheck(run.host, reason, attempts);

          await expectRunRejection(settle(changed, run.open), {
            reason: "Denied",
          });

          await reconnect();

          const done = await read(run.host, run.open);

          expectAuthorizationFailureReason(done.progress, {
            _tag: "failed",
            reason,
          });

          const next = await Effect.runPromise(run.acquire);

          expectSameCheckoutPath(next.path, run.path);

          const replayed = await step(run.host, done.ticket);

          expectGuidedTicket(replayed, done.ticket);

          const renewed = await Effect.runPromise(renew(run.host.project, next));

          expectNewLeaseGeneration(renewed.generation, next.generation);

          const proof = await database().runPromise(receipts);

          expectLastJournalEvent(proof.journal.at(-1), "ExecutionFailed");

          expectRevokedCheck(proof, [], 1);

          /** Return the operation identifier from a submission record. */
          function submissionOperationId(row: NonNullable<typeof proof.submissions>[number]) {
            return row.operation_id;
          }

          /** Include every operation observed by the provider. */
          function recordedSubmissions() {
            return proof.submissions.map(submissionOperationId);
          }

          expectTrialsMatchSubmissions(attempts, recordedSubmissions());

          expectServiceCount(service.calls(), 1);

          if (reason === "approval") {
            expectInvalidApprovalRetry(await database().runPromise(denials), {
              event: "retry",
              reason: "invalid",
            });
          }

          /** A revoked check cannot publish a report or repeat its submission. */
          function expectRevokedCheck(
            observed: typeof proof,
            expectedReports: readonly [],
            expectedSubmissionCount: number,
          ) {
            expect(observed.reports).toEqual(expectedReports);
            expect(observed.submissions).toHaveLength(expectedSubmissionCount);
          }
        },
        "complete",
      );
    },
    60000,
  );

  /** After reconnection, the run identifies approval or policy as the failure cause. */
  function expectAuthorizationFailureReason(observed: Progress, expected: object) {
    expect(observed).toMatchObject(expected);
  }

  /** Recorded trial identifiers match submission operation identifiers in order. */
  function expectTrialsMatchSubmissions(observed: readonly string[], expected: readonly string[]) {
    expect(observed).toEqual(expected);
  }

  /** The audit log includes a retry denial for invalid approval. */
  function expectInvalidApprovalRetry(observed: readonly SqlConnection.Row[], expected: unknown) {
    expect(observed).toContainEqual(expected);
  }

  test(
    "finish a waiting run when the assigned approver must revoke the plan",
    /** A stale approval attempt by the assigned approver ends the waiting run. */
    async function closeStaleApprovalRequest() {
      await fixture(
        /** Change the assigned approver's live policy and verify closure without submission. */
        async function changeApproverPolicy(service) {
          const { first, host } = await begin(service.options);

          const approver = await approverClient(service.options);

          const changed: GuidedHost = {
            ...approver,

            /** Return the assigned approver with policy version two and no access grants. */
            authority: (scope) =>
              Effect.succeed({
                caller: {
                  actorId: scope.approverId,
                  projectId: scope.projectId,
                  role: "approver",
                },
                live: {
                  ...scope,
                  policy: "v2",
                },
                access: {},
              }),
          };

          await expectRunRejection(act(changed, first.ticket, "approve"), {
            reason: "Denied",
          });

          await reconnect();

          const closed = await read(host, first.ticket);

          expectGuidedProgress(closed.progress, {
            _tag: "failed",
            reason: "approval",
          });

          await expectRunRejection(act(approver, closed.ticket, "approve"), {
            reason: "Stale",
          });

          const proof = await database().runPromise(receipts);

          expectInvalidatedApproval(
            proof,
            ["ExecutionStarted", "ApprovalRequested", "ExecutionFailed"],
            [],
          );

          expectDenialRows(await database().runPromise(denials), [
            {
              event: "approve",
              reason: "stale",
            },
          ]);

          expectServiceCount(service.calls(), 0);

          /** A new approver policy must stop execution before submission. */
          function expectInvalidatedApproval(
            observed: typeof proof,
            expectedJournal: readonly string[],
            expectedSubmissions: readonly [],
          ) {
            expect(observed.journal).toEqual(expectedJournal);
            expect(observed.submissions).toEqual(expectedSubmissions);
          }
        },
      );
    },
    30000,
  );
}

/** Reject changed capabilities or mixed authorization revisions before sending. */
function dispatchAuthorization({
  database,
  reconnect,
  step,
  prepareSubmission,
  denials,
  dispatchState,
}: GuidedContext) {
  /** Return a host that restricts access or policy during grant resolution. */
  function restrictDuringGrant(
    host: GuidedHost,
    service: Options,
    reason:
      /** Choose access to block advancement while preserving the original policy. */
      | "access"
      /** Choose policy to limit capabilities to observation and cancellation requests. */
      | "policy",
  ): GuidedHost {
    let restricted = false;

    const remote = duringGrant(
      host,
      service,
      Effect.sync(
        /** Activate the selected restriction during grant resolution. */
        function activateGrantRestriction() {
          restricted = true;
        },
      ),
    );

    return {
      ...remote,

      /** Return authorization revision zero before restriction and one afterward. */
      authorizationRevision: () => (restricted ? 1n : 0n),

      /** Deny advancement under the access restriction; otherwise follow the host's decision. */
      allow: (key, action) => {
        /** Revoke advancement only, keeping reads available to observe the denial. */
        function deniesAdvance() {
          return restricted && reason === "access" && action === "advance";
        }

        return !deniesAdvance() && host.allow(key, action);
      },

      /** Preserve the host policy unless grant resolution activates the policy restriction. */
      policy: () => {
        /** The caller selected policy and grant resolution has activated restrictions. */
        function isPolicyRestrictionActive() {
          return restricted && reason === "policy";
        }

        return (isPolicyRestrictionActive() ? revoked(host) : host).policy();
      },
    };
  }

  test.each(["access", "policy"] as const)(
    "deny dispatch when host %s changes during final grant resolution",

    /** The host denies dispatch when access or policy changes during final grant resolution. */
    async function denyDispatchOnRestriction(reason) {
      await fixture(
        /** Change access or policy during grant resolution and verify denial without submission. */
        async function restrictHostDuringGrant(service) {
          const { host, send } = await prepareSubmission(service.options);

          const changed = restrictDuringGrant(host, service.options, reason);

          await expectTicketRejection(step(changed, send), {
            reason: "Denied",
          });

          await reconnect();

          expectUnsent(await dispatchState(host, send, service), send, [], 0, 0);

          expectDenialRows(await database().runPromise(denials), [
            {
              event: "retry",
              reason,
            },
          ]);
        },
      );
    },
    60000,
  );

  /** Return a host that changes approvers between authority resolution and dispatch authorization. */
  function changingAssignment(host: GuidedHost, service: Options): GuidedHost {
    let revision = 0n;
    let resolved = false;

    const remote = duringLookup(
      host,
      service,
      /** Set the authorization revision to one during runtime lookup. */
      async function advanceLookupRevision() {
        revision = 1n;
      },
    );

    /** Give the actor the approval assignment on the replacement revision. */
    function reassignedReview(scope: Parameters<GuidedHost["authority"]>[0]) {
      return {
        ...scope,
        approverId: scope.actorId,
      };
    }

    /** Resolve authority for the current assignment and track completion at revision one. */
    const authority: GuidedHost["authority"] = (scope, event) =>
      Effect.gen(
        /** Substitute the actor for the assigned approver only at revision two. */
        function* resolveRevisionApprover() {
          const current = revision === 2n ? reassignedReview(scope) : scope;

          const facts = yield* host.authority(current, event);

          resolved = revision === 1n;

          return facts;
        },
      );

    /** Switch to revision two on advancement after resolving revision one, then consult the host. */
    const allow: GuidedHost["allow"] = (key, action) => {
      // Only the replacement assignment has dispatch after the lookup.

      /** The host resolved authority at revision one and now checks advancement permission. */
      function isAdvanceAfterAuthorityResolution() {
        return resolved && action === "advance";
      }

      if (isAdvanceAfterAuthorityResolution()) {
        revision = 2n;
      }

      return host.allow(key, action);
    };

    return {
      ...remote,

      /** Return the host's current authorization revision. */
      authorizationRevision: () => revision,
      authority,
      allow,

      /** Restrict capabilities at revision one and use the original policy otherwise. */
      policy: () => (revision === 1n ? revoked(host) : host).policy(),
    };
  }

  test(
    "reject an assignment and dispatch capability from different revisions",
    /** The host rejects dispatch when assignment and permission come from different revisions. */
    async function rejectMixedRevisionDispatch() {
      await fixture(
        /** Change assignments during authorization, then verify no submission and a stale retry denial. */
        async function switchApproverBeforeDispatch(service) {
          const { host, send } = await prepareSubmission(service.options);

          const changed = changingAssignment(host, service.options);

          await expectTicketRejection(step(changed, send), {
            _tag: "RuntimeFailure",
            reason: "Denied",
          });

          await reconnect();

          expectUnsent(await dispatchState(host, send, service), send, [], 0, 0);

          expectDenialRows(await database().runPromise(denials), [
            {
              event: "retry",
              reason: "stale",
            },
          ]);
        },
      );
    },
    60000,
  );
}

/** Distinguish a refused identity from an unavailable lookup in the audit log. */
function dispatchIdentity({
  database,
  reconnect,
  step,
  prepareSubmission,
  denials,
  dispatchState,
}: GuidedContext) {
  /** List denied audit events with project, request, actor, reason, operation, and target details. */
  const refusedIdentities = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql`select project_id, request_id, actor_id, event, reason, operation_id, target
      from tessera_audit where result='denied'`;
  });

  test(
    "record a refused dispatch identity without attributing it to the owner",
    /** The audit log records an unresolved actor instead of the owner after refusal. */
    async function avoidOwnerAttribution() {
      await fixture(
        /** Simulate identity refusal and verify dispatch stops without attributing it to the owner. */
        async function refuseDispatchIdentity(service) {
          const { host, send } = await prepareSubmission(service.options);

          const refused = duringGrant(
            host,
            service.options,
            Effect.fail(
              new Blocked({
                reason: "Denied",
              }),
            ),
          );

          await expectTicketRejection(step(refused, send), {
            _tag: "RuntimeFailure",
            reason: "Denied",
          });

          await reconnect();

          expectUnsent(await dispatchState(host, send, service), send, [], 0, 0);

          expectDenialRows(await database().runPromise(refusedIdentities), [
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
        },
      );
    },
    60000,
  );

  test(
    "keep an uncertain identity lookup distinct from an explicit refusal",
    /** An uncertain identity lookup produces an unknown outcome rather than a denial. */
    async function distinguishUncertainIdentity() {
      await fixture(
        /** Make identity resolution uncertain and verify no submission or denial follows. */
        async function simulateUncertainLookup(service) {
          const { host, send } = await prepareSubmission(service.options);

          const failed = duringGrant(
            host,
            service.options,
            Effect.fail(
              new Blocked({
                reason: "Uncertain",
              }),
            ),
          );

          await expectTicketRejection(step(failed, send), {
            _tag: "RuntimeFailure",
            reason: "UnknownOutcome",
          });

          await reconnect();

          expectUnsent(await dispatchState(host, send, service), send, [], 0, 0);

          expectNoIdentityDenials(await database().runPromise(denials), []);
        },
      );
    },
    60000,
  );

  /** The audit log contains no denials after the uncertain identity lookup. */
  function expectNoIdentityDenials(observed: readonly SqlConnection.Row[], expected: readonly []) {
    expect(observed).toEqual(expected);
  }
}

/** Expire or revoke the grant between lookup and submission. */
function dispatchExpiry({
  database,
  reconnect,
  read,
  step,
  externalRun,
  prepareSubmission,
  denials,
  dispatchState,
}: GuidedContext) {
  /** Attempt a dispatch claim while inspection advances the transaction clock past grant expiry. */
  const expireDuringInspection = Effect.fn(function* (host: GuidedHost, send: Ticket) {
    const sql = yield* SqlClient.SqlClient;

    // Only the inspection switches this transaction's clock beyond the grant.
    yield* sql`create function public.clock_timestamp() returns timestamptz language sql
      as $$ select '2100-01-01'::timestamptz $$`;

    const inspect = sql`set local search_path = public, pg_catalog`.pipe(
      Effect.orDie,
      Effect.as(undefined),
    );

    const claim = claimGuided(send, host.authority, {
      inspect,
      /** Take no action and return nothing on claim refusal. */
      refusal: () => undefined,
    });

    return yield* sql.withTransaction(claim);
  });

  test(
    "deny a grant that expires while validating the external checkout for dispatch",
    /** The host denies dispatch when the grant expires during external checkout inspection. */
    async function denyExpiredCheckoutGrant() {
      await fixture(
        /** Expire the grant during checkout inspection and verify refusal without submission. */
        async function expireGrantDuringInspection(service) {
          const { host, open } = await externalRun(service.options);

          const send = await step(host, open);

          expectExpiredClaimRejected(
            await database().runPromise(expireDuringInspection(host, send)),
            false,
          );

          await reconnect();

          expectUnsent(await dispatchState(host, send, service), send, [], 0, 0);

          expectDenialRows(await database().runPromise(denials), [
            {
              event: "retry",
              reason: "expired",
            },
          ]);
        },
      );
    },
    60000,
  );

  /** The dispatch claim fails when the grant expires during inspection. */
  function expectExpiredClaimRejected(observed: boolean, expected: boolean) {
    expect(observed).toBe(expected);
  }

  test(
    "recheck the grant after runtime lookup before committing a submission",
    /** Revoking authorization during runtime lookup prevents submission even after authority returns. */
    async function recheckGrantAfterLookup() {
      await fixture(
        /** Revoke policy and authority during lookup, restore both, and verify dispatch stays blocked. */
        async function revokeAuthorizationDuringLookup(service) {
          const { host, send } = await prepareSubmission(service.options);

          let revokedDuringLookup = false;

          const remote = withService(host, {
            ...service.options,

            /** Use the service or default client, then revoke authorization before returning the response. */
            fetch: async (input, init) => {
              const response = await (service.options.fetch ?? fetch)(input, init);

              revokedDuringLookup = true;

              return response;
            },
          });

          const changed: GuidedHost = {
            ...remote,

            /** Return the original policy until lookup triggers revocation, then restrict capabilities. */
            policy: () => (revokedDuringLookup ? revoked(host) : host).policy(),

            /** Resolve authority through the original host until revocation, then use the restricted host. */
            authority: (scope, event) =>
              (revokedDuringLookup ? revoked(host) : host).authority(scope, event),
          };

          await expectTicketRejection(step(changed, send), {
            reason: "Denied",
          });

          await reconnect();

          // Restoring both policy and authority cannot restore the invalidated approval.
          await expectTicketRejection(step(host, send), {
            reason: "Denied",
          });

          expectGuidedTicket((await read(host, send)).ticket, send);

          expectDenialRows(await database().runPromise(denials), [
            {
              event: "retry",
              reason: "invalid",
            },
            {
              event: "retry",
              reason: "conflict",
            },
          ]);

          expectNeitherAttemptSubmitted((await database().runPromise(receipts)).submissions, []);

          expectServiceCount(service.prompts(), 0);

          expectServiceCount(service.calls(), 0);
        },
      );
    },
    60000,
  );

  /** Neither dispatch attempt creates a submission record. */
  function expectNeitherAttemptSubmitted(observed: unknown, expected: readonly []) {
    expect(observed).toEqual(expected);
  }
}

/** Limit interruption to the session owned by the cancelled execution. */
function sessionOwnership({
  database,
  reconnect,
  step,
  act,
  settle,
  submitPrompt,
  denials,
}: GuidedContext) {
  test(
    "stop only the owned session after repository write access is revoked",
    /** Operators can cancel only their own sessions after losing repository write access. */
    async function cancelOwnedSessionAfterRevocation() {
      await fixture(
        /** Verify approver denial, then cancel the operator's session without repository write access. */
        async function cancelAsRestrictedOperator(service) {
          const { host, observe } = await submitPrompt(service.options);

          await service.waitForRequest();

          const approver = await approverClient(service.options);

          await expectRunRejection(act(approver, observe, "cancel"), {
            reason: "Denied",
          });

          const operator = revoked(host);

          await expectTicketRejection(step(operator, observe), {
            reason: "Denied",
          });

          await reconnect();

          await expectTicketRejection(step(host, observe), {
            reason: "Denied",
          });

          expectInvalidSessionRetry(await database().runPromise(denials), {
            event: "retry",
            reason: "invalid",
          });

          const requested = await act(operator, observe, "cancel");

          expectGuidedStage(requested.progress._tag, "interrupt");

          await reconnect();

          const done = await settle(operator, requested.ticket);

          expectGuidedProgress(done.progress, {
            _tag: "cancelled",
            late: null,
          });

          expectLastJournalEvent(
            (await database().runPromise(receipts)).journal.at(-1),
            "ExecutionCancelled",
          );

          expectServiceCount(service.prompts(), 1);
        },
      );
    },
    60000,
  );

  /** The audit log includes a retry denial for invalid approval. */
  function expectInvalidSessionRetry(observed: readonly SqlConnection.Row[], expected: unknown) {
    expect(observed).toContainEqual(expected);
  }
}

/** Recover pending interrupts and reconcile completion with cancellation. */
function interruptRecovery({
  database,
  connection,
  reconnect,
  read,
  step,
  act,
  settle,
  submitPrompt,
}: GuidedContext) {
  test(
    "recover a crash before interrupt without silently repeating an uncertain stop",
    /** After a crash, recovery requires confirmation before retrying an uncertain stop. */
    async function recoverUncertainStop({ signal }) {
      await fixture(
        /** Simulate a crash before interruption, verify uncertainty, then explicitly confirm cancellation. */
        async function confirmStopAfterCrash(service) {
          const { options } = service;

          const { host, observe } = await submitPrompt(options);

          await service.waitForRequest();

          const requested = await act(host, observe, "cancel");

          expectWorkerExit(
            await restart(options, connection(), requested.ticket, "interrupt", signal),
            73,
          );

          await reconnect();

          const operator = revoked(host);

          const pending = await read(operator, observe);

          expectGuidedStage(pending.progress._tag, "cancelling");

          await expectTicketRejection(step(operator, pending.ticket), {
            reason: "Uncertain",
          });

          expectPendingCancellationUnchanged(await read(operator, observe), pending);

          const confirmed = await act(operator, pending.ticket, "cancel");

          const done = await settle(operator, confirmed.ticket);

          expectGuidedProgress(done.progress, {
            _tag: "cancelled",
            late: null,
          });

          expectServiceCount(service.calls(), 1);

          expectServiceCount(service.prompts(), 1);
        },
      );
    },
    120000,
  );

  /** The uncertain step leaves the pending ticket and progress unchanged. */
  function expectPendingCancellationUnchanged(observed: Run, expected: Run) {
    expect(observed).toEqual(expected);
  }

  test.each(["complete", "hold"] as const)(
    "cancel during %s and drain the original session",

    /** Cancel and drain the original session whether the reply arrives or remains pending. */
    async function cancelAndDrainOriginalSession(reply) {
      await fixture(
        /** Cancel an active prompt and verify settlement, journal entries, reports, and prompt count. */
        async function cancelActivePrompt(service) {
          const { host, observe } = await submitPrompt(service.options);

          await service.waitForRequest();

          const requested = await act(host, observe, "cancel");

          expectGuidedStage(requested.progress._tag, "interrupt");

          expectLastJournalEvent(
            (await database().runPromise(receipts)).journal.at(-1),
            "ApprovalGranted",
          );

          // Commit cancellation first, then let the model finish before the next reconciliation.
          if (reply === "complete") {
            service.finish();
          }

          const late =
            reply === "complete"
              ? await database().runPromise(completedSession(host, requested))
              : null;

          const done = await settle(host, requested.ticket);

          expectGuidedProgress(done.progress, {
            _tag: "cancelled",
            late,
          });

          const proof = await database().runPromise(receipts);

          expectLastJournalEvent(proof.journal.at(-1), "ExecutionCancelled");

          expectNoReports(proof.reports, []);

          expectServiceCount(service.prompts(), 1);
        },
      );
    },
    60000,
  );

  test(
    "hold a requested stop while policy grants no capability to drain it",
    /** The operator's command is recorded, but the driver cannot interrupt without the grants. */
    async function holdStopWithoutCapabilities() {
      await fixture(
        /** Cancel and step under an empty policy, then restore the policy and drain. */
        async function cancelWithoutCapabilities(service) {
          const interrupts: string[] = [];

          const { host, observe } = await submitPrompt(
            recordingInterrupts(service.options, interrupts),
          );

          await service.waitForRequest();

          const restricted = withoutCapabilities(host);

          const requested = await act(restricted, observe, "cancel");

          expectGuidedStage(requested.progress._tag, "interrupt");

          const pending = await read(restricted, observe);

          await expectTicketRejection(step(restricted, requested.ticket), {
            reason: "Denied",
          });

          expectPendingCancellationUnchanged(await read(restricted, observe), pending);

          expectServiceCount(interrupts.length, 0);

          const done = await settle(host, requested.ticket);

          expectGuidedProgress(done.progress, {
            _tag: "cancelled",
            late: null,
          });

          expectServiceCount(interrupts.length, 1);

          expectServiceCount(service.prompts(), 1);
        },
      );
    },
    60000,
  );

  /** The cancelled execution leaves the report list empty. */
  function expectNoReports(observed: readonly string[], expected: readonly []) {
    expect(observed).toEqual(expected);
  }
}

/** Match the host's strict launch decoding. */
const strictLaunch = {
  onExcessProperty: "error",
} as const;

/** A launch stored by a host without bindings. Key order is part of the digest. */
const goldenLegacy = {
  command: {
    _tag: "StartExecution",
    schemaVersion: 1,
    runId: "RUN-guided",
    executionId: "EXEC-one",
    requestId: "REQUEST-first",
    projectId: "PROJECT-a",
    actorId: "ACTOR-owner",
    expectedVersion: 0,
    taskId: "TASK-a",
  },
  base: "0".repeat(40),
  plan: "Keep the fixture file intact and answer Done.",
  policy: "v1",
  approverId: "ACTOR-lead",
  expiresAt: Date.UTC(2099, 0, 1),
  snapshot: {
    name: "guided",
    selection: "project:tessera.jsonc",
    profile: {
      orchestrator: {
        use: "standard:orchestrator/sequential",
        maxAttempts: 2,
      },
      stages: [
        {
          id: "plan",
          harness: "planning",
          produces: "plan",
        },
        {
          id: "approve",
          decision: "accept-plan",
          requires: ["plan"],
        },
        {
          id: "implement",
          harness: "development",
        },
        {
          id: "test",
          harness: "testing",
        },
        {
          id: "review",
          harness: "review",
        },
      ],
    },
    values: {
      "evaluation.checks": ["tracked"],
      "output.responseLength": "short",
    },
    paths: {},
    origins: {
      "output.responseLength": ["platform"],
      "evaluation.checks": ["project:tessera.jsonc"],
      "orchestrator.use": ["profile:project:tessera.jsonc"],
      "orchestrator.maxAttempts": ["profile:project:tessera.jsonc"],
      profile: ["project:tessera.jsonc"],
    },
    rejected: [],
  },
  registration: "a".repeat(64),
};

/** Build the definition that a host without bindings stores for this proposal. */
function legacyDefinition(input: unknown, registration: string) {
  return {
    ...S.decodeUnknownSync(LaunchInput, strictLaunch)(input),
    registration,
  };
}

test(
  "keep the stored bytes of a launch definition without bindings",
  /** Neither proposal nor stored decoding may change what a pre-upgrade digest covers. */
  function keepLegacyBytes() {
    const proposed = legacyDefinition(launch(goldenLegacy.base), goldenLegacy.registration);

    const reread = S.decodeUnknownSync(Launch, strictLaunch)(goldenLegacy);

    expectStoredBytes(JSON.stringify(proposed), JSON.stringify(goldenLegacy));

    expectStoredBytes(JSON.stringify(reread), JSON.stringify(goldenLegacy));
  },
);

/** The serialized definition matches the golden bytes exactly. */
function expectStoredBytes(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** Reproduce the registration digest that predates adapter bindings. */
function legacyRegistration(
  { root, common, device, inode }: GuidedHost["project"],
  { baseUrl, model }: Options,
) {
  return jsonDigest([
    root,
    common,
    String(device),
    String(inode),
    baseUrl,
    model.providerID,
    model.id,
  ]);
}

/** Name the default runtime adapter in a run-scoped layer. */
function runtimeDefault(adapter: string): Layer {
  return {
    kind: "run",
    file: "default.jsonc",
    config: {
      version: 1,
      runtime: {
        adapter,
      },
    },
  };
}

/** Declare the guided route again, naming an adapter on one stage. */
function stageAdapter(base: string, id: string, adapter: string): Layer {
  const { orchestrator, stages } = launch(base).snapshot.profile;

  const [first, ...rest] = stages;

  /** Add the adapter to the named stage only. */
  function chooseAdapter(stage: (typeof stages)[number]) {
    return stage.id === id
      ? {
          ...stage,
          adapter,
        }
      : stage;
  }

  /** Keep the route order after its first stage. */
  function laterStages() {
    return rest.map(chooseAdapter);
  }

  return {
    kind: "run",
    file: "stage.jsonc",
    config: {
      version: 1,
      profiles: {
        guided: {
          orchestrator,
          stages: [chooseAdapter(first), ...laterStages()],
        },
      },
    },
  };
}

/** Identify a second run of the same task, resolved from the settings current at its start. */
function nextLaunch(base: string) {
  const proposal = launch(base);

  return {
    ...proposal,
    command: {
      ...proposal.command,
      runId: "RUN-next",
      requestId: "REQUEST-next",
      executionId: "EXEC-next",
    },
  };
}

/** Read the exact bytes and digest of every stored launch. */
const storedLaunches = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`select definition,digest from tessera_guided`;
});

/** Read every OpenCode operation, submitted or not. */
const openCodeOperations = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`select operation_id from tessera_opencode`;
});

/** A finished controlled run has one session, one prompt and no OpenCode effect. */
const oneDispatch = {
  sessions: 1,
  prompts: 1,
  openCodeOperations: 0,
  openCodeCalls: 0,
};

/** A run that reached its session has not submitted anything yet. */
const attachedOnly = {
  ...oneDispatch,
  prompts: 0,
};

/** A refused or unstarted run leaves every external counter at zero. */
const noEffects = {
  ...attachedOnly,
  sessions: 0,
};

/** Select each adapter source that a new run can record. */
const selections = [
  {
    source: "the implementation stage over the default",
    adapter: "controlled",
    origin: {
      _tag: "stage",
      from: ["run:stage.jsonc"],
    },
    /** Name different adapters on the stage and in the default. */
    layers: (base: string) => [
      runtimeDefault("opencode"),
      stageAdapter(base, "implement", "controlled"),
    ],
  },
  {
    source: "the runtime default",
    adapter: "controlled",
    origin: {
      _tag: "default",
      from: ["run:default.jsonc"],
    },
    /** Name the adapter only as the default. */
    layers: () => [runtimeDefault("controlled")],
  },
  {
    source: "legacy compatibility",
    adapter: "opencode",
    origin: {
      _tag: "legacy",
    },
    /** Name no adapter at all. */
    layers: () => [],
  },
];

/** Name the native extension of the controlled runtime as settings spell it. */
const usageReportName = "controlled/usage-report";

/** Choose how the controlled executor differs from the default one. */
type ExecutorFaults = Parameters<ReturnType<typeof controlledRuntime>["executor"]>[0];

/** Choose the controlled runtime and name what the run needs from it. */
function controlledNeeding(needs: {
  /** Name capabilities the run cannot do without. */
  readonly requiredCapabilities?: readonly string[];
  /** Name capabilities whose absence is only recorded. */
  readonly optionalCapabilities?: readonly string[];
}): Layer {
  return {
    kind: "run",
    file: "needs.jsonc",
    config: {
      version: 1,
      runtime: {
        adapter: "controlled",
        ...needs,
      },
    },
  };
}

const needsUsage = controlledNeeding({
  requiredCapabilities: ["usage"],
});

/** Add the grants held at each policy read, so a case can withdraw one mid-run. */
function granting(host: GuidedHost, grants: ReadonlySet<string>): GuidedHost {
  /** Append the current grants to the host's own policy. */
  function grantedPolicy() {
    const policy = host.policy();

    return {
      ...policy,
      capabilities: [...policy.capabilities, ...grants],
    };
  }

  return {
    ...host,
    policy: grantedPolicy,
  };
}

/** Hold one grant that a case can withdraw, moving the authorization revision with it. */
function revocable(host: GuidedHost, name: string) {
  const grants = new Set([name]);

  let revision = 0n;

  /** Withdraw the grant and advance the revision together. */
  function withdraw() {
    grants.delete(name);

    revision += 1n;
  }

  /** Return the grant and advance the revision together. */
  function restore() {
    grants.add(name);

    revision += 1n;
  }

  /** Report the revision of the grants now held. */
  function authorizationRevision() {
    return revision;
  }

  return {
    host: {
      ...granting(host, grants),
      authorizationRevision,
    },
    withdraw,
    restore,
  };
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

/** Name the shared contract of the two sample implementations. */
const digestContract = {
  id: "content-digest",
  version: "1",
};

const digestInput = JSON.stringify({
  text: "abc",
});

/** Expect the published SHA-256 example for abc. */
const digestOutput = {
  sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
};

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
    builtin: builtin.registration,
    webcrypto: webcrypto.registration,
    entries: [builtin.registration, webcrypto.registration],
    calls: {
      "builtin-digest": builtin.calls,
      "webcrypto-digest": webcrypto.calls,
    },
  };
}

/** Offer sample implementations on a host. Authorization follows the script, then permits. */
function withOperations(
  host: GuidedHost,
  entries: readonly Registration<Bound>[],
  fallback?: string,
  answers: boolean[] = [],
): GuidedHost {
  /** Take the next scripted answer. */
  function nextAnswer() {
    return answers.shift() ?? true;
  }

  /** Answer at the moment of each question, so a grant can change during a call. */
  function authorizeTool() {
    return Effect.sync(nextAnswer);
  }

  const operations = {
    contract: digestContract,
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

/** Leave an operation failure to the guided step. */
function unhandled(error: unknown): never {
  throw error;
}

/** Let the host's check handle an operation failure and keep it as the result. */
function handled(error: unknown) {
  return error;
}

/** Call the sample operation from the host's check and record what the check received. */
function digesting(
  host: GuidedHost,
  results: unknown[],
  onFailure: (error: unknown) => unknown = unhandled,
): GuidedHost {
  /** Record the output, or nothing when no operation was supplied, then run the usual check. */
  async function testWithDigest(...[plan, operation]: Parameters<GuidedHost["test"]>) {
    results.push(await operation?.(digestInput).catch(onFailure));

    return host.test(plan);
  }

  return {
    ...host,
    test: testWithDigest,
  };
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

/** Keep the service identity but have the tool claim another capability. */
function repurposedTool(entry: Registration<Bound>): Registration<Bound> {
  return {
    ...entry,
    implementation: {
      ...entry.implementation,
      capability: "repurposed",
    },
  };
}

/** Accept a call and never answer it. */
function neverAnswer() {
  return Effect.never;
}

/** Give one implementation a short deadline that its calls always outlive. */
function unanswering(entry: Registration<Bound>): Registration<Bound> {
  return {
    ...entry,
    implementation: {
      ...entry.implementation,
      timeoutMs: 50,
      execute: neverAnswer,
    },
  };
}

/** The host's check received exactly one refusal with this reason. */
function expectRefusal(observed: readonly unknown[], reason: string) {
  expect(observed).toMatchObject([
    {
      _tag: "ToolFailure",
      reason,
    },
  ]);
}

/** Name the origin of a tool that the test stage selected. */
const testStageOrigin = {
  _tag: "stage",
  from: ["run:stage.jsonc"],
};

/** Report that the run's approver assignment now names another actor. */
function reassigned(host: GuidedHost): GuidedHost {
  /** Replace the assigned approver in the live scope before resolving authority. */
  const authority: GuidedHost["authority"] = (scope, event) =>
    host.authority(
      {
        ...scope,
        approverId: scope.actorId,
      },
      event,
    );

  return {
    ...host,
    authority,
  };
}

/** Apply the queued change after negotiation, just before the next submission claim. */
function changingAtClaim(
  registration: Registration<Executor>,
  changes: (() => void)[],
): Registration<Executor> {
  const { bind } = registration.implementation;

  /** Bind the original services with a permit that first applies the queued change. */
  function bindChanging(...[place, permit]: Parameters<Executor["bind"]>) {
    /** Apply at most one queued change. */
    function applyChange() {
      changes.shift()?.();
    }

    return bind(place, Effect.andThen(Effect.sync(applyChange), permit));
  }

  return {
    ...registration,
    implementation: {
      ...registration.implementation,
      bind: bindChanging,
    },
  };
}

/** Apply the queued change while a probe answers, after the step has read its policy. */
function changingAtProbe(
  registration: Registration<Executor>,
  changes: (() => void)[],
): Registration<Executor> {
  const { bind } = registration.implementation;

  /** Bind the original services and replace only their probe. */
  function bindChanging(...[place, permit]: Parameters<Executor["bind"]>) {
    const bound = bind(place, permit);

    /** Wrap the bound probe so that it applies at most one queued change. */
    const services = Effect.gen(function* () {
      const context = yield* ServiceLayer.build(bound);

      const { probe } = Context.get(context, AgentRuntime);

      /** Answer as the original runtime does, after applying the queued change. */
      function probeAfterChange(...request: Parameters<typeof probe>) {
        /** Apply at most one queued change. */
        function applyChange() {
          changes.shift()?.();
        }

        return Effect.andThen(Effect.sync(applyChange), probe(...request));
      }

      return Context.add(context, AgentRuntime, {
        probe: probeAfterChange,
      });
    });

    return ServiceLayer.effectContext(services);
  }

  return {
    ...registration,
    implementation: {
      ...registration.implementation,
      bind: bindChanging,
    },
  };
}

/** Read the status of every stored approval. */
const approvalStatuses = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`select status from tessera_approvals`;
});

/** Build the host steps that the cases about executors share. */
function hostSteps({
  database,
  migrateDatabase,
  read,
  step,
}: Pick<
  GuidedContext,
  /** Reach the current database. */
  | "database"
  /** Prepare its tables. */
  | "migrateDatabase"
  /** Read a run. */
  | "read"
  /** Advance a run. */
  | "step"
>) {
  /** Prepare a repository and a host that trusts exactly the supplied executors. */
  async function boundHost(options: Options, ...entries: Registration<Executor>[]) {
    const base = repository(options.directory, "approved");

    const host = withExecutors(await operatorClient(options), ...entries);

    await migrateDatabase();

    return {
      base,
      host,
    };
  }

  /** Launch a guided run on the supplied host. */
  const start = (host: GuidedHost, proposal: unknown) =>
    database().runPromise(startGuided(host, proposal));

  /** Step until the run records the requested phase. */
  async function advanceUntil(
    host: GuidedHost,
    ticket: Ticket,
    phase: Progress["_tag"],
  ): Promise<Ticket> {
    const run = await read(host, ticket);

    if (run.progress._tag === phase) {
      return run.ticket;
    }

    return advanceUntil(host, await step(host, run.ticket), phase);
  }

  /** Refuse each substitute host and leave the saved run, including its lease, as it was. */
  async function expectSubstitutesBlocked(
    host: GuidedHost,
    ticket: Ticket,
    substitutes: readonly GuidedHost[],
  ) {
    const saved = await read(host, ticket);

    for (const substitute of substitutes) {
      await expectTicketRejection(step(substitute, ticket), {
        reason: "Drift",
      });
    }

    expect(await read(host, ticket)).toEqual(saved);
  }

  /** Read the durable receipt that names the current writer of a leased checkout. */
  async function writerReceipt({ project }: GuidedHost, path: string) {
    const { state } = await Effect.runPromise(provisionRoots(project, project.root));

    return readFile(leaseReceiptPath(state, path), "utf8");
  }

  /** Collect what a client switch must keep: operation, session, lease, writer and bindings. */
  async function heldWork(host: GuidedHost, ticket: Ticket) {
    const { definition, progress } = await read(host, ticket);

    if (!("session" in progress)) {
      throw Error("Missing attached session");
    }

    return {
      operation: progress.grant,
      session: progress.session,
      lease: progress.lease,
      writer: await writerReceipt(host, progress.lease.path),
      bindings: definition.bindings,
    };
  }

  return {
    boundHost,
    start,
    advanceUntil,
    expectSubstitutesBlocked,
    writerReceipt,
    heldWork,
  };
}

/** Allow every action of the Claude executor. */
function allowClaude() {
  return true;
}

/** Register Claude Code over one stand-in installation. */
function standInExecutor({ executable, stateDirectory }: ReturnType<typeof claudeInstallation>) {
  return claudeExecutor({
    executable,
    stateDirectory,
    model: "haiku",
    tools: ["Read", "Edit", "Write"],
    allow: allowClaude,
  });
}

/** Tell whether a process still exists. */
function isRunning(pid: number) {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

/** A finished Claude run has one start and no OpenCode effect. */
const oneStart = {
  starts: 1,
  openCodeOperations: 0,
  openCodeCalls: 0,
};

/** Check that the guided route runs, cancels and recovers on the Claude executor. */
function claudeExecution(context: GuidedContext) {
  const { database, reconnect, read, step, act, approve, settle } = context;

  const { boundHost, start, advanceUntil, expectSubstitutesBlocked, writerReceipt, heldWork } =
    hostSteps(context);

  /** Give a case one stand-in installation and remove it afterwards. */
  async function withClaude(
    changes: Parameters<typeof claudeInstallation>[0],
    use: (installation: ReturnType<typeof claudeInstallation>, service: Service) => Promise<void>,
    mode?: Parameters<typeof fixture>[1],
  ) {
    const installation = claudeInstallation(changes);

    try {
      await fixture(
        /** Run the case beside the OpenCode service of this fixture. */
        function useInstallation(service) {
          return use(installation, service);
        },
        mode,
      );
    } finally {
      installation.dispose();
    }
  }

  /** Prepare a host with these executors and the table of the Claude adapter. */
  async function claudeHost(options: Options, ...entries: Registration<Executor>[]) {
    const bound = await boundHost(options, ...entries);

    await database().runPromise(claudeStore.migrate);

    return bound;
  }

  /** Count the starts of the stand-in together with every OpenCode effect. */
  async function claudeEffects(
    installation: ReturnType<typeof claudeInstallation>,
    service: Service,
  ) {
    const operations = await database().runPromise(openCodeOperations);

    return {
      starts: installation.starts().length,
      openCodeOperations: operations.length,
      openCodeCalls: service.calls(),
    };
  }

  /** Wait until the held session has announced itself, so that it handles an interrupt. */
  async function awaitHeldSession(
    { stateDirectory }: ReturnType<typeof claudeInstallation>,
    session: string,
  ) {
    const events = join(stateDirectory, `${session}.out`);

    /** Tell whether the first event was written. */
    function hasAnnounced() {
      return existsSync(events) && readFileSync(events, "utf8").includes('"subtype":"init"');
    }

    await expect
      .poll(hasAnnounced, {
        timeout: 10_000,
      })
      .toBe(true);
  }

  /** Wait until the only started process has ended. */
  async function awaitEndedProcess(installation: ReturnType<typeof claudeInstallation>) {
    /** List the started processes that still exist. */
    function survivors() {
      /** Read the process ID of one start. */
      function startedProcess({ pid }: ReturnType<typeof installation.starts>[number]) {
        return pid;
      }

      return installation.starts().map(startedProcess).filter(isRunning);
    }

    await expect
      .poll(survivors, {
        timeout: 10_000,
      })
      .toEqual([]);
  }

  /** Start and approve a run on the default Claude executor, then submit its prompt. */
  async function submitted(options: Options, host: GuidedHost, proposal: unknown) {
    const first = await start(host, proposal);

    const ready = await approve(options, first.ticket);

    return advanceUntil(host, ready.ticket, "observe");
  }

  /** Put the proposal of a run on a detached external checkout. */
  async function externalProposal(options: Options, base: string) {
    const path = join(dirname(options.directory), "linked");

    await git(options.directory, "worktree", "add", "--detach", path, base);

    return {
      ...launch(base, 2, runtimeDefault("claude")),
      externalPath: path,
    };
  }

  /** Ask for the external checkout as a second writer. */
  function competingWriter(
    host: GuidedHost,
    { base, externalPath }: Awaited<ReturnType<typeof externalProposal>>,
  ) {
    const request = {
      taskId: "TASK-a",
      executionId: "EXEC-two",
      ownership: "external",
      dirty: "preserve",
      base,
      path: externalPath,
      setup: [],
    };

    return database().runPromise(allocate(host.project, request, {}));
  }

  test(
    "finish a guided run on Claude without OpenCode",
    /** One start in the leased directory serves a run that was paused and resumed. */
    async function deliverOnClaude() {
      await withClaude(
        {},
        /** Start, approve, pause, resume and finish. */
        async function deliver(installation, service) {
          const { options } = service;

          const registration = standInExecutor(installation);

          const { base, host } = await claudeHost(options, registration);

          const proposal = launch(base, 2, runtimeDefault("claude"));

          const first = await start(host, proposal);

          const ready = await approve(options, first.ticket);

          const paused = await act(host, ready.ticket, "pause");

          const resumed = await act(host, paused.ticket, "resume");

          const observe = await advanceUntil(host, resumed.ticket, "observe");

          const held = await heldWork(host, observe);

          const done = await settle(host, observe);

          expectGuidedStage(done.progress._tag, "succeeded");

          expect(await claudeEffects(installation, service)).toEqual(oneStart);

          expect(installation.starts()).toMatchObject([
            {
              directory: await realpath(held.lease.path),
              prompt: proposal.plan,
            },
          ]);

          expect(done.definition.bindings).toMatchObject([
            {
              stage: "implement",
              contract: agentContract,
              adapter: "claude",
              origin: {
                _tag: "default",
                from: ["run:default.jsonc"],
              },
              settings: jsonDigest(registration.identity()),
            },
          ]);
        },
      );
    },
    60000,
  );

  test(
    "keep a waiting Claude run after the default changes to OpenCode",
    /** The edit selects the executor of new runs only. */
    async function editDefault() {
      await withClaude(
        {},
        /** Edit and reorder on a second client, then finish the old run there. */
        async function changeThenFinish(installation, service) {
          const { options } = service;

          const { base, host } = await claudeHost(
            options,
            standInExecutor(installation),
            openCodeExecutor(options),
          );

          const first = await start(host, launch(base, 2, runtimeDefault("claude")));

          await reconnect();

          const next = withExecutors(
            await operatorClient(options),
            openCodeExecutor(options),
            standInExecutor(installation),
          );

          const later = await start(next, {
            ...nextLaunch(base),
            snapshot: launch(base, 2, runtimeDefault("opencode")).snapshot,
          });

          const ready = await approve(options, first.ticket);

          const done = await settle(next, ready.ticket);

          expectGuidedStage(done.progress._tag, "succeeded");

          expect(done.definition.bindings).toEqual(first.definition.bindings);

          expect(later.definition.bindings).toMatchObject([
            {
              adapter: "opencode",
            },
          ]);

          expect(await claudeEffects(installation, service)).toEqual(oneStart);
        },
      );
    },
    60000,
  );

  test.each(["managed", "external"] as const)(
    "continue a held Claude session from another client on a %s worktree",
    /** The second client keeps the operation, session, lease, writer and binding. */
    async function switchClient(ownership) {
      await withClaude(
        {
          holds: true,
        },
        /** Submit on one client, reconnect, release and finish on another. */
        async function continueElsewhere(installation, service) {
          const { options } = service;

          const { base, host } = await claudeHost(options, standInExecutor(installation));

          const proposal =
            ownership === "external"
              ? await externalProposal(options, base)
              : launch(base, 2, runtimeDefault("claude"));

          const observe = await submitted(options, host, proposal);

          const held = await heldWork(host, observe);

          await awaitHeldSession(installation, held.session);

          await reconnect();

          const next = withExecutors(await operatorClient(options), standInExecutor(installation));

          const running = await step(next, observe);

          expect(await heldWork(next, running)).toEqual(held);

          installation.release();

          const done = await settle(next, running);

          expectGuidedStage(done.progress._tag, "succeeded");

          expect(await claudeEffects(installation, service)).toEqual(oneStart);

          // Success retires an external writer, so only a managed receipt stays to be compared.
          if (ownership === "managed") {
            expect(await writerReceipt(next, held.lease.path)).toBe(held.writer);
          }
        },
      );
    },
    60000,
  );

  test(
    "cancel a held Claude session and free its writer",
    /** The interrupt ends the process before the checkout takes another writer. */
    async function cancelHeld() {
      await withClaude(
        {
          holds: true,
        },
        /** Cancel on an external checkout, then ask for a second writer. */
        async function cancelThenAllocate(installation, service) {
          const { options } = service;

          const { base, host } = await claudeHost(options, standInExecutor(installation));

          const proposal = await externalProposal(options, base);

          const observe = await submitted(options, host, proposal);

          const held = await heldWork(host, observe);

          await awaitHeldSession(installation, held.session);

          const interrupted = await act(host, observe, "cancel");

          const done = await settle(host, interrupted.ticket);

          expectGuidedStage(interrupted.progress._tag, "interrupt");

          expectGuidedStage(done.progress._tag, "cancelled");

          await awaitEndedProcess(installation);

          await expect(competingWriter(host, proposal)).resolves.toBeDefined();

          expect(await claudeEffects(installation, service)).toEqual(oneStart);
        },
      );
    },
    60000,
  );

  test(
    "keep the lease while a Claude session ignores the interrupt",
    /** An unconfirmed cancellation leaves the run pending until the process ends. */
    async function cancelIgnored() {
      await withClaude(
        {
          holds: true,
          stops: false,
        },
        /** Cancel, confirm that the writer is still held, then release the session. */
        async function cancelThenRelease(installation, service) {
          const { options } = service;

          const { base, host } = await claudeHost(options, standInExecutor(installation));

          const proposal = await externalProposal(options, base);

          const observe = await submitted(options, host, proposal);

          const held = await heldWork(host, observe);

          await awaitHeldSession(installation, held.session);

          const interrupted = await act(host, observe, "cancel");

          const pending = await step(host, interrupted.ticket);

          // The step records its cancellation request and then waits for the runtime to stop.
          expectGuidedStage((await read(host, pending)).progress._tag, "draining");

          expect(await heldWork(host, pending)).toEqual(held);

          await expect(competingWriter(host, proposal)).rejects.toThrow();

          installation.release();

          const done = await settle(host, pending);

          expectGuidedStage(done.progress._tag, "cancelled");

          expect(await claudeEffects(installation, service)).toEqual(oneStart);
        },
      );
    },
    60000,
  );

  test(
    "keep the lease of a lost Claude process without a second start",
    /** A killed child leaves the outcome unknown, and no other executor may take over. */
    async function loseProcess() {
      await withClaude(
        {
          holds: true,
        },
        /** Kill the held child, then step again on both hosts. */
        async function killThenStep(installation, service) {
          const { options } = service;

          const { base, host } = await claudeHost(options, standInExecutor(installation));

          const observe = await submitted(options, host, launch(base, 2, runtimeDefault("claude")));

          const held = await heldWork(host, observe);

          await awaitHeldSession(installation, held.session);

          for (const { pid } of installation.starts()) {
            process.kill(pid, "SIGKILL");
          }

          await awaitEndedProcess(installation);

          const saved = await read(host, observe);

          for (const ticket of [observe, observe]) {
            await expectTicketRejection(step(host, ticket), {
              reason: "Uncertain",
            });
          }

          await expectSubstitutesBlocked(host, observe, [
            withExecutors(host, openCodeExecutor(options)),
          ]);

          expect(await read(host, observe)).toEqual(saved);

          expect(await heldWork(host, observe)).toEqual(held);

          expect(await claudeEffects(installation, service)).toEqual(oneStart);
        },
      );
    },
    60000,
  );

  test(
    "reattach a run without bindings to its OpenCode session beside the Claude store",
    /** A second registered executor must not move or repeat old work. */
    async function reattachLegacy() {
      await withClaude(
        {},
        /** Open the session with OpenCode only, then finish on a host with both executors. */
        async function finishOnBoth(installation, service) {
          const { options } = service;

          const { base, host } = await claudeHost(options, openCodeExecutor(options));

          const definition = legacyDefinition(
            launch(base),
            legacyRegistration(host.project, options),
          );

          const first = await database().runPromise(
            beginGuided(definition, host.authorize, host.authority),
          );

          const ready = await approve(options, first.ticket);

          const send = await advanceUntil(host, ready.ticket, "send");

          const held = await heldWork(host, send);

          await reconnect();

          const both = withExecutors(
            await operatorClient(options),
            openCodeExecutor(options),
            standInExecutor(installation),
          );

          const observe = await step(both, send);

          const attached = await heldWork(both, observe);

          const done = await settle(both, observe);

          expect(attached).toEqual(held);

          expectGuidedStage(done.progress._tag, "succeeded");

          expect(service.prompts()).toBe(1);

          expect(installation.starts()).toEqual([]);
        },
        "complete",
      );
    },
    60000,
  );

  test(
    "refuse a launch on Claude while its table is missing",
    /** The launch checks the store of its executor before it records a run. */
    async function launchWithoutTable() {
      await withClaude(
        {},
        /** Launch before and after the migration. */
        async function migrateThenLaunch(installation, { options }) {
          const { base, host } = await boundHost(options, standInExecutor(installation));

          const proposal = launch(base, 2, runtimeDefault("claude"));

          await expectRunRejection(start(host, proposal), {
            reason: "Invalid",
          });

          expect(await database().runPromise(storedLaunches)).toEqual([]);

          await database().runPromise(claudeStore.migrate);

          const first = await start(host, proposal);

          expect(first.definition.bindings).toMatchObject([
            {
              adapter: "claude",
            },
          ]);

          expect(installation.starts()).toEqual([]);
        },
      );
    },
    60000,
  );

  test(
    "refuse a step of a run without bindings while the Claude table is missing",
    /** Such a run reads every registered store, so the unmigrated one blocks until it exists. */
    async function stepWithoutTable() {
      await withClaude(
        {},
        /** Step the attached OpenCode run before and after the migration. */
        async function migrateThenFinish(installation, service) {
          const { options } = service;

          const { base, host } = await boundHost(options, openCodeExecutor(options));

          const both = withExecutors(
            host,
            openCodeExecutor(options),
            standInExecutor(installation),
          );

          const definition = legacyDefinition(
            launch(base),
            legacyRegistration(host.project, options),
          );

          const first = await database().runPromise(
            beginGuided(definition, host.authorize, host.authority),
          );

          const ready = await approve(options, first.ticket);

          const send = await advanceUntil(host, ready.ticket, "send");

          const saved = await read(host, send);

          // An unreadable store never counts as an empty one.
          await expectTicketRejection(step(both, send), {
            reason: "UnknownOutcome",
          });

          expect(await read(host, send)).toEqual(saved);

          expect(service.prompts()).toBe(0);

          await database().runPromise(claudeStore.migrate);

          const done = await settle(both, send);

          expectGuidedStage(done.progress._tag, "succeeded");

          expect(service.prompts()).toBe(1);

          expect(installation.starts()).toEqual([]);
        },
        "complete",
      );
    },
    60000,
  );

  /** Name the two choices that a worker without them cannot make. */
  const workerChoices = ["worker/effort", "worker/verified-model"];

  /** Register a simulated worker without the choices beside an executor that declares both. */
  async function workerHost(options: Options) {
    const worker = controlledRuntime();

    const capable = controlledRuntime();

    const declaring = capable.executor();

    const { base, host } = await boundHost(
      options,
      {
        ...worker.executor(),
        adapter: "orca-worker",
      },
      {
        ...declaring,
        support: {
          ...declaring.support,
          capabilities: [...declaring.support.capabilities, ...workerChoices],
        },
      },
    );

    return {
      base,
      // The policy grants both choices, so only the worker itself can lack them.
      host: granting(host, new Set(workerChoices)),
      worker,
      capable,
    };
  }

  /** Name the simulated worker and what the run needs from it. */
  function workerNeeding(needs: Parameters<typeof controlledNeeding>[0]): Layer {
    return {
      kind: "run",
      file: "needs.jsonc",
      config: {
        version: 1,
        runtime: {
          adapter: "orca-worker",
          ...needs,
        },
      },
    };
  }

  test(
    "record missing worker choices as gaps (controlled simulation)",
    /** Optional needs start the run on the named worker, never on the capable executor. */
    async function recordGaps() {
      await fixture(
        /** Start with both choices optional and read the binding. */
        async function startWithGaps({ options }) {
          const { base, host, capable } = await workerHost(options);

          const needs = workerNeeding({
            optionalCapabilities: workerChoices,
          });

          const first = await start(host, launch(base, 2, needs));

          expect(first.definition.bindings).toMatchObject([
            {
              adapter: "orca-worker",
              gaps: workerChoices,
            },
          ]);

          expect([capable.sessions(), capable.prompts()]).toEqual([0, 0]);
        },
      );
    },
    60000,
  );

  test.each(["worker/effort", "worker/verified-model"])(
    "refuse a worker without the required %s (controlled simulation)",
    /** A required choice blocks the launch before a row, a session or a prompt. */
    async function refuseRequiredChoice(name) {
      await fixture(
        /** Offer the launch and count the effects of both executors. */
        async function launchRefused({ options }) {
          const { base, host, worker, capable } = await workerHost(options);

          const needs = workerNeeding({
            requiredCapabilities: [name],
          });

          await expectRunRejection(start(host, launch(base, 2, needs)), {
            reason: "Invalid",
          });

          expect(await database().runPromise(storedLaunches)).toEqual([]);

          expect([
            worker.sessions(),
            worker.prompts(),
            capable.sessions(),
            capable.prompts(),
          ]).toEqual([0, 0, 0, 0]);
        },
      );
    },
    60000,
  );
}

/** Check which adapter a run records, keeps and recovers through. */
function adapterBinding({
  database,
  reconnect,
  migrateDatabase,
  read,
  step,
  act,
  approve,
  settle,
  denials,
}: GuidedContext) {
  const { boundHost, start, advanceUntil, expectSubstitutesBlocked, writerReceipt, heldWork } =
    hostSteps({
      database,
      migrateDatabase,
      read,
      step,
    });

  /** Count controlled and OpenCode effects together, so a substitute cannot hide. */
  async function countEffects(controlled: ReturnType<typeof controlledRuntime>, service: Service) {
    const operations = await database().runPromise(openCodeOperations);

    return {
      sessions: controlled.sessions(),
      prompts: controlled.prompts(),
      openCodeOperations: operations.length,
      openCodeCalls: service.calls(),
    };
  }

  /** The external counters match the permitted effects. */
  function expectEffects(observed: typeof noEffects, expected: typeof noEffects) {
    expect(observed).toEqual(expected);
  }

  /** The run records exactly the expected bindings. */
  function expectBindings(observed: unknown, expected: object[]) {
    expect(observed).toMatchObject(expected);
  }

  /** The stored value is unchanged. */
  function expectUnchanged(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  /** Fingerprint the registration that the run should have recorded. */
  function fingerprint(host: GuidedHost, adapter: string) {
    const registrations = [...host.executors.entries.values()];

    /** Select the registration with the recorded name. */
    function isRecorded(entry: Registration<Executor>) {
      return entry.adapter === adapter;
    }

    return jsonDigest(registrations.find(isRecorded)?.identity());
  }

  /** Fingerprint a sample tool from its contract and its service identity. */
  function toolFingerprint(adapter: string) {
    const { id, version, capability } = countedDigest(builtinDigest).registration.implementation;

    return jsonDigest([id, version, capability, adapter]);
  }

  test(
    "finish a guided run on a controlled executor without OpenCode",
    /** The registered executor serves every runtime step of an unchanged guided route. */
    async function replaceExecutor() {
      await fixture(
        /** Prepare, approve, resume and complete using only the controlled executor. */
        async function deliverOnControlled(service) {
          const { options } = service;

          const controlled = controlledRuntime();

          const { base, host } = await boundHost(options, controlled.executor());

          const first = await start(host, launch(base, 2, runtimeDefault("controlled")));

          const ready = await approve(options, first.ticket);

          const paused = await act(host, ready.ticket, "pause");

          const resumed = await act(host, paused.ticket, "resume");

          const done = await settle(host, resumed.ticket);

          expectGuidedStage(done.progress._tag, "succeeded");

          expectEffects(await countEffects(controlled, service), oneDispatch);
        },
      );
    },
    60000,
  );

  for (const { source, adapter, origin, layers } of selections) {
    test(
      `record the adapter chosen by ${source}`,
      /** The run saves its choice, origin and target before any external effect. */
      async function recordChoice() {
        await fixture(
          /** Start one run and compare its saved binding with the registration. */
          async function inspectBinding(service) {
            const { options } = service;

            const controlled = controlledRuntime();

            const entries = [openCodeExecutor(options), controlled.executor()] as const;

            const { base, host } = await boundHost(options, ...entries);

            const first = await start(host, launch(base, 2, ...layers(base)));

            expectBindings(first.definition.bindings, [
              {
                stage: "implement",
                contract: agentContract,
                adapter,
                origin,
                settings: fingerprint(host, adapter),
              },
            ]);

            expectEffects(await countEffects(controlled, service), noEffects);
          },
        );
      },
      60000,
    );
  }

  test(
    "refuse an unusable adapter before any run, worktree or session",
    /** Unknown and incompatible choices fail closed, and only the agent stage accepts a choice. */
    async function refuseUnusableChoice() {
      await fixture(
        /** Offer each refused launch and verify that nothing was created. */
        async function launchRefused(service) {
          const { options } = service;

          const controlled = controlledRuntime();

          const entries = [openCodeExecutor(options), controlled.executor()] as const;

          const { base, host } = await boundHost(options, ...entries);

          const outdated = withExecutors(host, openCodeExecutor(options), {
            ...controlled.executor(),
            contract: {
              ...agentContract,
              version: "2",
            },
          });

          const worktrees = await git(options.directory, "worktree", "list", "--porcelain");

          for (const [target, layer] of [
            [host, stageAdapter(base, "implement", "missing")],
            [host, runtimeDefault("missing")],
            [outdated, stageAdapter(base, "implement", "controlled")],
            [outdated, runtimeDefault("controlled")],
          ] as const) {
            await expectRunRejection(start(target, launch(base, 2, layer)), {
              reason: "Invalid",
            });
          }

          for (const id of ["plan", "approve", "review"]) {
            const proposal = launch(base, 2, stageAdapter(base, id, "controlled"));

            await expectRejectedKey(start(host, proposal), "adapter");
          }

          expectUnchanged(await database().runPromise(storedLaunches), []);

          expectUnchanged((await database().runPromise(receipts)).journal, []);

          expectUnchanged(
            await git(options.directory, "worktree", "list", "--porcelain"),
            worktrees,
          );

          expectEffects(await countEffects(controlled, service), noEffects);
        },
      );
    },
    60000,
  );

  test(
    "refuse a launch whose executor store is unusable before any run, worktree or session",
    /** Only the selected adapter's store is checked, and it is checked before anything is recorded. */
    async function refuseUnusableStore() {
      await fixture(
        /** Outdate the OpenCode ledger, then launch on each executor of the same host. */
        async function launchOnOutdatedLedger(service) {
          const { options } = service;

          const controlled = controlledRuntime();

          const entries = [openCodeExecutor(options), controlled.executor()] as const;

          const { base, host } = await boundHost(options, ...entries);

          await database().runPromise(outdateLedger);

          const worktrees = await git(options.directory, "worktree", "list", "--porcelain");

          await expectRunRejection(start(host, launch(base)), {
            reason: "Invalid",
          });

          expectUnchanged(await database().runPromise(storedLaunches), []);

          expectUnchanged((await database().runPromise(receipts)).journal, []);

          expectUnchanged(
            await git(options.directory, "worktree", "list", "--porcelain"),
            worktrees,
          );

          expectEffects(await countEffects(controlled, service), noEffects);

          const passed = await start(host, launch(base, 2, runtimeDefault("controlled")));

          expectGuidedStage(passed.progress._tag, "waiting");
        },
      );
    },
    60000,
  );

  test(
    "keep the operation, session and lease when another client continues the run",
    /** Success retains a managed lease, so its writer receipt is compared after completion too. */
    async function switchClient() {
      await fixture(
        /** Attach a session on one client, reconnect, and finish the same ticket on another. */
        async function continueOnSecondClient(service) {
          const { options } = service;

          const controlled = controlledRuntime();

          const entries = [openCodeExecutor(options), controlled.executor()] as const;

          const { base, host } = await boundHost(options, ...entries);

          const first = await start(host, launch(base, 2, runtimeDefault("controlled")));

          const ready = await approve(options, first.ticket);

          const send = await advanceUntil(host, ready.ticket, "send");

          const held = await heldWork(host, send);

          const saved = await database().runPromise(storedLaunches);

          expectEffects(await countEffects(controlled, service), attachedOnly);

          await reconnect();

          const reversed = [controlled.executor(), openCodeExecutor(options)] as const;

          const next = withExecutors(await operatorClient(options), ...reversed);

          // Only launch settings name a default executor, and they cannot rebind a saved run.
          await expectRunRejection(start(next, launch(base, 2, runtimeDefault("opencode"))), {
            reason: "Stale",
          });

          expectUnchanged(await heldWork(next, send), held);

          // The controlled runtime completes only an operation whose prompt it accepted.
          const capture = await advanceUntil(next, send, "capture");

          expectUnchanged(await heldWork(next, capture), held);

          const done = await settle(next, capture);

          expectGuidedStage(done.progress._tag, "succeeded");

          expectUnchanged(await writerReceipt(next, held.lease.path), held.writer);

          expectUnchanged(await database().runPromise(storedLaunches), saved);

          expectEffects(await countEffects(controlled, service), oneDispatch);
        },
      );
    },
    60000,
  );

  /** Decoding names the rejected key. */
  async function expectRejectedKey(observed: Promise<Run>, key: string) {
    await expect(observed).rejects.toThrow(key);
  }

  test(
    "return the original run for a repeated pre-upgrade start",
    /** A start receipt replayed after the upgrade must not turn stale or rewrite its run. */
    async function replayLegacyStart() {
      await fixture(
        /** Store a run without bindings, then submit the same proposal through the host. */
        async function repeatLegacyStart({ options }) {
          const { base, host } = await boundHost(options, openCodeExecutor(options));

          const registration = legacyRegistration(host.project, options);

          const definition = legacyDefinition(launch(base), registration);

          const original = await database().runPromise(
            beginGuided(definition, host.authorize, host.authority),
          );

          const bytes = JSON.stringify(definition);

          const repeated = await start(host, launch(base));

          expectUnchanged(repeated, original);

          expectUnchanged(await database().runPromise(storedLaunches), [
            {
              definition: bytes,
              digest: sha256(bytes),
            },
          ]);
        },
      );
    },
    60000,
  );

  test(
    "block a removed or retargeted adapter without a substitute",
    /** The saved binding blocks both before allocation and before dispatch. */
    async function blockWithdrawnAdapter() {
      await fixture(
        /** Withdraw the adapter at two phases, then finish on the original registration. */
        async function withdrawAdapter(service) {
          const { options } = service;

          const controlled = controlledRuntime();

          const entries = [openCodeExecutor(options), controlled.executor()] as const;

          const { base, host } = await boundHost(options, ...entries);

          const moved = controlled.executor({
            endpoint: "controlled://moved",
          });

          const substitutes = [
            withService(host, options),
            withExecutors(host, openCodeExecutor(options), moved),
          ];

          const first = await start(host, launch(base, 2, runtimeDefault("controlled")));

          const ready = await approve(options, first.ticket);

          await expectSubstitutesBlocked(host, ready.ticket, substitutes);

          expectEffects(await countEffects(controlled, service), noEffects);

          const send = await advanceUntil(host, ready.ticket, "send");

          await expectSubstitutesBlocked(host, send, substitutes);

          expectEffects(await countEffects(controlled, service), attachedOnly);

          const done = await settle(host, send);

          expectGuidedStage(done.progress._tag, "succeeded");

          expectEffects(await countEffects(controlled, service), oneDispatch);
        },
      );
    },
    60000,
  );

  test(
    "keep a waiting run on its binding after the default is removed",
    /** Edited settings select for new runs only; the waiting run never consults them again. */
    async function editWhileWaiting() {
      await fixture(
        /** Start a second run without the default, then complete the first. */
        async function removeDefault(service) {
          const { options } = service;

          const controlled = controlledRuntime();

          const entries = [openCodeExecutor(options), controlled.executor()] as const;

          const { base, host } = await boundHost(options, ...entries);

          const first = await start(host, launch(base, 2, runtimeDefault("controlled")));

          const next = await start(host, nextLaunch(base));

          expectBindings(next.definition.bindings, [
            {
              adapter: "opencode",
              origin: {
                _tag: "legacy",
              },
            },
          ]);

          const ready = await approve(options, first.ticket);

          const done = await settle(host, ready.ticket);

          expectGuidedStage(done.progress._tag, "succeeded");

          expectUnchanged(done.definition.bindings, first.definition.bindings);

          expectEffects(await countEffects(controlled, service), oneDispatch);
        },
      );
    },
    60000,
  );

  for (const { lost, before, saved } of [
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
  ] as const) {
    test(
      `resolve a lost ${lost} reply through the saved adapter`,
      /** The recorded intent is looked up, never repeated. */
      async function recoverLostReply() {
        await fixture(
          /** Lose one reply, then finish the run and count its effects. */
          async function recoverThroughBinding(service) {
            const { options } = service;

            const controlled = controlledRuntime();

            const faulty = controlled.executor({
              lose: lost,
            });

            const entries = [openCodeExecutor(options), faulty] as const;

            const { base, host } = await boundHost(options, ...entries);

            const first = await start(host, launch(base, 2, runtimeDefault("controlled")));

            const ready = await approve(options, first.ticket);

            const pending = await advanceUntil(host, ready.ticket, before);

            await expectTicketRejection(step(host, pending), {
              reason: "UnknownOutcome",
            });

            const recorded = await read(host, pending);

            expectGuidedStage(recorded.progress._tag, saved);

            const done = await settle(host, recorded.ticket);

            expectGuidedStage(done.progress._tag, "succeeded");

            expectEffects(await countEffects(controlled, service), oneDispatch);
          },
        );
      },
      60000,
    );
  }

  /** Trust one controlled executor on a host that grants both needs and session preparation. */
  async function grantedHost(options: Options, faults: ExecutorFaults) {
    const controlled = controlledRuntime();

    const { base, host } = await boundHost(options, controlled.executor(faults));

    const grants = new Set(["usage", usageReportName, "prepareSession"]);

    return {
      base,
      controlled,
      grants,
      host: granting(host, grants),
    };
  }

  /** Start and approve a run with these needs, stopping before any allocation. */
  async function approvedRun(options: Options, host: GuidedHost, base: string, needs: Layer) {
    const first = await start(host, launch(base, 2, needs));

    return approve(options, first.ticket);
  }

  test(
    "finish a run whose requirement only a session can prove",
    /** Permitted isolated preparation opens the session that then proves the requirement. */
    async function proveThroughSession() {
      await fixture(
        /** Run to completion with one session and one prompt. */
        async function finishProvenRun(service) {
          const { options } = service;

          const { base, controlled, host } = await grantedHost(options, {
            unverified: ["usage"],
          });

          const ready = await approvedRun(options, host, base, needsUsage);

          const done = await settle(host, ready.ticket);

          expectGuidedStage(done.progress._tag, "succeeded");

          expectEffects(await countEffects(controlled, service), oneDispatch);
        },
      );
    },
    60000,
  );

  test(
    "refuse an unpermitted preparation before any worktree",
    /** Without the grant, the unproven requirement blocks the run ahead of allocation. */
    async function refuseUnpermittedPreparation() {
      await fixture(
        /** Step a ready run that may not prepare a session. */
        async function stepWithoutGrant(service) {
          const { options } = service;

          const { base, controlled, grants, host } = await grantedHost(options, {
            unverified: ["usage"],
          });

          grants.delete("prepareSession");

          const ready = await approvedRun(options, host, base, needsUsage);

          const worktrees = await git(options.directory, "worktree", "list", "--porcelain");

          await expectTicketRejection(step(host, ready.ticket), {
            reason: "Denied",
          });

          expectGuidedStage((await read(host, ready.ticket)).progress._tag, "ready");

          expectUnchanged(
            await git(options.directory, "worktree", "list", "--porcelain"),
            worktrees,
          );

          expectEffects(await countEffects(controlled, service), noEffects);
        },
      );
    },
    60000,
  );

  test(
    "open no session after the preparation grant is revoked",
    /** A withdrawn grant leaves the saved run and lease alone until it returns. */
    async function revokeBeforeSession() {
      await fixture(
        /** Revoke at the open step, then restore the grant and finish. */
        async function revokeAndRestore(service) {
          const { options } = service;

          const { base, controlled, grants, host } = await grantedHost(options, {
            unverified: ["usage"],
          });

          const ready = await approvedRun(options, host, base, needsUsage);

          const open = await advanceUntil(host, ready.ticket, "open");

          grants.delete("prepareSession");

          const saved = await read(host, open);

          await expectTicketRejection(step(host, open), {
            reason: "Denied",
          });

          expectUnchanged(await read(host, open), saved);

          expectEffects(await countEffects(controlled, service), noEffects);

          grants.add("prepareSession");

          const done = await settle(host, open);

          expectGuidedStage(done.progress._tag, "succeeded");

          expectEffects(await countEffects(controlled, service), oneDispatch);
        },
      );
    },
    60000,
  );

  test(
    "send nothing when an optional grant is revoked while the submission is claimed",
    /** The prompt was negotiated with the grant, so its claim must not outlive that grant. */
    async function revokeAtClaim() {
      await fixture(
        /** Withdraw the grant between negotiation and claim, then finish without it. */
        async function revokeThenDeliver(service) {
          const { options } = service;

          const controlled = controlledRuntime();

          const changes: (() => void)[] = [];

          const extended = controlled.executor({
            extension: true,
          });

          const { base, host } = await boundHost(options, changingAtClaim(extended, changes));

          const granted = revocable(host, usageReportName);

          const needs = controlledNeeding({
            optionalCapabilities: [usageReportName],
          });

          const ready = await approvedRun(options, granted.host, base, needs);

          const send = await advanceUntil(granted.host, ready.ticket, "send");

          changes.push(granted.withdraw);

          await expectTicketRejection(step(granted.host, send), {
            _tag: "RuntimeFailure",
            reason: "Denied",
          });

          expectEffects(await countEffects(controlled, service), attachedOnly);

          expectGuidedStage((await read(granted.host, send)).progress._tag, "send");

          expectDenialRows(await database().runPromise(denials), [
            {
              event: "retry",
              reason: "stale",
            },
          ]);

          const done = await settle(granted.host, send);

          expectGuidedStage(done.progress._tag, "succeeded");

          expectEffects(await countEffects(controlled, service), oneDispatch);

          expectReportEnabled(controlled.enabled(), [false]);
        },
      );
    },
    60000,
  );

  test(
    "open no session when the preparation grant is revoked during the probe",
    /** The probe can take long enough for the grant that admitted it to disappear. */
    async function revokeDuringProbe() {
      await fixture(
        /** Withdraw the grant while the open step probes, then restore it and finish. */
        async function revokeThenRestore(service) {
          const { options } = service;

          const controlled = controlledRuntime();

          const changes: (() => void)[] = [];

          const unproven = controlled.executor({
            unverified: ["usage"],
          });

          const { base, host } = await boundHost(options, changingAtProbe(unproven, changes));

          const granted = revocable(granting(host, new Set(["usage"])), "prepareSession");

          const ready = await approvedRun(options, granted.host, base, needsUsage);

          const open = await advanceUntil(granted.host, ready.ticket, "open");

          const saved = await read(granted.host, open);

          changes.push(granted.withdraw);

          await expectTicketRejection(step(granted.host, open), {
            reason: "Denied",
          });

          expectUnchanged(await read(granted.host, open), saved);

          expectEffects(await countEffects(controlled, service), noEffects);

          granted.restore();

          const done = await settle(granted.host, open);

          expectGuidedStage(done.progress._tag, "succeeded");

          expectEffects(await countEffects(controlled, service), oneDispatch);
        },
      );
    },
    60000,
  );

  test(
    "send nothing while the session has not proven the requirement",
    /** Admission to a session is not readiness to send. */
    async function withholdUnprovenPrompt() {
      await fixture(
        /** Reach the send step and repeat it against a session that proves nothing. */
        async function repeatUnprovenSend(service) {
          const { options } = service;

          const { base, controlled, host } = await grantedHost(options, {
            unverified: ["usage"],
            proves: false,
          });

          const ready = await approvedRun(options, host, base, needsUsage);

          const send = await advanceUntil(host, ready.ticket, "send");

          await expectTicketRejection(step(host, send), {
            reason: "Denied",
          });

          await expectTicketRejection(step(host, send), {
            reason: "Denied",
          });

          expectEffects(await countEffects(controlled, service), attachedOnly);
        },
      );
    },
    60000,
  );

  test.each([
    {
      need: "a requirement that only unsafe preparation could prove",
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
    "refuse $need at launch",
    /** A requirement that can never be proven creates nothing. */
    async function refuseUnprovableNeed({ name, faults }) {
      await fixture(
        /** Offer the launch and verify that no record, worktree or effect exists. */
        async function launchUnprovable(service) {
          const { options } = service;

          const { base, controlled, host } = await grantedHost(options, faults);

          const worktrees = await git(options.directory, "worktree", "list", "--porcelain");

          const needs = controlledNeeding({
            requiredCapabilities: [name],
          });

          await expectRunRejection(start(host, launch(base, 2, needs)), {
            reason: "Invalid",
          });

          expectUnchanged(await database().runPromise(storedLaunches), []);

          expectUnchanged((await database().runPromise(receipts)).journal, []);

          expectUnchanged(
            await git(options.directory, "worktree", "list", "--porcelain"),
            worktrees,
          );

          expectEffects(await countEffects(controlled, service), noEffects);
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
    "finish a run with an optional extension when the adapter $adapter",
    /** An optional extension never blocks, and is enabled only when supplied and granted. */
    async function useOptionalExtension({ faults, granted, gaps, delivered }) {
      await fixture(
        /** Finish the run and compare its gaps with what the prompt enabled. */
        async function finishWithOptionalNeed(service) {
          const { options } = service;

          const { base, controlled, grants, host } = await grantedHost(options, faults);

          if (!granted) {
            grants.delete(usageReportName);
          }

          const needs = controlledNeeding({
            optionalCapabilities: [usageReportName],
          });

          const ready = await approvedRun(options, host, base, needs);

          const done = await settle(host, ready.ticket);

          expectGuidedStage(done.progress._tag, "succeeded");

          expectBindings(done.definition.bindings, [
            {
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

  test.each([
    {
      pair: "OpenCode with builtin-digest from the host default",
      executor: "opencode",
      executorOrigin: {
        _tag: "legacy",
      },
      tool: "builtin-digest",
      toolOrigin: {
        _tag: "default",
        from: ["host:operations"],
      },
      /** Name no adapter in the settings. */
      layers: () => [],
    },
    {
      pair: "OpenCode with webcrypto-digest from the test stage",
      executor: "opencode",
      executorOrigin: {
        _tag: "legacy",
      },
      tool: "webcrypto-digest",
      toolOrigin: testStageOrigin,
      /** Name the tool on the test stage only. */
      layers: (base: string) => [stageAdapter(base, "test", "webcrypto-digest")],
    },
    {
      pair: "the controlled runtime with webcrypto-digest",
      executor: "controlled",
      executorOrigin: {
        _tag: "default",
        from: ["run:default.jsonc"],
      },
      tool: "webcrypto-digest",
      toolOrigin: testStageOrigin,
      /** Name the executor by default and the tool on the test stage. */
      layers: (base: string) => [
        runtimeDefault("controlled"),
        stageAdapter(base, "test", "webcrypto-digest"),
      ],
    },
  ])(
    "bind and call the tool beside its executor: $pair",
    /** The run records both choices, and only the chosen implementation answers the check. */
    async function callBoundOperation(row) {
      await fixture(
        /** Deliver a run whose check calls the sample operation once. */
        async function deliverWithTool(service) {
          const { options } = service;

          const controlled = controlledRuntime();

          const digest = digestPair();

          const entries = [openCodeExecutor(options), controlled.executor()] as const;

          const { base, host } = await boundHost(options, ...entries);

          const results: unknown[] = [];

          const operated = digesting(
            withOperations(host, digest.entries, "builtin-digest"),
            results,
          );

          const first = await start(operated, launch(base, 2, ...row.layers(base)));

          expectBindings(first.definition.bindings, [
            {
              stage: "implement",
              contract: agentContract,
              adapter: row.executor,
              origin: row.executorOrigin,
              settings: fingerprint(host, row.executor),
            },
            {
              stage: "test",
              contract: digestContract,
              adapter: row.tool,
              origin: row.toolOrigin,
              settings: toolFingerprint(row.tool),
            },
          ]);

          const ready = await approve(options, first.ticket);

          const done = await settle(operated, ready.ticket);

          expectGuidedStage(done.progress._tag, "succeeded");

          expectUnchanged(results, [digestOutput]);

          expectUnchanged(digest.calls, {
            "builtin-digest": [],
            "webcrypto-digest": [],
            [row.tool]: ["reply"],
          });
        },
        "complete",
      );
    },
    60000,
  );

  test(
    "refuse an unusable tool before any run, worktree or session",
    /** A host with operations must be able to bind one, and a host without them accepts no name. */
    async function refuseUnusableOperation() {
      await fixture(
        /** Offer each refused launch and verify that nothing was created. */
        async function launchRefused(service) {
          const { options } = service;

          const controlled = controlledRuntime();

          const digest = digestPair();

          const entries = [openCodeExecutor(options), controlled.executor()] as const;

          const { base, host } = await boundHost(options, ...entries);

          const outdated = {
            ...digest.builtin,
            contract: {
              ...digestContract,
              version: "2",
            },
          };

          const impure = {
            ...digest.builtin,
            implementation: {
              ...digest.builtin.implementation,
              cache: "never" as const,
            },
          };

          const operated = withOperations(host, digest.entries);

          const worktrees = await git(options.directory, "worktree", "list", "--porcelain");

          for (const [target, layers] of [
            [host, [stageAdapter(base, "test", "builtin-digest")]],
            [operated, []],
            [operated, [stageAdapter(base, "test", "missing")]],
            [withOperations(host, digest.entries, "missing"), []],
            [withOperations(host, [outdated], "builtin-digest"), []],
            [withOperations(host, [impure], "builtin-digest"), []],
          ] as const) {
            await expectRunRejection(start(target, launch(base, 2, ...layers)), {
              reason: "Invalid",
            });
          }

          expectUnchanged(await database().runPromise(storedLaunches), []);

          expectUnchanged((await database().runPromise(receipts)).journal, []);

          expectUnchanged(
            await git(options.directory, "worktree", "list", "--porcelain"),
            worktrees,
          );

          expectEffects(await countEffects(controlled, service), noEffects);
        },
      );
    },
    60000,
  );

  test(
    "block a removed or changed tool before allocation and before the check",
    /** The saved binding blocks with no worktree at ready and no checking phase at verify. */
    async function blockWithdrawnTool() {
      await fixture(
        /** Withdraw the tool at two phases, then finish on the original registration. */
        async function withdrawTool(service) {
          const { options } = service;

          const controlled = controlledRuntime();

          const digest = digestPair();

          const { base, host } = await boundHost(options, controlled.executor());

          const results: unknown[] = [];

          const operated = digesting(
            withOperations(host, digest.entries, "builtin-digest"),
            results,
          );

          const substitutes = [
            host,
            withOperations(host, [digest.webcrypto], "webcrypto-digest"),
            withOperations(host, [movedTool(digest.builtin), digest.webcrypto]),
            withOperations(host, [repurposedTool(digest.builtin), digest.webcrypto]),
          ];

          const first = await start(operated, launch(base, 2, runtimeDefault("controlled")));

          const ready = await approve(options, first.ticket);

          const worktrees = await git(options.directory, "worktree", "list", "--porcelain");

          await expectSubstitutesBlocked(operated, ready.ticket, substitutes);

          expectUnchanged(
            await git(options.directory, "worktree", "list", "--porcelain"),
            worktrees,
          );

          expectEffects(await countEffects(controlled, service), noEffects);

          const verify = await advanceUntil(operated, ready.ticket, "verify");

          await expectSubstitutesBlocked(operated, verify, substitutes);

          expectUnchanged(digest.calls["builtin-digest"], []);

          const done = await settle(operated, verify);

          expectGuidedStage(done.progress._tag, "succeeded");

          expectUnchanged(results, [digestOutput]);
        },
      );
    },
    60000,
  );

  test.each([
    {
      phase: "ready",
      effects: noEffects,
    },
    {
      phase: "send",
      effects: attachedOnly,
    },
  ] as const)(
    "record a revoked approval at $phase although the tool was removed too",
    /** A missing tool must not hide that the approval no longer holds. */
    async function recordRevocationBesideDrift({ phase, effects }) {
      await fixture(
        /** Remove the tool and reassign the approver together, then step once. */
        async function revokeWithoutTool(service) {
          const { options } = service;

          const controlled = controlledRuntime();

          const digest = digestPair();

          const { base, host } = await boundHost(options, controlled.executor());

          const operated = withOperations(host, digest.entries, "builtin-digest");

          const first = await start(operated, launch(base, 2, runtimeDefault("controlled")));

          const ready = await approve(options, first.ticket);

          const pending = await advanceUntil(operated, ready.ticket, phase);

          const worktrees = await git(options.directory, "worktree", "list", "--porcelain");

          // The bare host has no operations, so the saved tool is gone as well.
          await expectTicketRejection(step(reassigned(host), pending), {
            reason: "Denied",
          });

          expectUnchanged(await database().runPromise(approvalStatuses), [
            {
              status: "revoked",
            },
          ]);

          expectUnchanged(
            await git(options.directory, "worktree", "list", "--porcelain"),
            worktrees,
          );

          expectEffects(await countEffects(controlled, service), effects);
        },
      );
    },
    60000,
  );

  test(
    "end a cancelled run whose tool was removed",
    /** Stopping starts no check, so a missing tool must not keep the session from ending. */
    async function cancelWithoutTool() {
      await fixture(
        /** Cancel during observation and settle on a host without operations. */
        async function settleWithoutTool(service) {
          const { options } = service;

          const controlled = controlledRuntime();

          const digest = digestPair();

          const { base, host } = await boundHost(options, controlled.executor());

          const operated = withOperations(host, digest.entries, "builtin-digest");

          const first = await start(operated, launch(base, 2, runtimeDefault("controlled")));

          const ready = await approve(options, first.ticket);

          const observe = await advanceUntil(operated, ready.ticket, "observe");

          // The bare host has no operations, so the saved tool is gone.
          const requested = await act(host, observe, "cancel");

          const done = await settle(host, requested.ticket);

          expectGuidedStage(done.progress._tag, "cancelled");

          expectUnchanged(digest.calls["builtin-digest"], []);

          expectEffects(await countEffects(controlled, service), oneDispatch);
        },
      );
    },
    60000,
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
      reason: "Deadline",
      reached: [],
    },
    {
      failure: "the implementation fails",
      script: ["failure"],
      answers: [],
      stall: false,
      reason: "Execution",
      reached: ["failure"],
    },
  ] as const)(
    "reject the operation with a tool failure when $failure",
    /** Tessera enforces the tool's limits, and a check that handles the failure still finishes. */
    async function rejectFailedOperation({ script, answers, stall, reason, reached }) {
      await fixture(
        /** Deliver a run whose check catches the rejected operation. */
        async function handleRejection(service) {
          const { options } = service;

          const controlled = controlledRuntime();

          const digest = countedDigest(builtinDigest, [...script]);

          const offered = stall ? unanswering(digest.registration) : digest.registration;

          const { base, host } = await boundHost(options, controlled.executor());

          const results: unknown[] = [];

          const operated = digesting(
            withOperations(host, [offered], "builtin-digest", [...answers]),
            results,
            handled,
          );

          const first = await start(operated, launch(base, 2, runtimeDefault("controlled")));

          const ready = await approve(options, first.ticket);

          const done = await settle(operated, ready.ticket);

          expectGuidedStage(done.progress._tag, "succeeded");

          expectRefusal(results, reason);

          expectUnchanged(digest.calls, reached);
        },
      );
    },
    60000,
  );

  test(
    "stay checking after an unhandled lost reply without a second call",
    /** The existing rule for a failed check also covers the operation it called. */
    async function keepLostOperation() {
      await fixture(
        /** Lose the reply, then repeat the step. */
        async function loseOperationReply(service) {
          const { options } = service;

          const controlled = controlledRuntime();

          const digest = countedDigest(builtinDigest, ["lost"]);

          const { base, host } = await boundHost(options, controlled.executor());

          const operated = digesting(
            withOperations(host, [digest.registration], "builtin-digest"),
            [],
          );

          const first = await start(operated, launch(base, 2, runtimeDefault("controlled")));

          const ready = await approve(options, first.ticket);

          const verify = await advanceUntil(operated, ready.ticket, "verify");

          await expectTicketRejection(step(operated, verify), {
            reason: "Uncertain",
          });

          const checking = await read(operated, verify);

          expectGuidedStage(checking.progress._tag, "checking");

          await expectTicketRejection(step(operated, checking.ticket), {
            reason: "Uncertain",
          });

          expectUnchanged(await read(operated, checking.ticket), checking);

          expectUnchanged(digest.calls, ["lost"]);
        },
      );
    },
    60000,
  );

  test(
    "keep a waiting run on its tool after the host default changes",
    /** The edited default selects for new runs only. */
    async function editToolDefault() {
      await fixture(
        /** Start a second run on the edited host, then complete the first there. */
        async function changeDefault(service) {
          const { options } = service;

          const controlled = controlledRuntime();

          const digest = digestPair();

          const entries = [openCodeExecutor(options), controlled.executor()] as const;

          const { base, host } = await boundHost(options, ...entries);

          const original = withOperations(host, digest.entries, "builtin-digest");

          const results: unknown[] = [];

          const edited = digesting(
            withOperations(host, digest.entries, "webcrypto-digest"),
            results,
          );

          const first = await start(original, launch(base, 2, runtimeDefault("controlled")));

          const next = await start(edited, nextLaunch(base));

          expectBindings(next.definition.bindings, [
            {
              adapter: "opencode",
            },
            {
              adapter: "webcrypto-digest",
            },
          ]);

          const ready = await approve(options, first.ticket);

          const done = await settle(edited, ready.ticket);

          expectGuidedStage(done.progress._tag, "succeeded");

          expectUnchanged(done.definition.bindings, first.definition.bindings);

          expectUnchanged(digest.calls, {
            "builtin-digest": ["reply"],
            "webcrypto-digest": [],
          });
        },
      );
    },
    60000,
  );

  test(
    "give no operation to a run saved without a tool binding",
    /** A host that gains operations cannot add a choice to an existing run. */
    async function withholdLaterOperation() {
      await fixture(
        /** Launch without operations, then deliver on a host that has them. */
        async function gainOperations(service) {
          const { options } = service;

          const controlled = controlledRuntime();

          const digest = digestPair();

          const { base, host } = await boundHost(options, controlled.executor());

          const first = await start(host, launch(base, 2, runtimeDefault("controlled")));

          const ready = await approve(options, first.ticket);

          const results: unknown[] = [];

          const operated = digesting(
            withOperations(host, digest.entries, "builtin-digest"),
            results,
          );

          const done = await settle(operated, ready.ticket);

          expectGuidedStage(done.progress._tag, "succeeded");

          expectBindings(done.definition.bindings, [
            {
              stage: "implement",
            },
          ]);

          expectUnchanged(results, [undefined]);
        },
      );
    },
    60000,
  );
}

/** Read what a start stores: launches, executions, command receipts, journal events and steps. */
const startState = Effect.gen(
  /** Collect the rows that a repeated start must leave as they are. */
  function* collectStartState() {
    const sql = yield* SqlClient.SqlClient;

    const launches = yield* storedLaunches;

    const executions =
      yield* sql`select execution_id from tessera_executions order by execution_id`;

    const commands =
      yield* sql`select command,request_id from tessera_receipts order by request_id`;

    const steps = yield* sql`select run_id,cursor from tessera_guided_steps order by run_id,cursor`;

    const { journal } = yield* receipts;

    return {
      launches,
      executions,
      commands,
      journal,
      steps,
    };
  },
);

/** Freeze a proposal that runs on the controlled executor. */
function controlledProposal(base: string, maxAttempts = 2) {
  return launch(base, maxAttempts, runtimeDefault("controlled"));
}

/** Keep the inputs of a proposal under its own request, run and execution. */
function underNewRequest<Proposal extends ReturnType<typeof launch>>(
  proposal: Proposal,
  name: string,
) {
  return {
    ...proposal,
    command: {
      ...proposal.command,
      runId: `RUN-${name}`,
      requestId: `REQUEST-${name}`,
      executionId: `EXEC-${name}`,
    },
  };
}

/** Count the sessions and prompts in the ledger of the controlled executor. */
function controlledLedger(controlled: ReturnType<typeof controlledRuntime>) {
  return {
    sessions: controlled.sessions(),
    prompts: controlled.prompts(),
  };
}

/** Add a detached checkout of the base beside the registered repository. */
async function linkedCheckout(options: Options, base: string, name: string) {
  const path = join(dirname(options.directory), name);

  await git(options.directory, "worktree", "add", "--detach", path, base);

  return path;
}

/** Compare two complete values of a start scenario. */
function expectSameResult(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Name a proposal that runs on an external checkout. */
type ExternalProposal = ReturnType<typeof launch> & {
  /** Name the checkout that the run asks for. */
  readonly externalPath: string;
};

/** Ask for another task under the same request. */
function anotherTask(original: ExternalProposal): ExternalProposal {
  return {
    ...original,
    command: {
      ...original.command,
      taskId: "TASK-b",
    },
  };
}

/** Ask for a profile with another attempt limit under the same request. */
function anotherProfile(original: ExternalProposal): ExternalProposal {
  return {
    ...original,
    snapshot: controlledProposal(original.base, 1).snapshot,
  };
}

/** Ask for another checkout under the same request. */
function anotherCheckout(original: ExternalProposal, spare: string): ExternalProposal {
  return {
    ...original,
    externalPath: spare,
  };
}

/** A changed command is refused by the journal, and a changed plan by the guided run. */
const changedInputs = [
  {
    input: "task",
    change: anotherTask,
    refusal: {
      _tag: "RequestConflict",
    },
  },
  {
    input: "profile",
    change: anotherProfile,
    refusal: {
      _tag: "GuidedBlocked",
      reason: "Stale",
    },
  },
  {
    input: "checkout",
    change: anotherCheckout,
    refusal: {
      _tag: "GuidedBlocked",
      reason: "Stale",
    },
  },
];

/** Propose a run of its own on the named checkout, as one trigger does. */
function triggered(base: string, name: string, externalPath: string) {
  return {
    ...underNewRequest(controlledProposal(base), name),
    externalPath,
  };
}

/** Name the phase that a run has recorded. */
function phaseOf({ progress }: Run) {
  return progress._tag;
}

/** The run recorded an allocation that never produced a lease. */
function isAllocating(run: Run) {
  return phaseOf(run) === "allocating";
}

/** The run holds its lease and has not opened a session yet. */
function isOpen(run: Run) {
  return phaseOf(run) === "open";
}

/** Read the error of a refused step. */
function refusalOf<Value, Failure>({ failure }: Result.Failure<Value, Failure>) {
  return failure;
}

/** Require exactly one of two competing steps to be refused because the checkout is taken. */
function expectOneLeaseConflict<Value, Failure>(
  observed: readonly Result.Result<Value, Failure>[],
) {
  expect(observed.filter(Result.isFailure).map(refusalOf)).toMatchObject([
    {
      _tag: "LeaseConflict",
    },
  ]);
}

/** Require the step on the free checkout to pass beside the competing ones. */
function expectStepPassed(observed: Result.Result<unknown, unknown>) {
  expect(Result.isSuccess(observed)).toBe(true);
}

/** Check that repeated or competing starts never duplicate an execution or share a writer. */
function duplicateStarts(context: GuidedContext) {
  const { database, read, step, approve, settle } = context;

  const { boundHost, start } = hostSteps(context);

  /** Prepare a repository and a client that trusts one controlled executor. */
  async function controlledClient(options: Options) {
    const controlled = controlledRuntime();

    const { base, host } = await boundHost(options, controlled.executor());

    return {
      controlled,
      base,
      host,
    };
  }

  /** Register a second client of the same actor over the same controlled ledger. */
  async function secondClient(options: Options, controlled: ReturnType<typeof controlledRuntime>) {
    return withExecutors(await operatorClient(options), controlled.executor());
  }

  /** Approve a started run and advance it until it ends. */
  async function approveAndSettle(options: Options, host: GuidedHost, ticket: Ticket) {
    const ready = await approve(options, ticket);

    return settle(host, ready.ticket);
  }

  /** Read a run together with everything that starts have stored. */
  async function savedStart(host: GuidedHost, ticket: Ticket) {
    return {
      run: await read(host, ticket),
      stored: await database().runPromise(startState),
    };
  }

  test(
    "lease a contested checkout to one of two triggers before any session exists",
    /** A free checkout is leased in the same race, so only the shared path is refused. */
    async function raceForCheckout() {
      await fixture(
        /** Start and allocate three runs at once, two of them on one checkout. */
        async function raceTriggers({ options }) {
          const { controlled, base, host } = await controlledClient(options);

          const scheduled = await secondClient(options, controlled);

          const contested = await linkedCheckout(options, base, "linked");

          const free = await linkedCheckout(options, base, "free");

          // Create the workspace directories first, so the race below is over the lease only.
          await Effect.runPromise(provisionRoots(host.project, host.project.root));

          const [manual, timed, unrelated] = await database().runPromise(
            Effect.all(
              [
                startGuided(host, triggered(base, "manual", contested)),
                startGuided(scheduled, triggered(base, "scheduled", contested)),
                startGuided(host, triggered(base, "other", free)),
              ],
              {
                concurrency: "unbounded",
              },
            ),
          );

          const manualReady = await approve(options, manual.ticket);

          const timedReady = await approve(options, timed.ticket);

          const unrelatedReady = await approve(options, unrelated.ticket);

          const [manualStep, timedStep, unrelatedStep] = await database().runPromise(
            Effect.all(
              [
                Effect.result(stepGuided(host, manualReady.ticket)),
                Effect.result(stepGuided(scheduled, timedReady.ticket)),
                Effect.result(stepGuided(host, unrelatedReady.ticket)),
              ],
              {
                concurrency: "unbounded",
              },
            ),
          );

          expectOneLeaseConflict([manualStep, timedStep]);

          expectStepPassed(unrelatedStep);

          const contenders = [
            await read(host, manualReady.ticket),
            await read(host, timedReady.ticket),
          ];

          expectSameResult(contenders.map(phaseOf).sort(), ["allocating", "open"]);

          expectSameResult(controlledLedger(controlled), {
            sessions: 0,
            prompts: 0,
          });

          const [refused] = contenders.filter(isAllocating);

          const [leased] = contenders.filter(isOpen);

          const isContenderMissing = !refused || !leased;

          if (isContenderMissing) {
            throw Error("Missing contender");
          }

          const winner = await settle(host, leased.ticket);

          const other = await settle(host, unrelatedReady.ticket);

          expectGuidedStage(winner.progress._tag, "succeeded");

          expectGuidedStage(other.progress._tag, "succeeded");

          // The refused run keeps its allocation intent and cannot retry, even once the path is free.
          await expectTicketRejection(step(host, refused.ticket), {
            reason: "Uncertain",
          });

          expectSameResult(controlledLedger(controlled), {
            sessions: 2,
            prompts: 2,
          });
        },
      );
    },
    60000,
  );

  test(
    "lease a checkout to a new start after the first run released it",
    /** Success retires the external writer, so the next request takes the same path. */
    async function reuseReleasedCheckout() {
      await fixture(
        /** Finish one run, then start and finish another on its checkout. */
        async function runTwiceOnCheckout({ options }) {
          const { controlled, base, host } = await controlledClient(options);

          const path = await linkedCheckout(options, base, "linked");

          const first = await start(host, triggered(base, "first", path));

          const done = await approveAndSettle(options, host, first.ticket);

          expectGuidedStage(done.progress._tag, "succeeded");

          const next = await start(host, triggered(base, "next", path));

          const again = await approveAndSettle(options, host, next.ticket);

          expectGuidedStage(again.progress._tag, "succeeded");

          expectSameResult(controlledLedger(controlled), {
            sessions: 2,
            prompts: 2,
          });
        },
      );
    },
    60000,
  );

  test.each(changedInputs)(
    "refuse a repeated request with another $input and keep the saved run",
    /** The same inputs pass under their own request, so only the reuse of the key is refused. */
    async function refuseChangedInput({ change, refusal }) {
      await fixture(
        /** Offer the changed proposal, then finish the original run. */
        async function offerChangedInput({ options }) {
          const { controlled, base, host } = await controlledClient(options);

          const spare = await linkedCheckout(options, base, "spare");

          const original = {
            ...controlledProposal(base),
            externalPath: await linkedCheckout(options, base, "linked"),
          };

          const first = await start(host, original);

          const saved = await savedStart(host, first.ticket);

          const changed = change(original, spare);

          await expectRunRejection(start(host, changed), refusal);

          expectSameResult(await savedStart(host, first.ticket), saved);

          expectSameResult(await start(host, original), first);

          const fresh = await start(host, underNewRequest(changed, "fresh"));

          expectGuidedStage(fresh.progress._tag, "waiting");

          const done = await approveAndSettle(options, host, first.ticket);

          expectGuidedStage(done.progress._tag, "succeeded");

          expectSameResult(controlledLedger(controlled), {
            sessions: 1,
            prompts: 1,
          });
        },
      );
    },
    60000,
  );

  test(
    "create one execution for the same start sent by a client and a scheduled invocation",
    /** Both senders receive the one run, and only one command receipt is stored. */
    async function startTwiceAtOnce() {
      await fixture(
        /** Race two independently registered clients of one actor. */
        async function raceSameStart({ options }) {
          const { controlled, base, host } = await controlledClient(options);

          // The scheduled invocation shares no client state with the manual one.
          const scheduled = await secondClient(options, controlled);

          const proposal = controlledProposal(base);

          const [manual, repeated] = await database().runPromise(
            Effect.all([startGuided(host, proposal), startGuided(scheduled, proposal)], {
              concurrency: "unbounded",
            }),
          );

          expectSameResult(repeated, manual);

          const stored = await database().runPromise(startState);

          expectSameResult(
            {
              ...stored,
              launches: stored.launches.length,
            },
            {
              launches: 1,
              executions: [
                {
                  execution_id: "EXEC-one",
                },
              ],
              commands: [
                {
                  command: "StartExecution",
                  request_id: "REQUEST-first",
                },
              ],
              journal: ["ExecutionStarted", "ApprovalRequested"],
              steps: [
                {
                  run_id: "RUN-guided",
                  cursor: 1,
                },
              ],
            },
          );

          expectSameResult(controlledLedger(controlled), {
            sessions: 0,
            prompts: 0,
          });
        },
      );
    },
    60000,
  );

  test(
    "answer a repeated start after a lost response with the stored run and dispatch once",
    /** The sender never saw the first answer, so it repeats the same command. */
    async function repeatLostStart() {
      await fixture(
        /** Discard the first answer, repeat the start and finish the run. */
        async function repeatAfterLoss({ options }) {
          const { controlled, base, host } = await controlledClient(options);

          const proposal = controlledProposal(base);

          await start(host, proposal);

          const { projectId, runId, executionId } = proposal.command;

          const original = await database().runPromise(
            readGuided(host, {
              projectId,
              runId,
              executionId,
            }),
          );

          const stored = await database().runPromise(startState);

          const repeated = await start(host, proposal);

          expectSameResult(repeated, original);

          expectSameResult(await database().runPromise(startState), stored);

          const done = await approveAndSettle(options, host, repeated.ticket);

          expectGuidedStage(done.progress._tag, "succeeded");

          expectSameResult(controlledLedger(controlled), {
            sessions: 1,
            prompts: 1,
          });
        },
      );
    },
    60000,
  );
}

/** Exercise approvals, crash recovery, verification, and external checkout ownership on PostgreSQL. */
function verifyGuidedDelivery(fixture: DatabaseFixture) {
  const context = createGuidedContext(fixture);

  workflowRecovery(context);

  launchDenials(context);

  checkOutcomes(context);

  checkoutDrift(context);

  checkoutCancellation(context);

  checkoutSubmission(context);

  approvalRevocation(context);

  dispatchAuthorization(context);

  dispatchIdentity(context);

  dispatchExpiry(context);

  sessionOwnership(context);

  interruptRecovery(context);

  adapterBinding(context);

  claudeExecution(context);

  duplicateStarts(context);
}

postgresSuite("guided delivery", verifyGuidedDelivery);
