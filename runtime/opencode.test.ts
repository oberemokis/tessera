import { existsSync, realpathSync } from "node:fs";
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
  Sessions,
  Target,
} from "./runtime.ts";
import { negotiate } from "./negotiation.ts";
import { openCode } from "./opencode.ts";
import { migrateOperations } from "./operations.ts";
import { history } from "./history.ts";
import { configureModel, type ProviderSettings, withLoopbackService } from "./loopback-fixture.ts";
import { expectServiceCount } from "./service-assertions.ts";
import { recoveryFixture, stdioService } from "./service-fixture.ts";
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
    function expectOriginalSession(observed: LocatedSession, expected: string) {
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
  },
);
