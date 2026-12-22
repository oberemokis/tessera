import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as immediate } from "node:timers/promises";
import { Effect, Result, Schedule, Schema as S } from "effect";
import { expect, test } from "vitest";
import { postgresSuite } from "../state/postgres-fixture.ts";
import { migrate } from "../state/migrations.ts";
import { startExecution } from "../state/postgres.ts";
import { allowTestStart } from "../state/start-fixture.ts";
import {
  Cancellation,
  Dispatch,
  Observation,
  Reconciliation,
  RuntimeFailure,
  Sessions,
  Target,
} from "./runtime.ts";
import { negotiate } from "./negotiation.ts";
import {
  type Boundary,
  changeWhileQueued,
  controlledAccess,
  expectCrossing,
  failPolicy,
  keepConnection,
  nameOutcome,
  refuseAccess,
  replaceReply,
  savedOperations,
} from "./access-fixture.ts";
import { openCode, type Options } from "./opencode.ts";
import { migrateOperations } from "./operations.ts";
import { history } from "./history.ts";
import { configureModel, type ProviderSettings, withLoopbackService } from "./loopback-fixture.ts";
import { expectServiceCount } from "./service-assertions.ts";
import {
  awaitingSessionOutcome,
  recoveryFixture,
  type Scenario,
  stdioService,
} from "./service-fixture.ts";
import { expectCommandTraffic } from "./command-transport-fixture.ts";

/** Observe session lookup after reopening a task. */
type LocatedSession =
  /** Existing OpenCode session identifier. */
  | string
  /** No session matches this task. */
  | undefined;

const target = S.decodeUnknownSync(Target)({
  projectId: "PROJECT-a",
  runId: "RUN-one",
  executionId: "EXEC-one",
  stageId: "STAGE-build",
  attemptId: "ATTEMPT-a",
  operationId: "OP-one",
  workspace: "left",
  snapshot: "tree",
});

const user = {
  type: "user",
  id: "u",
  metadata: {
    execution: target.executionId,
    operation: target.operationId,
    attempt: target.attemptId,
  },
};

const idle = {
  type: "idle",
  id: "i",
  outcome: "succeeded",
};

test(
  "deduplicate ordered observations without treating history alone as completion",
  /** History preserves observation order and removes duplicates without establishing completion. */
  function deduplicateOrderedHistory() {
    const record = history(target, [user, user, idle, idle]);

    expectOrderedHistory(record, ["u", "i"], "succeeded");

    /** Duplicate pages must preserve message order and the recorded outcome. */
    function expectOrderedHistory(
      observed: typeof record,
      expectedIds: readonly string[],
      expectedOutcome: string,
    ) {
      expect(observed?.ids).toEqual(expectedIds);
      expect(observed?.outcome).toBe(expectedOutcome);
    }
  },
);

test(
  "reject missing IDs, foreign prompts, conflicting observations and ambiguous order",
  /** History rejects missing IDs, foreign prompts, conflicting observations, and ambiguous ordering. */
  function rejectAmbiguousHistory() {
    for (const messages of [
      [
        {
          ...user,
          id: "",
        },
      ],
      [
        {
          ...user,
          metadata: {},
        },
      ],
      [
        user,
        {
          ...user,
          id: "another",
        },
      ],
      [idle, user],
      [
        user,
        idle,
        {
          ...idle,
          outcome: "failed",
        },
      ],
      [
        user,
        {
          type: "assistant",
          id: "a",
        },
        user,
      ],
      [
        user,
        {
          ...idle,
          id: undefined,
        },
      ],
      [
        user,
        {
          ...idle,
          outcome: "unknown",
        },
      ],
    ]) {
      expectNoHistoryRecord(history(target, messages), undefined);
    }
  },
);

/** Each invalid or ambiguous message sequence produces no history record. */
function expectNoHistoryRecord(observed: unknown, expected: undefined) {
  expect(observed).toBe(expected);
}

const start = startExecution(
  {
    projectId: target.projectId,
    actorId: "ACTOR-owner",
    runId: target.runId,
    executionId: target.executionId,
    taskId: "TASK-a",
    requestId: "REQUEST-one",
    expectedVersion: 0,
    schemaVersion: 1,
    _tag: "StartExecution",
  },

  allowTestStart,
);

const stage = {
  target,
  required: ["loadSession"],
  optional: ["confirmCancellation"],
  permitted: ["loadSession", "confirmCancellation"],
  hard: {},
};

/** Prepare a probe submission for the specified session and target. */
function submit(session: string) {
  /** Dispatch the probe with only session loading enabled and no hard limits. */
  return Effect.gen(function* () {
    const dispatch = yield* Dispatch;

    yield* dispatch.submit({
      target,
      session,
      payload: "probe",
      enabled: ["loadSession"],
      hard: {},
    });
  });
}

postgresSuite(
  "OpenCode service",
  /** OpenCode recovers running work across a database reconnect and client replacement. */
  function recoverOpenCodeSession({ database, reconnect }) {
    test(
      "finish client cleanup before removing the workspace after a provider failure",
      /** Report the original HTTP failure only after the client observes service shutdown. */
      async function finishInterruptedClient() {
        const failure = Error("Provider rejected the request");

        const scenario = providerScenario();

        let availableDuringCleanup = false;

        const outcome = withLoopbackService(
          {
            ...scenario.driver,

            /** Interrupt the waiting client without sending a response. */
            async respond(request) {
              request.resume();

              throw failure;
            },
          },
          /** The failed HTTP exchange must not detach the client's cleanup. */
          async function waitForShutdown() {
            try {
              await scenario.requestCompletion();
            } finally {
              availableDuringCleanup = await scenario.workspaceAfterShutdown();
            }
          },
        );

        await expectProviderFailure(outcome, failure);

        expectWorkspaceLifetime(
          {
            availableDuringCleanup,
            removedAfterReturn: !scenario.workspaceExists(),
          },
          {
            availableDuringCleanup: true,
            removedAfterReturn: true,
          },
        );
      },
    );

    test(
      "report a provider failure after the client has received a successful reply",
      /** Provider work can outlive a response and still invalidate the scenario. */
      async function finishLateHandler() {
        const failure = Error("Provider failed after responding");

        const scenario = providerScenario();

        let availableDuringCleanup = false;

        const outcome = withLoopbackService(
          {
            ...scenario.driver,

            /** Allow the client to finish before failing the outstanding request handler. */
            async respond(request, response) {
              request.resume();

              response.end("ack");

              availableDuringCleanup = await scenario.workspaceAfterShutdown();

              throw failure;
            },
          },
          scenario.requestCompletion,
        );

        await expectProviderFailure(outcome, failure);

        expectWorkspaceLifetime(
          {
            availableDuringCleanup,
            removedAfterReturn: !scenario.workspaceExists(),
          },
          {
            availableDuringCleanup: true,
            removedAfterReturn: true,
          },
        );
      },
    );

    /** Bind the provider address and the shutdown signal to this installation only. */
    function providerScenario() {
      const stopped = Promise.withResolvers<void>();

      let workspace = "";
      let endpoint = "";

      /** Expose the exact provider and workspace selected for this run. */
      function setup(home: string, directory: string, model: ProviderSettings) {
        workspace = directory;

        endpoint = model.providers.probe.settings.baseURL;

        return configureModel(home, directory, model);
      }

      /** Signal client cleanup only after the real stdio server has finished shutting down. */
      async function stop(...args: Parameters<typeof stdioService.stop>) {
        try {
          await stdioService.stop(...args);
        } finally {
          stopped.resolve();
        }
      }

      /** Make a real HTTP request without asking the model to generate a response. */
      async function requestCompletion() {
        const response = await fetch(endpoint + "/chat/completions", {
          method: "POST",
        });

        await response.text();
      }

      /** Check the original workspace rather than the parent temporary directory. */
      function workspaceExists() {
        return existsSync(workspace);
      }

      /** Let the owner handle shutdown before checking for premature directory removal. */
      async function workspaceAfterShutdown() {
        await stopped.promise;

        await immediate();

        return workspaceExists();
      }

      return {
        driver: {
          homePath: realpathSync,
          start: stdioService.start,
          setup,
          stop,
        },
        requestCompletion,
        workspaceAfterShutdown,
        workspaceExists,
      };
    }

    /** A secondary disconnect must not replace the first provider error. */
    async function expectProviderFailure(observed: Promise<void>, expected: Error) {
      await expect(observed).rejects.toBe(expected);
    }

    /** Keep the workspace for client cleanup and remove it before returning to the caller. */
    function expectWorkspaceLifetime(observed: object, expected: object) {
      expect(observed).toEqual(expected);
    }

    test(
      "reattach through a new client after losing a real dispatch reply",
      /** A new client reattaches after a lost dispatch reply without duplicating work. */
      async function reattachAfterLostReply() {
        await database().runPromise(migrate);

        await database().runPromise(start);

        await database().runPromise(migrateOperations);

        await recoveryFixture(
          /** Submit through a client that loses the reply, reconnect, then resume with another. */
          async function resumeWithNewClient(service, { promptTraffic }) {
            const first = openCode({
              ...service.options,
              fetch: service.lossy,
            });

            /** Race two submissions with the same operation before replacing the first client. */
            const begin = Effect.gen(function* () {
              const route = yield* negotiate(stage, "entry");

              expectNegotiation(route, {
                ready: true,
                optionalGaps: ["confirmCancellation"],
              });

              const sessions = yield* Sessions;

              const created = yield* sessions.create(target);

              const attempt = Effect.result(submit(created));

              const outcomes = yield* Effect.all([attempt, attempt], {
                concurrency: 2,
              });

              for (const outcome of outcomes) {
                /** A successful submission cannot stand in for an unknown result. */
                function submissionFailureReason() {
                  return Result.isFailure(outcome) && outcome.failure.reason;
                }

                expectSubmissionReason(submissionFailureReason(), "UnknownOutcome");
              }

              return created;
            });

            const session = await database().runPromise(begin.pipe(Effect.provide(first)));

            await service.waitForRequest();

            expectCommandTraffic(promptTraffic(), {
              attempts: 1,
              responses: 1,
              lost: 1,
            });

            await reconnect();

            const { providerID, id } = service.options.model;

            const next = openCode({
              ...service.options,
              model: {
                providerID,
                id,
              },
            });

            /** Reattach with one fresh runtime layer, then request and confirm cancellation. */
            const resume = Effect.gen(function* () {
              const route = yield* negotiate(
                {
                  ...stage,
                  required: ["confirmCancellation"],
                },
                "resume",
              );

              expectNegotiation(route, {
                ready: false,
                missing: ["confirmCancellation"],
              });

              const sessions = yield* Sessions;

              const located = yield* sessions.locate(target);

              expectOriginalSession(located, session);

              const different = yield* Effect.result(
                sessions.locate({
                  ...target,
                  snapshot: "other",
                }),
              );

              expectFailureTag(different._tag, "Failure");

              const work = {
                target,
                session,
              };

              const resolver = yield* Reconciliation;

              expectWorkState(yield* resolver.reconcile(work), {
                state: "running",
              });

              const repeated = yield* Effect.result(submit(session));

              expectFailureTag(repeated._tag, "Failure");

              const observer = yield* Observation;

              expectWorkState(yield* observer.observe(work), {
                state: "running",
              });

              const confirmation = yield* Reconciliation;

              const cancel = yield* Cancellation;

              expectCancellationRequested(yield* cancel.cancel(work), "requested");

              return yield* confirmation.reconcile(work).pipe(
                Effect.repeat({
                  while: cancellationPending,
                  times: 30,
                  schedule: Schedule.spaced(100),
                }),
              );
            });

            const result = await database().runPromise(resume.pipe(Effect.provide(next)));

            expectWorkState(result, {
              state: "cancelled",
            });

            expectCommandTraffic(promptTraffic(), {
              attempts: 1,
              responses: 1,
              lost: 1,
            });

            expectServiceCount(service.prompts(), 1);

            expectServiceCount(service.calls(), 1);

            expectDroppedDispatchReply(service.dropped(), true);
          },
        );
      },
      60000,
    );

    /** Keep polling until reconciliation confirms cancellation, even after the request was accepted. */
    function cancellationPending(observation: {
      /** The latest state reported by reconciliation. */
      readonly state: string;
    }) {
      return observation.state !== "cancelled";
    }

    /**
     * Check which capabilities the runtime can offer at this phase.
     * @param observed - Decision at entry or resume.
     * @param expected - Required decision fields for this phase.
     * @returns Nothing; a mismatch fails the scenario.
     */
    function expectNegotiation(
      observed: Effect.Success<ReturnType<typeof negotiate>>,
      expected: object,
    ) {
      expect(observed).toMatchObject(expected);
    }

    /** Both contenders must report an uncertain dispatch after a lost reply. */
    function expectSubmissionReason(observed: unknown, expected: string) {
      expect(observed).toBe(expected);
    }

    /** The original execution target resolves to the previously created session. */
    function expectOriginalSession(observed: LocatedSession, expected: LocatedSession) {
      expect(observed).toBe(expected);
    }

    /**
     * Reject invalid snapshot lookups and repeated dispatches.
     * @param observed - Result tag for the attempted operation.
     * @param expected - Required failure tag.
     * @returns Nothing; a mismatch fails the scenario.
     */
    function expectFailureTag(observed: string, expected: "Failure") {
      expect(observed).toBe(expected);
    }

    /**
     * Compare the entire work observation including any unexpected result or reference.
     * @param observed - Result from observation or reconciliation.
     * @param expected - Exact state and fields at this point in recovery.
     * @returns Nothing; a mismatch fails the scenario.
     */
    function expectWorkState(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    /** The service acknowledges the cancellation request without confirming completion. */
    function expectCancellationRequested(observed: string, expected: string) {
      expect(observed).toBe(expected);
    }

    /** The service confirms it dropped the original dispatch reply. */
    function expectDroppedDispatchReply(observed: boolean, expected: boolean) {
      expect(observed).toBe(expected);
    }

    /** Give one test the execution and operation tables it needs. */
    async function prepareOperations() {
      await database().runPromise(migrate);

      await database().runPromise(start);

      await database().runPromise(migrateOperations);
    }

    test(
      "probe the service without loading the project's plugins",
      /** Opening the project runs its code, so a probe must stop at the service. */
      async function probeWithoutActivation() {
        await prepareOperations();

        const project = pluginProject();

        await recoveryFixture(
          /** Probe both phases, end access during a probe, then open the project as a control. */
          async function probeUntrustedProject({ options }) {
            const access = controlledAccess(options);

            const probe = probeCalls(access.options);

            for (const call of [probe.entry, probe.resume]) {
              expectNegotiation(await database().runPromise(call), {
                ready: true,
              });
            }

            // Plugins load after the reply, so only the trace proves that nothing asked for them.
            expectWorkState(access.trace(), ["read service", "read service"]);

            expectPluginEvidence(project.hasLog(), false);

            const boundary: Boundary = {
              on: "read service",
            };

            expectCrossing(
              boundary,
              await database().runPromise(access.cross(boundary, probe.entry)),
            );

            // The absence above means something only if this plugin runs once the project opens.
            await database().runPromise(sessionCalls(access.options).create);

            expectPluginEvidence(await database().runPromise(awaitMarker(project.hasMarker)), true);
          },
          project.scenario,
        );
      },
      60000,
    );

    /** Compare what the project plugin has left behind at this point. */
    function expectPluginEvidence(observed: boolean, expected: boolean) {
      expect(observed).toBe(expected);
    }

    test(
      "withhold a saved session when access ends during any lookup request",
      /** End access as each lookup request returns, with both a refusing and a failing policy. */
      async function withholdLateLookup() {
        await prepareOperations();

        await recoveryFixture(
          /** Look the session up across each boundary, then once more with access restored. */
          async function crossLookupBoundaries({ options }) {
            const access = controlledAccess(options);

            const { create, locate } = sessionCalls(access.options);

            const session = await database().runPromise(create);

            for (const refusal of [refuseAccess, failPolicy]) {
              for (const on of ["read service", "read location", "read session"] as const) {
                const boundary = {
                  on,
                };

                const crossing = await database().runPromise(
                  access.cross(boundary, locate, refusal),
                );

                expectCrossing(boundary, crossing);
              }
            }

            /** End access, then fail the request that was in flight. */
            const failAfterWithdrawal: typeof fetch = () => {
              access.withdraw();

              return Promise.reject(Error("private-network"));
            };

            const interrupted = sessionCalls(access.connect(failAfterWithdrawal));

            const earlier = access.trace().length;

            expectOutcome(await database().runPromise(nameOutcome(interrupted.locate)), "Denied");

            expectWorkState(access.trace().slice(earlier), ["read service"]);

            access.restore();

            expectOriginalSession(await database().runPromise(locate), session);
          },
          "complete",
        );
      },
      60000,
    );

    test(
      "withhold the absence of a session when access ends during the database lookup",
      /** A missing record is also an answer about the target. */
      async function withholdMissingRecord() {
        await prepareOperations();

        await recoveryFixture(
          /** Hold the lookup on a table lock until access has ended. */
          async function endAccessDuringLookup({ options }) {
            const access = controlledAccess(options);

            const { locate } = sessionCalls(access.options);

            expectOriginalSession(await database().runPromise(locate), undefined);

            const locked = Promise.withResolvers<void>();

            const holder = database().runPromise(
              changeWhileQueued(locked.resolve, Effect.sync(access.withdraw)),
            );

            await locked.promise;

            const [outcome] = await Promise.all([
              database().runPromise(nameOutcome(locate)),
              holder,
            ]);

            expectOutcome(outcome, "Denied");
          },
          "complete",
        );
      },
      60000,
    );

    test(
      "withhold an existing reservation when access ends while a second creation waits for it",
      /** An uncertain outcome would confirm that the operation is already reserved. */
      async function withholdExistingReservation() {
        await prepareOperations();

        await recoveryFixture(
          /** Create one session, then hold the second reservation on a table lock until access ends. */
          async function endAccessDuringReservation({ options }) {
            const access = controlledAccess(options);

            const { create, locate } = sessionCalls(access.options);

            const session = await database().runPromise(create);

            expectOutcome(await database().runPromise(nameOutcome(create)), "UnknownOutcome");

            const locked = Promise.withResolvers<void>();

            const holder = database().runPromise(
              changeWhileQueued(locked.resolve, Effect.sync(access.withdraw)),
            );

            await locked.promise;

            const [outcome] = await Promise.all([
              database().runPromise(nameOutcome(create)),
              holder,
            ]);

            expectOutcome(outcome, "Denied");

            access.restore();

            expectOriginalSession(await database().runPromise(locate), session);
          },
          "complete",
        );
      },
      60000,
    );

    test(
      "withhold a failed claim when access ends inside the submission guard",
      /** The same guard failure is uncertain for a permitted caller and a denial for a removed one. */
      async function withholdFailedClaim() {
        await prepareOperations();

        await recoveryFixture(
          /** Submit one session under a failing guard, first with access and then without it. */
          async function failSubmissionGuard({ options }) {
            const access = controlledAccess(options);

            const session = await database().runPromise(sessionCalls(access.options).create);

            const failure = new RuntimeFailure({
              reason: "UnknownOutcome",
            });

            const guarded = submit(session).pipe(
              Effect.provide(openCode(access.options, Effect.fail(failure))),
            );

            expectOutcome(await database().runPromise(nameOutcome(guarded)), "UnknownOutcome");

            const endAccess = Effect.suspend(
              /** End access as the guard fails, so only a later question can notice it. */
              function withdrawAndFail() {
                access.withdraw();

                return Effect.fail(failure);
              },
            );

            const withdrawn = submit(session).pipe(
              Effect.provide(openCode(access.options, endAccess)),
            );

            expectOutcome(await database().runPromise(nameOutcome(withdrawn)), "Denied");

            expectServiceCount(access.count("send prompt"), 0);
          },
          "complete",
        );
      },
      60000,
    );

    test(
      "withhold results when access ends on a history page or during the activity lookup",
      /** Observation and reconciliation lose access at each remaining reply, on two connections. */
      async function withholdLateObservation() {
        await prepareOperations();

        await recoveryFixture(
          /** Finish one session, then observe it across each boundary before and after reconnecting. */
          async function crossObservationBoundaries({ options }, { promptTraffic }) {
            const access = controlledAccess(options);

            const session = await database().runPromise(sessionCalls(access.options).create);

            await database().runPromise(workCalls(access.options, session).submit);

            const completed = await database().runPromise(
              settled(workCalls(access.options, session).reconcile),
            );

            expectOutcome(completed.state, "completed");

            for (const renew of [keepConnection, reconnect]) {
              await renew();

              const calls = workCalls(access.options, session);

              for (const boundary of observationBoundaries) {
                for (const call of [calls.observe, calls.reconcile]) {
                  const crossing = await database().runPromise(access.cross(boundary, call));

                  expectCrossing(boundary, crossing);
                }
              }

              expectWorkState(await database().runPromise(calls.observe), completed);
            }

            expectServiceCount(access.count("create session"), 1);

            expectCommandTraffic(promptTraffic(), {
              attempts: 1,
              responses: 1,
              lost: 0,
            });
          },
          "complete",
        );
      },
      60000,
    );

    test(
      "treat an unreadable activity entry as unsettled",
      /** Only a missing entry shows that the session has finished. */
      async function rejectUnreadableActivity() {
        await prepareOperations();

        await recoveryFixture(
          /** Finish one session, then replace its activity entry with values the service never sends. */
          async function observeUnreadableActivity({ options }) {
            const session = await database().runPromise(sessionCalls(options).create);

            await database().runPromise(workCalls(options, session).submit);

            const completed = await database().runPromise(
              settled(workCalls(options, session).observe),
            );

            expectOutcome(completed.state, "completed");

            for (const entry of [null, false, 0, ""]) {
              const { observe } = workCalls(
                {
                  ...options,
                  fetch: replaceReply(options.fetch ?? fetch, "list activity", {
                    [session]: entry,
                  }),
                },
                session,
              );

              expectWorkState(await database().runPromise(observe), {
                state: "unknown",
              });
            }
          },
          "complete",
        );
      },
      60000,
    );

    test(
      "recover the original session after access ends around creation and a lost dispatch reply",
      /** Neither a denial nor an uncertain reply may create a second session or prompt. */
      async function recoverAfterDenial() {
        await prepareOperations();

        await recoveryFixture(
          /** Lose access as the session is created, then again after its prompt reply is lost. */
          async function resumeOriginalWork({ options, lossy }, { promptTraffic }) {
            const access = controlledAccess(options);

            const { create, locate } = sessionCalls(access.options);

            const creation: Boundary = {
              on: "create session",
            };

            expectCrossing(creation, await database().runPromise(access.cross(creation, create)));

            expectOutcome(await database().runPromise(nameOutcome(create)), "UnknownOutcome");

            const session = await database().runPromise(locate);

            assert(session);

            const lost = workCalls(access.connect(lossy), session);

            expectOutcome(await database().runPromise(nameOutcome(lost.submit)), "UnknownOutcome");

            const saved = await database().runPromise(savedOperations);

            const { submit, reconcile } = workCalls(access.options, session);

            access.withdraw();

            const before = access.trace();

            expectOutcome(await database().runPromise(nameOutcome(submit)), "Denied");

            expectWorkState(access.trace(), before);

            access.restore();

            expectOutcome(await database().runPromise(nameOutcome(submit)), "UnknownOutcome");

            const result = await database().runPromise(settled(reconcile));

            expectOutcome(result.state, "completed");

            expectWorkState(await database().runPromise(savedOperations), saved);

            expectServiceCount(access.count("create session"), 1);

            expectCommandTraffic(promptTraffic(), {
              attempts: 1,
              responses: 1,
              lost: 1,
            });
          },
          "complete",
        );
      },
      60000,
    );
  },
);

const observationBoundaries: readonly Boundary[] = [
  {
    on: "read history",
  },
  {
    on: "read history",
    last: true,
  },
  {
    on: "list activity",
  },
];

/** The line the project plugin appends each time OpenCode loads it. */
const markerLine = "marker\n";

/** Write a plugin that leaves evidence as soon as its module is loaded. */
function markerPlugin(log: string) {
  return [
    `import { appendFileSync } from "node:fs";`,
    `appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(markerLine)});`,
    `export default { id: "marker", setup() {} };`,
  ].join("\n");
}

/** Place the plugin where OpenCode discovers the plugins of a project. */
function installPlugin(directory: string, source: string) {
  const plugins = join(directory, ".opencode", "plugins");

  mkdirSync(plugins, {
    recursive: true,
  });

  writeFileSync(join(plugins, "marker.ts"), source);
}

/** Give one service a project whose plugin records that it was loaded. */
function pluginProject() {
  let log = "";

  /** Keep the log outside the project, so recording a load leaves the workspace unchanged. */
  function setup(home: string, directory: string, model: object) {
    log = join(home, "plugin.log");

    installPlugin(directory, markerPlugin(log));

    return configureModel(home, directory, model);
  }

  /** Answer every model request with plain text. */
  function respond() {
    return undefined;
  }

  /** Report whether any load has started to record itself. */
  function hasLog() {
    return existsSync(log);
  }

  /** A log that exists but is still empty is not yet evidence. */
  function hasMarker() {
    return hasLog() && readFileSync(log, "utf8").includes(markerLine);
  }

  const scenario: Scenario = {
    setup,
    respond,
  };

  return {
    scenario,
    hasLog,
    hasMarker,
  };
}

/** Wait about 15 seconds at most, because OpenCode loads plugins after it has replied. */
function awaitMarker(hasMarker: () => boolean) {
  return Effect.sync(hasMarker).pipe(
    Effect.repeat({
      while: isUnrecorded,
      times: 150,
      schedule: Schedule.spaced(100),
    }),
  );
}

/** Keep polling until the plugin has written its line. */
function isUnrecorded(recorded: boolean) {
  return !recorded;
}

/** Prepare the entry and resume probes of the shared stage over one client. */
function probeCalls(options: Options) {
  const layer = openCode(options);

  return {
    entry: negotiate(stage, "entry").pipe(Effect.provide(layer)),
    resume: negotiate(stage, "resume").pipe(Effect.provide(layer)),
  };
}

/** Prepare session creation and lookup for the shared target. */
function sessionCalls(options: Options) {
  const layer = openCode(options);

  return {
    create: Sessions.use(
      /** Create the target's only session. */
      function createSession(sessions) {
        return sessions.create(target);
      },
    ).pipe(Effect.provide(layer)),

    locate: Sessions.use(
      /** Find the target's session without creating one. */
      function locateSession(sessions) {
        return sessions.locate(target);
      },
    ).pipe(Effect.provide(layer)),
  };
}

/** Prepare dispatch and both observation services for one session of the shared target. */
function workCalls(options: Options, session: string) {
  const layer = openCode(options);

  const work = {
    target,
    session,
  };

  return {
    submit: submit(session).pipe(Effect.provide(layer)),

    observe: Observation.use(
      /** Read the current state of the session. */
      function observeWork(observer) {
        return observer.observe(work);
      },
    ).pipe(Effect.provide(layer)),

    reconcile: Reconciliation.use(
      /** Read the state again through the recovery service. */
      function reconcileWork(resolver) {
        return resolver.reconcile(work);
      },
    ).pipe(Effect.provide(layer)),
  };
}

/** Poll until the service reports a definite outcome. */
function settled<E, R>(
  observation: Effect.Effect<
    {
      /** Give the latest state of the session. */
      readonly state: string;
    },
    E,
    R
  >,
) {
  return observation.pipe(
    Effect.repeat({
      while: awaitingSessionOutcome,
      times: 40,
      schedule: Schedule.spaced(100),
    }),
  );
}

/** Check the public name of an outcome or state. */
function expectOutcome(observed: string, expected: string) {
  expect(observed).toBe(expected);
}
