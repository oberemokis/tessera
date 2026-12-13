import { Effect, Layer, Result, Schema as S } from "effect";
import { expect, test } from "vitest";
import { negotiate, type Stage } from "./negotiation.ts";
import {
  AgentRuntime,
  Cancellation,
  Dispatch,
  Observation,
  Reconciliation,
  Sessions,
  RuntimeFailure,
  Target,
  type Offer,
} from "./runtime.ts";

const target = S.decodeUnknownSync(Target)({
  projectId: "PROJECT-a",
  runId: "RUN-one",
  executionId: "EXEC-one",
  stageId: "STAGE-build",
  attemptId: "ATTEMPT-one",
  operationId: "OP-one",
  workspace: "left",
  snapshot: "tree",
});
const stage: Stage = {
  target,
  required: ["tools"],
  optional: ["usage"],
  permitted: ["tools", "usage"],
  hard: {},
};

function offer(phase: "entry" | "resume" = "entry"): Offer {
  return { target, phase, capabilities: ["tools"], hard: { calls: 4 }, estimates: { tokens: 30 } };
}

function check(request: Stage, report: Offer) {
  return Effect.runPromise(
    negotiate(request, "entry").pipe(
      Effect.provideService(AgentRuntime, { probe: () => Effect.succeed(report) }),
    ),
  );
}

test("expose missing usage and refuse to turn estimates or reports into enforceable budgets", async () => {
  const optional = await check(stage, offer());
  expect(optional).toMatchObject({
    ready: true,
    optionalGaps: ["usage"],
    estimates: { tokens: 30 },
  });

  const limited = { ...stage, hard: { tokens: 100 } };
  expect(await check(limited, offer())).toMatchObject({
    ready: false,
    optionalGaps: ["usage"],
    unsupported: ["tokens"],
  });

  const reporting = { ...offer(), capabilities: ["tools", "usage"] };
  expect(await check(limited, reporting)).toMatchObject({
    ready: false,
    optionalGaps: [],
    unsupported: ["tokens"],
  });
});

test("reprobe on resume and separate session loading from confirmed termination", async () => {
  const request = {
    ...stage,
    required: ["confirmCancellation"],
    permitted: ["confirmCancellation", "loadSession", "usage"],
    hard: { calls: 2 },
  };
  const run = Effect.gen(function* () {
    const entry = yield* negotiate(request, "entry");
    const resume = yield* negotiate(request, "resume");

    return { entry, resume };
  });
  const result = await Effect.runPromise(
    run.pipe(
      Effect.provideService(AgentRuntime, {
        probe: (_, phase) =>
          Effect.succeed(
            phase === "entry"
              ? { ...offer(phase), capabilities: ["confirmCancellation", "usage"] }
              : { ...offer(phase), capabilities: ["loadSession"], hard: {} },
          ),
      }),
    ),
  );

  expect(result.entry).toMatchObject({ ready: true, hard: { calls: 2 }, optionalGaps: [] });
  expect(result.resume).toMatchObject({
    ready: false,
    missing: ["confirmCancellation"],
    optionalGaps: ["usage"],
    unsupported: ["calls"],
  });
});

test("never grant a capability from runtime support alone", async () => {
  const report = { ...offer(), capabilities: ["tools", "usage", "write"] };
  const restricted = await check({ ...stage, permitted: ["tools"] }, report);

  expect(restricted).toMatchObject({ ready: true, enabled: ["tools"], optionalGaps: ["usage"] });
  expect(await check({ ...stage, permitted: [] }, report)).toMatchObject({
    ready: false,
    denied: ["tools"],
  });
});

test("reject reports for another checkout, attempt or phase and malformed ceilings", async () => {
  for (const report of [
    { ...offer(), target: { ...target, workspace: "right" } },
    { ...offer(), target: { ...target, snapshot: "different" } },
    { ...offer(), target: S.decodeUnknownSync(Target)({ ...target, attemptId: "ATTEMPT-new" }) },
    offer("resume"),
    { ...offer(), hard: { calls: NaN } },
    { ...offer(), sdk: "wire" },
  ]) {
    await expect(check(stage, report)).rejects.toMatchObject({ reason: "InvalidReport" });
  }

  await expect(check({ ...stage, hard: { tokens: -1 } }, offer())).rejects.toMatchObject({
    reason: "InvalidStage",
  });
});

test("retain the tighter runtime ceiling and a zero cost constraint", async () => {
  const report = { ...offer(), hard: { calls: 2, cost: 10 }, estimates: { cost: 0.2 } };
  const result = await check({ ...stage, hard: { calls: 20, cost: 0 } }, report);

  expect(result).toMatchObject({
    ready: true,
    hard: { calls: 2, cost: 0 },
    estimates: { cost: 0.2 },
  });
});

test("propagate a failed probe without inferring support from the last session", async () => {
  const result = await Effect.runPromise(
    Effect.result(
      negotiate(stage, "resume").pipe(
        Effect.provideService(AgentRuntime, {
          probe: () => Effect.fail(new RuntimeFailure({ reason: "Unavailable" })),
        }),
      ),
    ),
  );

  expect(Result.isFailure(result) && result.failure.reason).toBe("Unavailable");
});

// Two incompatible external session representations stay behind the same Effect keys.
function adapter<A>(create: () => A, externalId: (value: A) => string) {
  const sessions = new Map<string, A>();
  const accepted = new Set<string>();

  return Layer.mergeAll(
    Layer.succeed(AgentRuntime, { probe: () => Effect.succeed(offer()) }),
    Layer.succeed(Sessions, {
      create: (scope) =>
        Effect.sync(() => {
          const session = create();
          sessions.set(scope.operationId, session);

          return externalId(session);
        }),
      locate: (scope) =>
        Effect.sync(() => {
          const session = sessions.get(scope.operationId);

          return session === undefined ? undefined : externalId(session);
        }),
    }),
    Layer.succeed(Dispatch, {
      submit: (request) =>
        Effect.sync(() => {
          if (request.payload === "check" && request.hard.calls === 4)
            accepted.add(request.target.operationId);
        }),
    }),
    Layer.succeed(Observation, {
      observe: (work) =>
        Effect.succeed(
          accepted.has(work.target.operationId) ? { state: "running" } : { state: "unknown" },
        ),
    }),
    Layer.succeed(Cancellation, { cancel: () => Effect.succeed("requested") }),
    Layer.succeed(Reconciliation, {
      reconcile: (work) =>
        Effect.succeed(
          accepted.has(work.target.operationId)
            ? { state: "completed", reference: "report:1" }
            : { state: "unknown" },
        ),
    }),
  );
}

const procedure = Effect.gen(function* () {
  const route = yield* negotiate(stage, "entry");
  if (!route.ready) return "blocked";

  const sessions = yield* Sessions;
  const session = yield* sessions.create(target);
  const work = { target, session };
  const dispatch = yield* Dispatch;
  yield* dispatch.submit({ ...work, payload: "check", hard: route.hard, enabled: route.enabled });

  const located = yield* sessions.locate(target);
  if (located !== session) return "missing";

  const observer = yield* Observation;
  const progress = yield* observer.observe(work);
  if (progress.state !== "running") return "unexpected";

  const resolver = yield* Reconciliation;

  return yield* resolver.reconcile(work);
});

test("replace the adapter without changing the specification or acceptance predicate", async () => {
  const numeric = adapter(
    () => 42,
    (id) => String(id),
  );
  const object = adapter(
    () => ({ handle: "remote" }),
    (session) => session.handle,
  );

  for (const services of [numeric, object]) {
    const result = await Effect.runPromise(procedure.pipe(Effect.provide(services)));

    expect(result).toEqual({ state: "completed", reference: "report:1" });
  }
});
