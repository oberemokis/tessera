import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { setImmediate as immediate } from "node:timers/promises";
import { crc32, deflateSync } from "node:zlib";
import { OpenCode, type OpenCodeClient } from "@opencode/client";
import { Effect, Result, Schedule, Schema as S } from "effect";
import { expect, test } from "vitest";
import type { InputType } from "../core/input.ts";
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
import { openCode, sessionRecoveryFact, type Options } from "./opencode.ts";
import { migrateOperations } from "./operations.ts";
import { correlation, history } from "./history.ts";
import { configureModel, type ProviderSettings, withLoopbackService } from "./loopback-fixture.ts";
import { expectServiceCount } from "./service-assertions.ts";
import {
  awaitingSessionOutcome,
  complete,
  recoveryFixture,
  type Scenario,
  serviceOptions,
  stdioService,
  textReply,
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

/** Prepare a probe submission for the specified session and target, with inputs if any. */
function submit(session: string, inputs?: readonly Attachment[], operation = target) {
  /** Dispatch the probe with only session loading enabled and no hard limits. */
  return Effect.gen(function* () {
    const dispatch = yield* Dispatch;

    yield* dispatch.submit({
      target: operation,
      session,
      payload: "probe",
      enabled: ["loadSession"],
      hard: {},
      ...(inputs
        ? {
            inputs,
          }
        : {}),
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

postgresSuite(
  "OpenCode inputs",
  /** OpenCode gives the model exactly the inputs of a submission, or the submission fails. */
  function deliverOpenCodeInputs({ database, reconnect }) {
    /** Give one test the execution and operation tables it needs. */
    async function prepareDatabase() {
      await database().runPromise(migrate);

      await database().runPromise(start);

      await database().runPromise(migrateOperations);
    }

    /** Create a session, submit once and wait for the outcome with the same expected parts. */
    async function deliver(options: Options, operation: Target, inputs?: readonly Attachment[]) {
      const session = await database().runPromise(sessionCalls(options, operation).create);

      const work = workCalls(options, session, inputs, operation);

      await database().runPromise(work.submit);

      const { state } = await database().runPromise(settled(work.observe));

      return state;
    }

    test(
      "report the input types and limits that the selected model declares",
      /** Reading the declaration of a model starts no work. */
      async function describeModelMedia() {
        await prepareDatabase();

        const model = modelRecorder();

        await recoveryFixture(
          /** Read three declared models and one that the service does not list. */
          async function readDeclaredModels({ options, calls }) {
            const traffic = recordedRequests(options.fetch ?? fetch);

            const recorded = {
              ...options,
              fetch: traffic.transport,
            };

            for (const [id, expected] of declaredMedia) {
              expectMedia(
                await database().runPromise(readMedia(usingModel(recorded, id))),
                expected,
              );
            }

            expectNoSessionRequest(traffic.requests());

            expectServiceCount(calls(), 0);
          },
          model.scenario,
        );
      },
      60000,
    );

    /** Compare the declaration without depending on the order of the types. */
    function expectMedia(observed: DeclaredMedia, expected: DeclaredMedia) {
      expect(
        observed && {
          ...observed,
          types: [...observed.types].sort(),
        },
      ).toStrictEqual(expected);
    }

    /** No request created or prompted a session. */
    function expectNoSessionRequest(
      observed: readonly {
        /** Join the method and the path. */
        readonly line: string;
      }[],
    ) {
      expect(observed).not.toContainEqual(
        expect.objectContaining({
          line: expect.stringMatching(/^POST \/api\/session/u),
        }),
      );
    }

    test(
      "deliver each input byte for byte after the text and leave a plain prompt as it was",
      /** The model receives the parts in the order of the submission. */
      async function deliverOrderedInputs() {
        await prepareDatabase();

        const model = modelRecorder();

        const { png, jpeg, pdf } = syntheticInputs();

        await recoveryFixture(
          /** Submit two orders of the same inputs, then a prompt without any. */
          async function submitOrderedInputs({ options }) {
            const traffic = recordedRequests(options.fetch ?? fetch);

            const recorded = {
              ...usingModel(options, "all"),
              fetch: traffic.transport,
            };

            for (const [name, inputs] of [
              ["forward", [png, jpeg, pdf]],
              ["rotated", [pdf, png, jpeg]],
            ] as const) {
              expectOutcome(await deliver(recorded, operationFor(name), inputs), "completed");

              expectPromptContent(promptContent(model.bodies().at(-1)), modelContent(inputs));

              expectFilesKey(lastPrompt(traffic.requests()), true);
            }

            expectOutcome(await deliver(recorded, operationFor("plain")), "completed");

            expectPromptContent(promptContent(model.bodies().at(-1)), "probe");

            expectFilesKey(lastPrompt(traffic.requests()), false);

            expectServiceCount(model.bodies().length, 3);
          },
          model.scenario,
        );
      },
      60000,
    );

    /** Read the body of the latest prompt that the adapter sent to the service. */
    function lastPrompt(
      requests: readonly {
        /** Join the method and the path. */
        readonly line: string;
        /** Keep the sent body. */
        readonly body: string;
      }[],
    ) {
      /** Match the prompt command of any session. */
      function isPromptCommand({
        line,
      }: {
        /** Join the method and the path. */
        readonly line: string;
      }) {
        return /^POST \/api\/session\/[^/]+\/prompt$/u.test(line);
      }

      return requests.filter(isPromptCommand).at(-1)?.body;
    }

    /** A prompt names files only when the submission has inputs. */
    function expectFilesKey(observed: string | undefined, expected: boolean) {
      expect(Object.hasOwn(JSON.parse(observed ?? "null"), "files")).toBe(expected);
    }

    test(
      "refuse an input before the claim and keep the operation for a fitting one",
      /** A refusal sends nothing, so the same operation can still be submitted once. */
      async function refuseBeforeClaim() {
        await prepareDatabase();

        const model = modelRecorder();

        const { png, jpeg, pdf } = syntheticInputs();

        await recoveryFixture(
          /** Refuse each unfit submission, then send fitting inputs for the same operation. */
          async function submitAfterRefusal({ options, calls }, { promptTraffic }) {
            const all = usingModel(options, "all");

            const picture = usingModel(options, "picture");

            const unlisted = {
              ...all,
              fetch: unlistedModels(options.fetch ?? fetch),
            };

            const altered = {
              ...png,
              bytes: Buffer.concat([png.bytes, Buffer.from([0])]),
            };

            const rows = [
              {
                name: "undeclared-type",
                accepting: picture,
                refusing: picture,
                unfit: [png, pdf],
                fitting: [png, jpeg],
              },
              {
                name: "unknown-model",
                accepting: all,
                refusing: unlisted,
                unfit: [png],
                fitting: [png],
              },
              {
                name: "other-bytes",
                accepting: all,
                refusing: all,
                unfit: [altered],
                fitting: [png],
              },
            ];

            for (const [sent, { name, accepting, refusing, unfit, fitting }] of rows.entries()) {
              const operation = operationFor(name);

              const session = await database().runPromise(
                sessionCalls(accepting, operation).create,
              );

              const refused = workCalls(refusing, session, unfit, operation);

              expectOutcome(await database().runPromise(nameOutcome(refused.submit)), "Denied");

              expectServiceCount(promptTraffic().attempts, sent);

              expectServiceCount(calls(), sent);

              const accepted = workCalls(accepting, session, fitting, operation);

              expectOutcome(await database().runPromise(nameOutcome(accepted.submit)), "Released");

              const { state } = await database().runPromise(settled(accepted.observe));

              expectOutcome(state, "completed");

              expectOutcome(
                await database().runPromise(nameOutcome(accepted.submit)),
                "UnknownOutcome",
              );

              expectServiceCount(promptTraffic().attempts, sent + 1);

              expectServiceCount(calls(), sent + 1);
            }
          },
          model.scenario,
        );
      },
      60000,
    );

    /** Answer the model list without any model and forward every other reply. */
    function unlistedModels(send: typeof fetch) {
      return replacedModels(send, [], Number.POSITIVE_INFINITY);
    }

    /** Replace the entries of the first model lists and forward every other reply. */
    function replacedModels(send: typeof fetch, entries: readonly object[], replacements: number) {
      let replaced = 0;

      /** Change only a list of models, and only while replacements remain. */
      async function transport(...args: Parameters<typeof fetch>) {
        const request = new Request(...args);

        const response = await send(request);

        if (new URL(request.url).pathname !== "/api/model") {
          return response;
        }

        if (replaced >= replacements) {
          return response;
        }

        replaced += 1;

        const listed: unknown = await response.json();

        assert(listed instanceof Object);

        return Response.json({
          ...listed,
          data: entries,
        });
      }

      return transport;
    }

    test(
      "wait for the selected model while the project lists only others",
      /** OpenCode lists its own models before those of the project, so a short list proves nothing. */
      async function awaitSelectedModel() {
        await prepareDatabase();

        const model = modelRecorder();

        const { png } = syntheticInputs();

        const other = {
          id: "other",
          providerID: "opencode",
          ...declaredModel("other", ["text"], 1000, 100),
        };

        await recoveryFixture(
          /** Give the first list without the selected model, once for each call. */
          async function readLoadingProject({ options, calls }) {
            const all = usingModel(options, "all");

            /** Select the same model behind a list that is incomplete once. */
            function whileLoading() {
              return {
                ...all,
                fetch: replacedModels(options.fetch ?? fetch, [other], 1),
              };
            }

            expectMedia(await database().runPromise(readMedia(whileLoading())), {
              types: ["application/pdf", "image/jpeg", "image/png"],
              context: 32000,
              output: 4000,
            });

            expectOutcome(
              await deliver(whileLoading(), operationFor("loading"), [png]),
              "completed",
            );

            expectServiceCount(calls(), 1);
          },
          model.scenario,
        );
      },
      60000,
    );

    test(
      "accept a receipt only when it keeps the sent files",
      /** A different receipt leaves the outcome open, because the prompt has already been sent. */
      async function judgeReceipt() {
        await prepareDatabase();

        const model = modelRecorder();

        const { png, jpeg, pdf } = syntheticInputs();

        const inputs = [png, jpeg, pdf];

        await recoveryFixture(
          /** Submit once for each change of the receipt, beginning with no change. */
          async function changeReceipts({ options }, { promptTraffic }) {
            const all = usingModel(options, "all");

            const rows = [
              ["unchanged-receipt", keepFiles, "Released"],
              ["other-content", replaceContent, "UnknownOutcome"],
              ["other-type", replaceType, "UnknownOutcome"],
              ["other-order", reverseFiles, "UnknownOutcome"],
              ["missing-file", dropLastFile, "UnknownOutcome"],
              ["no-files", dropFiles, "UnknownOutcome"],
            ] as const;

            for (const [sent, [name, change, expected]] of rows.entries()) {
              const operation = operationFor(name);

              const session = await database().runPromise(sessionCalls(all, operation).create);

              const changed = {
                ...all,
                fetch: changedReceipt(options.fetch ?? fetch, change),
              };

              const first = workCalls(changed, session, inputs, operation);

              expectOutcome(await database().runPromise(nameOutcome(first.submit)), expected);

              const honest = workCalls(all, session, inputs, operation);

              const { state } = await database().runPromise(settled(honest.observe));

              expectOutcome(state, "completed");

              expectOutcome(
                await database().runPromise(nameOutcome(honest.submit)),
                "UnknownOutcome",
              );

              expectServiceCount(promptTraffic().attempts, sent + 1);
            }
          },
          model.scenario,
        );
      },
      60000,
    );

    test(
      "recover a lost reply and judge the saved history by the expected parts",
      /** A new client finds the same parts, and any other list of parts fails the attempt. */
      async function judgeHistory() {
        await prepareDatabase();

        const model = modelRecorder();

        const { png, jpeg, pdf } = syntheticInputs();

        const inputs = [png, jpeg, pdf];

        const other = {
          ...png,
          digest: digestOf(Buffer.from("other")),
        };

        await recoveryFixture(
          /** Lose the reply of the only prompt, then read its history with several expectations. */
          async function reconcileLostReply({ options, lossy, calls }, { promptTraffic }) {
            const all = usingModel(options, "all");

            const operation = operationFor("lost");

            const session = await database().runPromise(sessionCalls(all, operation).create);

            const lost = workCalls(
              {
                ...all,
                fetch: lossy,
              },
              session,
              inputs,
              operation,
            );

            expectOutcome(await database().runPromise(nameOutcome(lost.submit)), "UnknownOutcome");

            await reconnect();

            const next = workCalls(all, session, inputs, operation);

            const recovered = await database().runPromise(settled(next.reconcile));

            expectOutcome(recovered.state, "completed");

            expectOutcome(await database().runPromise(nameOutcome(next.submit)), "UnknownOutcome");

            expectCommandTraffic(promptTraffic(), {
              attempts: 1,
              responses: 1,
              lost: 1,
            });

            expectServiceCount(calls(), 1);

            for (const [row, expectedParts, expected] of [
              ["same parts", inputs, "completed"],
              ["no expected parts", undefined, "completed"],
              ["another digest", [other, jpeg, pdf], "failed"],
              ["another order", [jpeg, png, pdf], "failed"],
              ["a part that the history lacks", [...inputs, other], "failed"],
              ["a part that nobody expected", [png, jpeg], "failed"],
            ] as const) {
              const judged = workCalls(all, session, expectedParts, operation);

              for (const call of [judged.observe, judged.reconcile]) {
                const { state } = await database().runPromise(call);

                expectJudgement(
                  {
                    row,
                    state,
                  },
                  {
                    row,
                    state: expected,
                  },
                );
              }
            }
          },
          model.scenario,
        );
      },
      60000,
    );

    /** Name the row with its state, so that a failure says which expectation broke. */
    function expectJudgement(observed: object, expected: object) {
      expect(observed).toEqual(expected);
    }

    /** Run a scenario against a provider that can answer with an HTTP error. */
    async function withRefusingProvider(
      provider: ReturnType<typeof refusingProvider>,
      run: (options: Options) => Promise<void>,
    ) {
      await withLoopbackService(
        {
          homePath: realpathSync,
          setup: inputSetup,
          respond: provider.respond,
          ...stdioService,
        },
        /** Attach a client with the model that takes every type. */
        async function attachClient({ baseUrl, directory, headers }) {
          await run(usingModel(serviceOptions(baseUrl, directory, headers, fetch), "all"));
        },
      );
    }

    test(
      "fail an attempt whose image the provider rejects",
      /** A rejected image gives one request and no success. */
      async function failRejectedImage() {
        await prepareDatabase();

        const { png } = syntheticInputs();

        const provider = refusingProvider();

        await withRefusingProvider(
          provider,
          /** Accept one delivery first, then reject with each status. */
          async function rejectImage(options) {
            for (const [name, refusal, expected] of [
              ["accepted-image", undefined, "completed"],
              [
                "bad-request",
                {
                  status: 400,
                  refuses: everyRequest,
                },
                "failed",
              ],
              [
                "unsupported-media",
                {
                  status: 415,
                  refuses: everyRequest,
                },
                "failed",
              ],
            ] as const) {
              provider.answerWith(refusal);

              expectOutcome(await deliver(options, operationFor(name), [png]), expected);

              expectReceived(provider.received(png), ["the image"]);
            }
          },
        );
      },
      60000,
    );

    test(
      "never complete an attempt that the service compacted without the image",
      /** A summary replaces the image by a note, so even a later normal answer is no success. */
      async function refuseSilentRetry() {
        await prepareDatabase();

        const { png } = syntheticInputs();

        const provider = refusingProvider();

        await withRefusingProvider(
          provider,
          /** Report a full window on every request, then only on the first one. */
          async function overflowWindow(options) {
            for (const [name, refuses] of [
              ["always-full", everyRequest],
              ["summary-accepted", firstRequest],
            ] as const) {
              provider.answerWith({
                status: 400,
                code: "context_length_exceeded",
                refuses,
              });

              const operation = operationFor(name);

              expectOutcome(await deliver(options, operation, [png]), "failed");

              const session = await database().runPromise(sessionCalls(options, operation).locate);

              assert(session);

              const { reconcile } = workCalls(options, session, [png], operation);

              const { state } = await database().runPromise(reconcile);

              expectOutcome(state, "failed");

              expectOmissionAfterFirst(provider.received(png));
            }
          },
        );
      },
      60000,
    );

    /** Compare what the model received in each request, in order. */
    function expectReceived(observed: readonly string[], expected: readonly string[]) {
      expect(observed).toEqual(expected);
    }

    /**
     * The first request has the image, the request for a summary has a note in its place, and no
     * later request has the image again. The service makes two or three requests.
     */
    function expectOmissionAfterFirst(observed: readonly string[]) {
      expect(observed.slice(0, 2)).toEqual(["the image", "a note that the image is omitted"]);
      expect(observed.slice(1)).not.toContain("the image");
      expect(observed.length).toBeLessThanOrEqual(3);
    }
  },
);

test(
  "translate a session into the recovery fields that OpenCode gives",
  /** The answer also holds names of fields that only Tessera may report. */
  function translateSession() {
    const answer = {
      id: "ses_saved",
      location: {
        directory: "/repo",
      },
      metadata: correlation(target),
      checkout: "/foreign/checkout",
      candidate: "CHECKPOINT-foreign",
      adapter: "foreign-adapter",
    };

    const unplaced = {
      id: "ses_saved",
    };

    expectRecoveryResult(
      {
        placed: sessionRecoveryFact(answer),
        unplaced: sessionRecoveryFact(unplaced),
      },
      {
        placed: {
          source: "opencode",
          event: "reconnect",
          session: "ses_saved",
          directory: "/repo",
          operationId: target.operationId,
        },
        unplaced: {
          source: "opencode",
          event: "reconnect",
          session: "ses_saved",
        },
      },
    );
  },
);

postgresSuite(
  "OpenCode recovery",
  /** Another client of the same service changes what Tessera finds again. */
  function refuseForeignWork({ database }) {
    test(
      "refuse a fork that copies the title and metadata of the saved session",
      /** The control reads the original after the fork exists. */
      async function refuseFork() {
        await withPromptedSession(
          "complete",
          /** Fork the session after its own result. */
          async function forkSession({ options, other, session, work, promptTraffic, calls }) {
            await database().runPromise(settled(work.observe));

            const fork = await other.session.fork({
              sessionID: session,
            });

            const copy = await other.session.get({
              sessionID: fork.id,
            });

            const forked = workCalls(options, fork.id);

            const row = await database().runPromise(nameOutcome(forked.reconcile));

            const resent = await database().runPromise(nameOutcome(forked.submit));

            const control = await database().runPromise(nameState(work.reconcile));

            expectRecoveryResult(
              {
                copy: {
                  title: copy.title,
                  metadata: copy.metadata,
                  source: copy.fork?.sessionID,
                },
                row,
                resent,
                control,
                prompts: promptTraffic().attempts,
                calls: calls(),
              },
              {
                copy: {
                  title: "Tessera (fork #1)",
                  metadata: correlation(target),
                  source: session,
                },
                row: "UnknownOutcome",
                resent: "UnknownOutcome",
                control: "completed",
                prompts: 1,
                calls: 1,
              },
            );
          },
        );
      },
    );

    test(
      "refuse a new session with the same display name and metadata",
      /** Only the identifier tells the two sessions apart. */
      async function refuseDoubleSession() {
        await withPromptedSession(
          "complete",
          /** Create the double after the own result. */
          async function createDouble({ options, other, session, work }) {
            await database().runPromise(settled(work.observe));

            const double = await other.session.create({
              title: "Tessera",
              location: {
                directory: options.directory,
              },
              model: options.model,
              metadata: correlation(target),
            });

            const row = await database().runPromise(
              nameOutcome(workCalls(options, double.id).reconcile),
            );

            const control = await database().runPromise(nameState(work.reconcile));

            const located = await database().runPromise(sessionCalls(options).locate);

            expectRecoveryResult(
              {
                row,
                control,
                located,
              },
              {
                row: "UnknownOutcome",
                control: "completed",
                located: session,
              },
            );
          },
        );
      },
    );

    test(
      "take no outcome from a prompt that another client queues behind the own one",
      /** The own operation stays pending while unfinished, and the foreign end proves nothing. */
      async function refuseQueuedPrompt() {
        await withPromptedSession(
          "hold",
          /** Queue the foreign prompt while the own one is held. */
          async function queuePrompt(prompted) {
            const { other, session, work, promptTraffic, calls, finish, waitForRequest } = prompted;

            await waitForRequest();

            await other.session.prompt({
              sessionID: session,
              text: "foreign",
              delivery: "queue",
            });

            const pending = await database().runPromise(nameState(work.observe));

            finish();

            await requestsReached(calls, 2);

            finish();

            await historyWhen(other, session, hasTwoSettledPrompts);

            const row = await database().runPromise(nameState(work.observe));

            const resent = await database().runPromise(nameOutcome(work.submit));

            expectRecoveryResult(
              {
                pending,
                row,
                resent,
                prompts: promptTraffic().attempts,
              },
              {
                pending: "running",
                row: "UnknownOutcome",
                resent: "UnknownOutcome",
                prompts: 1,
              },
            );
          },
        );
      },
    );

    test(
      "take no success for a failed own prompt from a later foreign one",
      /** The control is the own failure before the other client acts. */
      async function refuseForeignSuccess() {
        await prepareExecution();

        const provider = refusingProvider();

        provider.answerWith({
          status: 400,
          refuses: firstRequest,
        });

        await withLoopbackService(
          {
            homePath: realpathSync,
            setup: inputSetup,
            respond: provider.respond,
            ...stdioService,
          },
          /** Let the own prompt fail and the foreign one succeed. */
          async function succeedAfterFailure({ baseUrl, directory, headers }) {
            const options = usingModel(serviceOptions(baseUrl, directory, headers, fetch), "all");

            const session = await database().runPromise(sessionCalls(options).create);

            const work = workCalls(options, session);

            await database().runPromise(work.submit);

            const control = await database().runPromise(settled(work.observe));

            const other = otherClient(options);

            await other.session.prompt({
              sessionID: session,
              text: "foreign",
              delivery: "queue",
            });

            await historyWhen(other, session, hasTwoSettledPrompts);

            const row = await database().runPromise(nameState(work.observe));

            expectRecoveryResult(
              {
                control: control.state,
                row,
              },
              {
                control: "failed",
                row: "UnknownOutcome",
              },
            );
          },
        );
      },
    );

    test(
      "send the own prompt once when a foreign prompt with the same text arrives first",
      /** The control uses the same transport without the foreign prompt. */
      async function sendBesideForeignPrompt() {
        await prepareExecution();

        await recoveryFixture(
          /** Send the foreign prompt at the moment the own one leaves Tessera. */
          async function interleavePrompts(service, { promptTraffic }) {
            const other = otherClient(service.options);

            const control = await ownPromptRun(service.options, operationFor("control"));

            const raced = await ownPromptRun(
              {
                ...service.options,
                fetch: precededByForeignPrompt(service.options.fetch ?? fetch, other),
              },
              target,
            );

            await historyWhen(other, raced.session, hasTwoSettledPrompts);

            const row = await database().runPromise(nameState(raced.work.observe));

            const resent = await database().runPromise(nameOutcome(raced.work.submit));

            expectRecoveryResult(
              {
                control: control.state,
                row,
                resent,
                prompts: promptTraffic().attempts,
              },
              {
                control: "completed",
                row: "UnknownOutcome",
                resent: "UnknownOutcome",
                prompts: 2,
              },
            );
          },
          "complete",
        );
      },
    );

    test(
      "prove nothing from a compacted history",
      /** The control is the own result before the compaction. The second session never had one. */
      async function compactSessions() {
        await withPromptedSession(
          "complete",
          /** Compact a finished session and a session with foreign work only. */
          async function compactBoth({ options, other, session, work }) {
            const before = await database().runPromise(settled(work.observe));

            await compacted(other, session);

            const after = await database().runPromise(nameState(work.observe));

            const unprompted = operationFor("unprompted");

            const empty = await database().runPromise(sessionCalls(options, unprompted).create);

            await other.session.prompt({
              sessionID: empty,
              text: "foreign",
              delivery: "queue",
            });

            await historyWhen(other, empty, isSettled);

            await compacted(other, empty);

            const row = await database().runPromise(
              nameState(workCalls(options, empty, undefined, unprompted).observe),
            );

            expectRecoveryResult(
              {
                before: before.state,
                after,
                row,
              },
              {
                before: "completed",
                after: "UnknownOutcome",
                row: "UnknownOutcome",
              },
            );
          },
        );
      },
    );

    test(
      "take no success from undone work and send no second prompt",
      /** A cleared undo gives the own work back, a committed one removes it. */
      async function refuseUndoneWork() {
        await withPromptedSession(
          "complete",
          /** Stage, clear, stage again and commit the undo of the own prompt. */
          async function undoPrompt({ other, session, work, promptTraffic }) {
            const control = await database().runPromise(settled(work.observe));

            const [first] = await historyWhen(other, session, isSettled);

            assert(first);

            const undo = {
              sessionID: session,
              messageID: first.id,
            };

            await other.session.revert.stage(undo);

            const staged = await database().runPromise(nameState(work.observe));

            const resent = await database().runPromise(nameOutcome(work.submit));

            await other.session.revert.clear({
              sessionID: session,
            });

            const cleared = await database().runPromise(nameState(work.observe));

            await other.session.revert.stage(undo);

            await other.session.revert.commit({
              sessionID: session,
            });

            const committed = await database().runPromise(nameState(work.observe));

            const repeated = await database().runPromise(nameOutcome(work.submit));

            expectRecoveryResult(
              {
                control: control.state,
                staged,
                resent,
                cleared,
                committed,
                repeated,
                prompts: promptTraffic().attempts,
              },
              {
                control: "completed",
                staged: "UnknownOutcome",
                resent: "UnknownOutcome",
                cleared: "completed",
                committed: "UnknownOutcome",
                repeated: "UnknownOutcome",
                prompts: 1,
              },
            );
          },
        );
      },
    );

    /** Save the execution that every Tessera operation of a case belongs to. */
    async function prepareExecution() {
      await database().runPromise(migrate);

      await database().runPromise(start);

      await database().runPromise(migrateOperations);
    }

    /** Create a Tessera session, send its own prompt and hand it to one case. */
    async function withPromptedSession(
      reply: "hold" | "complete",
      run: (prompted: Prompted) => Promise<void>,
    ) {
      await prepareExecution();

      await recoveryFixture(
        /** Prompt through the counted transport, then let another client act. */
        async function promptSession(service, { promptTraffic }) {
          const { options, finish, calls, waitForRequest } = service;

          const session = await database().runPromise(sessionCalls(options).create);

          const work = workCalls(options, session);

          await database().runPromise(work.submit);

          await run({
            options,
            session,
            work,
            other: otherClient(options),
            promptTraffic,
            finish,
            calls,
            waitForRequest,
          });
        },
        reply,
      );
    }

    /** Create, prompt and settle one operation, and keep what a later read needs. */
    async function ownPromptRun(options: Options, operation: typeof target) {
      const session = await database().runPromise(sessionCalls(options, operation).create);

      const work = workCalls(options, session, undefined, operation);

      await database().runPromise(nameOutcome(work.submit));

      const state = await database().runPromise(nameState(settled(work.observe)));

      return {
        session,
        work,
        state,
      };
    }
  },
);

/** What one case holds after Tessera sent its own prompt. */
type Prompted = {
  /** Supply the options of the Tessera client. */
  readonly options: Options;

  /** Identify the saved session. */
  readonly session: string;

  /** Act on the own operation. */
  readonly work: ReturnType<typeof workCalls>;

  /** Act as another client, which the prompt count leaves out. */
  readonly other: OpenCodeClient;

  /** Count the prompts that left Tessera. */
  readonly promptTraffic: () => {
    /** Count the attempts to send a prompt. */
    readonly attempts: number;
  };

  /** Release the held model reply. */
  readonly finish: () => void;

  /** Count the requests that reached the model. */
  readonly calls: () => number;

  /** Wait for the only model request. */
  readonly waitForRequest: () => Promise<void>;
};

/** Build the client of another program, which uses a transport of its own. */
function otherClient({ baseUrl, headers }: Options) {
  return OpenCode.make({
    baseUrl,
    headers,
    fetch,
  });
}

/** Send a prompt with the same text from the other client just before each own prompt. */
function precededByForeignPrompt(send: typeof fetch, other: OpenCodeClient) {
  /** Forward the request after the foreign prompt, if it is a prompt. */
  async function transport(...args: Parameters<typeof fetch>) {
    const request = new Request(...args);

    const path = new URL(request.url).pathname;

    const sendsPrompt = request.method === "POST" && path.endsWith("/prompt");

    if (sendsPrompt) {
      await other.session.prompt({
        sessionID: decodeURIComponent(path.split("/").at(-2) ?? ""),
        text: "probe",
        delivery: "queue",
      });
    }

    return send(request);
  }

  return transport;
}

/** Name the state of an observation, or the reason why there is none. */
function nameState<R>(
  observation: Effect.Effect<
    {
      /** Give the latest state of the session. */
      readonly state: string;
    },
    {
      /** Give the public category of the failure. */
      readonly reason: string;
    },
    R
  >,
) {
  return observation.pipe(
    Effect.match({
      /** Keep only the public category. */
      onFailure: ({ reason }) => reason,

      /** Keep only the state, because the completion names the latest message. */
      onSuccess: ({ state }) => state,
    }),
  );
}

/** The messages of one session, as another client reads them. */
type Messages = Awaited<ReturnType<OpenCodeClient["message"]["list"]>>["data"];

/** Read the messages until they are ready, within a bounded number of reads. */
function historyWhen(
  client: OpenCodeClient,
  session: string,
  ready: (messages: Messages) => boolean,
) {
  /** Read all messages of these short sessions in one page. */
  async function readMessages() {
    const page = await client.message.list({
      sessionID: session,
      limit: 50,
      order: "asc",
    });

    return page.data;
  }

  /** Read again while the messages are not ready. */
  function isPending(messages: Messages) {
    return !ready(messages);
  }

  return Effect.runPromise(
    Effect.promise(readMessages).pipe(
      Effect.repeat({
        while: isPending,
        times: 100,
        schedule: Schedule.spaced(100),
      }),
    ),
  );
}

/** Tell whether the last work of the session has ended. */
function isSettled(messages: Messages) {
  return messages.at(-1)?.type === "idle";
}

/** Tell whether both the own and the foreign prompt were run to the end. */
function hasTwoSettledPrompts(messages: Messages) {
  /** Count only prompts. */
  function isPrompt(message: Messages[number]) {
    return message.type === "user";
  }

  return messages.filter(isPrompt).length === 2 && isSettled(messages);
}

/** Tell whether a compaction is in the messages and has ended. */
function isCompacted(messages: Messages) {
  /** Find the entry of the compaction. */
  function isCompaction(message: Messages[number]) {
    return message.type === "compaction";
  }

  return messages.some(isCompaction) && isSettled(messages);
}

/** Compact a session from another client and wait for the end. */
async function compacted(client: OpenCodeClient, session: string) {
  await client.session.compact({
    sessionID: session,
  });

  await historyWhen(client, session, isCompacted);
}

/** Wait until this many requests reached the model, within a bounded number of checks. */
function requestsReached(calls: () => number, count: number) {
  /** Check again while requests are missing. */
  function isMissing(observed: number) {
    return observed < count;
  }

  return Effect.runPromise(
    Effect.sync(calls).pipe(
      Effect.repeat({
        while: isMissing,
        times: 100,
        schedule: Schedule.spaced(100),
      }),
    ),
  );
}

/** Compare a whole recovery result. */
function expectRecoveryResult(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Choose which requests the provider refuses and how. */
type Refusal = {
  /** Answer with this HTTP status. */
  readonly status: number;

  /** Name the error, as providers do for a full window. */
  readonly code?: string;

  /** Tell by its number, counted from 1, whether a request is refused. */
  readonly refuses: (request: number) => boolean;
};

/** Refuse each request. */
function everyRequest() {
  return true;
}

/** Refuse only the request that carries the prompt first. */
function firstRequest(request: number) {
  return request === 1;
}

/** Answer with an HTTP error in the form of the model endpoint. */
function refuseRequest(response: ServerResponse, { status, code }: Refusal) {
  response.writeHead(status, {
    "content-type": "application/json",
  });

  response.end(
    JSON.stringify({
      error: {
        message: "Refused by the fixture",
        type: "invalid_request_error",
        code,
      },
    }),
  );
}

/** Refuse or answer as the running case asks, and keep the requests of that case. */
function refusingProvider() {
  let refusal: Refusal | undefined;

  let bodies: string[] = [];

  /** Read the whole request before deciding about it. */
  async function respond(request: IncomingMessage, response: ServerResponse) {
    let body = "";

    for await (const chunk of request) {
      body += chunk;
    }

    bodies.push(body);

    if (refusal?.refuses(bodies.length)) {
      refuseRequest(response, refusal);
    } else {
      complete(response, textReply());
    }
  }

  /** Begin a case with its own refusal and an empty list of requests. */
  function answerWith(next: Refusal | undefined) {
    refusal = next;

    bodies = [];
  }

  /** Say for each request what it holds of the image. */
  function received(image: Attachment) {
    /** Look for the bytes first, then for the note that OpenCode puts in their place. */
    function nameImage(body: string) {
      if (body.includes(Buffer.from(image.bytes).toString("base64"))) {
        return "the image";
      }

      return body.includes("[image/png omitted]") ? "a note that the image is omitted" : "no image";
    }

    return bodies.map(nameImage);
  }

  return {
    respond,
    answerWith,
    received,
  };
}

/** One file of a prompt receipt, as far as these cases change it. */
const receiptFile = S.Struct({
  /** Hold the content in base64. */
  data: S.String,

  /** Name the media type. */
  mime: S.String,
});

/** Receive one file of a prompt receipt. */
type ReceiptFile = typeof receiptFile.Type;

/** A prompt reply that lists the files that the service kept. */
const promptReply = S.Struct({
  /** Hold the receipt. */
  data: S.Struct({
    /** Hold what the service kept of the prompt. */
    payload: S.Struct({
      /** List the kept files in their order. */
      files: S.Array(receiptFile),
    }),
  }),
});

/** Leave the receipt as the service sent it. */
function keepFiles(files: readonly ReceiptFile[]) {
  return files;
}

/** Give the first file other bytes. */
function replaceContent([first, ...rest]: readonly ReceiptFile[]) {
  return [
    {
      ...first,
      data: Buffer.from("other").toString("base64"),
    },
    ...rest,
  ];
}

/** Give the first file another media type. */
function replaceType([first, ...rest]: readonly ReceiptFile[]) {
  return [
    {
      ...first,
      mime: "image/jpeg",
    },
    ...rest,
  ];
}

/** List the files backwards. */
function reverseFiles(files: readonly ReceiptFile[]) {
  return files.toReversed();
}

/** Leave one file out. */
function dropLastFile(files: readonly ReceiptFile[]) {
  return files.slice(0, -1);
}

/** Leave every file out. */
function dropFiles() {
  return [];
}

/** Change the files in the reply of a prompt and keep every other field. */
function changedReceipt(send: typeof fetch, change: (files: readonly ReceiptFile[]) => unknown) {
  /** Forward every reply except that of a prompt. */
  async function transport(...args: Parameters<typeof fetch>) {
    const request = new Request(...args);

    const response = await send(request);

    if (!new URL(request.url).pathname.endsWith("/prompt")) {
      return response;
    }

    const reply: unknown = await response.json();

    // The check keeps the original object, so fields that the schema does not name survive.
    assert(S.is(promptReply)(reply));

    return Response.json({
      ...reply,
      data: {
        ...reply.data,
        payload: {
          ...reply.data.payload,
          files: change(reply.data.payload.files),
        },
      },
    });
  }

  return transport;
}

/** What the adapter reports about a model, or nothing for a model that is not listed. */
type DeclaredMedia =
  /** The service lists the configured model. */
  | {
      /** Name the media types that the model takes. */
      readonly types: readonly string[];
      /** Count the tokens of the window. */
      readonly context: number;
      /** Count the tokens kept for the reply. */
      readonly output: number;
    }
  /** The service does not list the configured model. */
  | undefined;

/** Each model of the input fixture with its expected declaration, types sorted by name. */
const declaredMedia: readonly (readonly [string, DeclaredMedia])[] = [
  [
    "all",
    {
      types: ["application/pdf", "image/jpeg", "image/png"],
      context: 32000,
      output: 4000,
    },
  ],
  [
    "picture",
    {
      types: ["image/jpeg", "image/png"],
      context: 16000,
      output: 2000,
    },
  ],
  [
    "words",
    {
      types: [],
      context: 8000,
      output: 1000,
    },
  ],
  ["absent", undefined],
];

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

/** Prepare session creation and lookup for one target. */
function sessionCalls(options: Options, operation = target) {
  const layer = openCode(options);

  return {
    create: Sessions.use(
      /** Create the target's only session. */
      function createSession(sessions) {
        return sessions.create(operation);
      },
    ).pipe(Effect.provide(layer)),

    locate: Sessions.use(
      /** Find the target's session without creating one. */
      function locateSession(sessions) {
        return sessions.locate(operation);
      },
    ).pipe(Effect.provide(layer)),
  };
}

/** Name what a reconciliation must find, without the bytes. */
function describePart({ digest, type }: Attachment) {
  return {
    digest,
    type,
  };
}

/** Prepare dispatch and both observation services for one session of one target. */
function workCalls(
  options: Options,
  session: string,
  inputs?: readonly Attachment[],
  operation = target,
) {
  const layer = openCode(options);

  const work = {
    target: operation,
    session,
    ...(inputs
      ? {
          inputs: inputs.map(describePart),
        }
      : {}),
  };

  return {
    submit: submit(session, inputs, operation).pipe(Effect.provide(layer)),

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

/** One input as a submission carries it. */
type Attachment = {
  /** Identify the bytes by their lowercase SHA-256 digest. */
  readonly digest: string;

  /** Name the media type of the bytes. */
  readonly type: InputType;

  /** Supply the content. */
  readonly bytes: Uint8Array;
};

/** Compute a digest independently of the adapter. */
function digestOf(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Attach synthetic bytes under their own digest. */
function attachment(type: InputType, bytes: Uint8Array): Attachment {
  return {
    digest: digestOf(bytes),
    type,
    bytes,
  };
}

/** Frame one PNG chunk with its length, name and CRC. */
function pngChunk(name: string, data: Uint8Array) {
  const body = Buffer.concat([Buffer.from(name), data]);

  const frame = Buffer.alloc(body.length + 8);

  frame.writeUInt32BE(data.length, 0);

  body.copy(frame, 4);

  frame.writeUInt32BE(crc32(body), body.length + 4);

  return frame;
}

/** Build a PNG with one gray pixel. */
function syntheticPng() {
  // Width 1, height 1, 8 bits of gray without interlacing.
  const header = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0]);

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(Buffer.from([0, 0]))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Build a baseline JPEG with one gray pixel, which a decoder accepts. */
function syntheticJpeg() {
  // Each Huffman table holds one code of one bit, for the symbol 0.
  const table = [1, ...Array<number>(15).fill(0), 0];

  return Buffer.from([
    ...[0xff, 0xd8],
    ...[0xff, 0xdb, 0, 67, 0, ...Array<number>(64).fill(1)],
    ...[0xff, 0xc0, 0, 11, 8, 0, 1, 0, 1, 1, 1, 0x11, 0],
    ...[0xff, 0xc4, 0, 20, 0x00, ...table],
    ...[0xff, 0xc4, 0, 20, 0x10, ...table],
    ...[0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0],
    ...[0x3f, 0xff, 0xd9],
  ]);
}

/** Build a PDF with one empty page. */
function syntheticPdf() {
  return Buffer.from(
    [
      "%PDF-1.7",
      "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
      "2 0 obj << /Type /Pages /Count 1 /Kids [3 0 R] >> endobj",
      "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 72 72] >> endobj",
      "trailer << /Root 1 0 R >>",
      "startxref",
      "9",
      "%%EOF",
      "",
    ].join("\n"),
  );
}

/** Build one input of each type. */
function syntheticInputs() {
  return {
    png: attachment("image/png", syntheticPng()),
    jpeg: attachment("image/jpeg", syntheticJpeg()),
    pdf: attachment("application/pdf", syntheticPdf()),
  };
}

/** The part of the fixture configuration that the declared models keep. */
const fixtureProvider = S.Struct({
  /** Hold the only provider of the fixture. */
  providers: S.Struct({
    /** Describe the loopback provider. */
    probe: S.Struct({
      /** Name the variable with the synthetic key. */
      env: S.Array(S.String),

      /** Name the provider package. */
      package: S.String,

      /** Hold the address of the loopback endpoint. */
      settings: S.Struct({
        /** Give the address that was bound for this service. */
        baseURL: S.String,
      }),
    }),
  }),
});

/** Declare one model with its input types and limits. */
function declaredModel(id: string, input: readonly string[], context: number, output: number) {
  return {
    modelID: id,
    capabilities: {
      tools: true,
      input,
      output: ["text"],
    },
    limit: {
      context,
      output,
    },
  };
}

/** Declare three models that differ in their input types and limits. */
function inputSetup(home: string, directory: string, model: object) {
  const { providers } = S.decodeUnknownSync(fixtureProvider)(model);

  return configureModel(home, directory, {
    model: "probe/all",
    providers: {
      probe: {
        ...providers.probe,
        models: {
          all: declaredModel("all", ["text", "image", "pdf"], 32000, 4000),
          picture: declaredModel("picture", ["text", "image"], 16000, 2000),
          words: declaredModel("words", ["text"], 8000, 1000),
        },
      },
    },
  });
}

/** Select one of the declared models. */
function usingModel(options: Options, id: string): Options {
  return {
    ...options,
    model: {
      providerID: "probe",
      id,
    },
  };
}

/** Answer every model request with plain text and keep its body. */
function modelRecorder() {
  const bodies: string[] = [];

  /** Keep the body and call no tool. */
  function respond(body: string) {
    bodies.push(body);

    return undefined;
  }

  const scenario: Scenario = {
    setup: inputSetup,
    respond,
  };

  return {
    scenario,

    /** Copy the bodies that have arrived so far. */
    bodies: () => [...bodies],
  };
}

/** Give a separate operation and attempt to each case of one service. */
function operationFor(name: string) {
  return S.decodeUnknownSync(Target)({
    ...target,
    attemptId: `ATTEMPT-${name}`,
    operationId: `OP-${name}`,
  });
}

/** Ask the adapter what the configured model takes. */
function readMedia(options: Options) {
  return Dispatch.use(
    /** An adapter without the method takes no inputs, which this service contradicts. */
    function readSelectedModel(dispatch) {
      return dispatch.media
        ? dispatch.media(target)
        : Effect.die(Error("The adapter reports no media"));
    },
  ).pipe(Effect.provide(openCode(options)));
}

/** Record the method, path and body of every request to the service. */
function recordedRequests(send: typeof fetch) {
  const sent: {
    /** Join the method and the path. */
    readonly line: string;
    /** Keep the body as it leaves the adapter. */
    readonly body: string;
  }[] = [];

  /** Copy the request before sending it. */
  async function transport(...args: Parameters<typeof fetch>) {
    const request = new Request(...args);

    sent.push({
      line: `${request.method} ${new URL(request.url).pathname}`,
      body: await request.clone().text(),
    });

    return send(request);
  }

  return {
    transport,

    /** Copy the requests that were sent so far. */
    requests: () => [...sent],
  };
}

/** The messages of a model request. */
const modelRequest = S.Struct({
  /** Hold the messages in their order. */
  messages: S.Array(
    S.Struct({
      /** Name the author. */
      role: S.String,

      /** Hold one string or a list of parts. */
      content: S.optionalKey(S.Unknown),
    }),
  ),
});

/** Tell the messages of the user from the others. */
function isUserMessage({
  role,
}: {
  /** Name the author. */
  readonly role: string;
}) {
  return role === "user";
}

/** Read the content of the last user message that the model received. */
function promptContent(body: string | undefined) {
  assert(body);

  const { messages } = S.decodeUnknownSync(modelRequest)(JSON.parse(body));

  return messages.filter(isUserMessage).at(-1)?.content;
}

/** Encode the bytes as the model has to receive them. */
function dataUrl({ type, bytes }: Attachment) {
  return `data:${type};base64,${Buffer.from(bytes).toString("base64")}`;
}

/** Name the part that the model receives for the input at this position. */
function modelPart(input: Attachment, index: number) {
  if (input.type === "application/pdf") {
    return {
      type: "file",
      file: {
        file_data: dataUrl(input),
        filename: `input-${index + 1}.pdf`,
      },
    };
  }

  return {
    type: "image_url",
    image_url: {
      url: dataUrl(input),
    },
  };
}

/** Put the text first and the inputs after it in their order. */
function modelContent(inputs: readonly Attachment[]) {
  return [
    {
      type: "text",
      text: "probe",
    },
    ...inputs.map(modelPart),
  ];
}

/** Compare the content of the user message with the whole expected value. */
function expectPromptContent(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}
