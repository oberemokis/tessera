import { Effect, Result, Schedule, Schema as S } from "effect";
import { expect, test } from "vitest";
import { postgresSuite } from "../state/postgres-fixture.ts";
import { migrate } from "../state/migrations.ts";
import { startExecution } from "../state/postgres.ts";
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
import { fixture } from "./service-fixture.ts";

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
const idle = { type: "idle", id: "i", outcome: "succeeded" };

test("deduplicate ordered observations without treating history alone as completion", () => {
  const record = history(target, [user, user, idle, idle]);

  expect(record?.ids).toEqual(["u", "i"]);
  expect(record?.outcome).toBe("succeeded");
});

test("reject missing IDs, foreign prompts, conflicting observations and ambiguous order", () => {
  for (const messages of [
    [{ ...user, id: "" }],
    [{ ...user, metadata: {} }],
    [user, { ...user, id: "another" }],
    [idle, user],
    [user, idle, { ...idle, outcome: "failed" }],
    [user, { type: "assistant", id: "a" }, user],
    [user, { ...idle, id: undefined }],
    [user, { ...idle, outcome: "unknown" }],
  ]) {
    expect(history(target, messages)).toBeUndefined();
  }
});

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
  (command) =>
    Effect.succeed({
      projectId: command.projectId,
      actorId: command.actorId,
      target: command.taskId,
      policy: "v1",
      reason: "allow",
    }),
);

const stage = {
  target,
  required: ["loadSession"],
  optional: ["confirmCancellation"],
  permitted: ["loadSession", "confirmCancellation"],
  hard: {},
};

function submit(session: string) {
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

const begin = Effect.gen(function* () {
  const route = yield* negotiate(stage, "entry");
  expect(route).toMatchObject({ ready: true, optionalGaps: ["confirmCancellation"] });

  const sessions = yield* Sessions;
  const session = yield* sessions.create(target);
  const attempt = Effect.result(submit(session));
  const outcomes = yield* Effect.all([attempt, attempt], { concurrency: 2 });

  for (const outcome of outcomes) {
    expect(Result.isFailure(outcome) && outcome.failure.reason).toBe("UnknownOutcome");
  }

  return session;
});

function resume(session: string) {
  return Effect.gen(function* () {
    const route = yield* negotiate({ ...stage, required: ["confirmCancellation"] }, "resume");
    expect(route).toMatchObject({ ready: false, missing: ["confirmCancellation"] });

    const sessions = yield* Sessions;
    expect(yield* sessions.locate(target)).toBe(session);
    expect((yield* Effect.result(sessions.locate({ ...target, snapshot: "other" })))._tag).toBe(
      "Failure",
    );

    const work = { target, session };
    const resolver = yield* Reconciliation;
    expect(yield* resolver.reconcile(work)).toEqual({ state: "running" });
    expect((yield* Effect.result(submit(session)))._tag).toBe("Failure");

    const observer = yield* Observation;
    expect(yield* observer.observe(work)).toEqual({ state: "running" });

    return yield* interrupt(work);
  });
}

function interrupt(work: { target: Target; session: string }) {
  return Effect.gen(function* () {
    const resolver = yield* Reconciliation;
    const cancel = yield* Cancellation;
    expect(yield* cancel.cancel(work)).toBe("requested");

    return yield* resolver.reconcile(work).pipe(
      Effect.repeat({
        while: (r) => r.state !== "cancelled",
        times: 30,
        schedule: Schedule.spaced(100),
      }),
    );
  });
}

postgresSuite("OpenCode service", ({ database, reconnect }) => {
  test("reattach through a new client after losing a real dispatch reply", async () => {
    await database().runPromise(migrate);
    await database().runPromise(start);
    await database().runPromise(migrateOperations);

    await fixture(async (service) => {
      const first = openCode({ ...service.options, fetch: service.lossy });
      const session = await database().runPromise(begin.pipe(Effect.provide(first)));
      await service.waitForRequest();

      await reconnect();
      const { providerID, id } = service.options.model;
      const next = openCode({ ...service.options, model: { providerID, id } });
      const result = await database().runPromise(resume(session).pipe(Effect.provide(next)));

      expect(result).toEqual({ state: "cancelled" });
      expect(service.prompts()).toBe(1);
      expect(service.calls()).toBe(1);
      expect(service.dropped()).toBe(true);
    });
  }, 60000);
});
