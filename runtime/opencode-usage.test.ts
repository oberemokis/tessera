import { realpathSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Effect, Option, Result, Schedule, Schema as S } from "effect";
import { expect, test } from "vitest";
import { agentContract } from "../core/binding.ts";
import { migrate } from "../state/migrations.ts";
import { postgresSuite, type DatabaseFixture } from "../state/postgres-fixture.ts";
import { startExecution } from "../state/postgres.ts";
import { allowTestStart } from "../state/start-fixture.ts";
import {
  type BindingRequest,
  createRegistry,
  type Executor,
  recallBinding,
  type Registration,
  resolveBinding,
  useExtension,
} from "./adapters.ts";
import { claudeExecutor } from "./claude.ts";
import { configureModel, type ProviderSettings, withLoopbackService } from "./loopback-fixture.ts";
import { sessionUsage } from "./opencode-usage.ts";
import { openCode, openCodeExecutor, type Options } from "./opencode.ts";
import { migrateOperations } from "./operations.ts";
import { AgentRuntime, Dispatch, Observation, Sessions, Target } from "./runtime.ts";
import {
  awaitingSessionOutcome,
  complete,
  serviceOptions,
  stdioService,
  textReply,
} from "./service-fixture.ts";

/** The capability of the report. */
const reported = "opencode/usage-report";

/** The capabilities that both executors share. */
const shared = ["loadSession", "dispatch", "observe", "requestCancellation"];

/** Allow every action on every target. */
function allowAll() {
  return true;
}

/** Register OpenCode without contacting a service. */
function presentOpenCode() {
  return openCodeExecutor({
    baseUrl: "http://127.0.0.1:4096",
    headers: {},
    model: {
      id: "fixture",
      providerID: "probe",
    },
    allow: allowAll,
  });
}

/** Register Claude Code without starting the program. */
function presentClaude() {
  return claudeExecutor({
    executable: "/opt/claude",
    model: "haiku",
    tools: ["Read"],
    stateDirectory: "/private/claude-state",
    allow: allowAll,
  });
}

/** Register the same OpenCode as it was before the report existed. */
function olderOpenCode(): Registration<Executor> {
  const present = presentOpenCode();

  return {
    ...present,
    support: {
      ...present.support,
      capabilities: shared,
    },
  };
}

/** Select one adapter for the stage, with or without the report as a requirement. */
function selection(adapter: string, inputs: Partial<BindingRequest>): BindingRequest {
  return {
    stage: "implement",
    contract: agentContract,
    explicit: {
      adapter,
      from: ["stages.implement.adapter"],
    },
    required: [],
    optional: [],
    ...inputs,
  };
}

/** The observed facts equal the expected ones. */
function expectFacts(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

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

/** The time that one case with a real service can take. */
const caseTimeout = 60_000;

/** The report of a session that has not asked its model. */
const nothing = {
  cost: 0,
  tokens: {
    input: 0,
    output: 0,
    reasoning: 0,
    cache: {
      read: 0,
      write: 0,
    },
  },
};

/** The report of one reply with 1,500 input and 250 output tokens at 2 and 8 US dollars a million. */
const spent = {
  cost: expect.closeTo(0.005, 10),
  tokens: {
    input: 1500,
    output: 250,
    reasoning: 0,
    cache: {
      read: 0,
      write: 0,
    },
  },
};

/** Configure the fixture model with a price in US dollars per million tokens. */
function configurePricedModel(home: string, directory: string, model: ProviderSettings) {
  const { probe } = model.providers;

  return configureModel(home, directory, {
    ...model,
    providers: {
      probe: {
        ...probe,
        models: {
          fixture: {
            ...probe.models.fixture,
            cost: {
              input: 2,
              output: 8,
            },
          },
        },
      },
    },
  });
}

/** Answer each model request with plain text and a known count of tokens. */
function replyWithUsage(request: IncomingMessage, response: ServerResponse) {
  request.resume();

  complete(response, textReply(), {
    input: 1500,
    output: 250,
  });
}

/** Reach one isolated service with its priced model. */
type Scene = {
  /** Reach the service as a host does. */
  readonly options: Options;

  /** Count the requests that the model has received. */
  readonly calls: () => number;
};

/** Give one test its tables and a real service with a priced model. */
async function withPricedService(
  database: DatabaseFixture["database"],
  run: (scene: Scene) => Promise<void>,
) {
  await database().runPromise(migrate);

  await database().runPromise(start);

  await database().runPromise(migrateOperations);

  await withLoopbackService(
    {
      homePath: realpathSync,
      setup: configurePricedModel,
      respond: replyWithUsage,
      ...stdioService,
    },
    /** Hand the address of the service to the scene. */
    function useService({ baseUrl, directory, headers, calls }) {
      return run({
        options: serviceOptions(baseUrl, directory, headers, fetch),
        calls,
      });
    },
  );
}

/** Read the report of the operation, or the reason why there is none. */
const readReport = Effect.gen(
  /** Reach the service of the report as a caller with the enabled capability does. */
  function* readEnabledReport() {
    const found = yield* useExtension(sessionUsage, [reported]);

    return yield* Option.getOrThrow(found).read(target);
  },
).pipe(
  Effect.match({
    /** Keep the reason of the failure alone. */
    onFailure: ({ reason }) => reason,

    /** Keep the whole report. */
    onSuccess: (report) => report,
  }),
);

/** Read the report with an adapter of its own, as a later client does. */
function reportWith(database: DatabaseFixture["database"], options: Options) {
  return database().runPromise(readReport.pipe(Effect.provide(openCode(options))));
}

/** Create the session of the operation without a prompt. */
function createSession(database: DatabaseFixture["database"], options: Options) {
  const creation = Effect.gen(
    /** Ask the adapter for the session. */
    function* createOnly() {
      const sessions = yield* Sessions;

      return yield* sessions.create(target);
    },
  );

  return database().runPromise(creation.pipe(Effect.provide(openCode(options))));
}

/** Send the one prompt, then wait about ten seconds at most for the end of its work. */
function finishWork(database: DatabaseFixture["database"], options: Options, session: string) {
  const work = Effect.gen(
    /** Submit the prompt and read the state until it no longer changes. */
    function* submitAndAwait() {
      const dispatch = yield* Dispatch;

      yield* dispatch.submit({
        target,
        session,
        payload: "probe",
        enabled: ["loadSession"],
        hard: {},
      });

      const observer = yield* Observation;

      return yield* observer
        .observe({
          target,
          session,
        })
        .pipe(
          Effect.repeat({
            while: awaitingSessionOutcome,
            times: 100,
            schedule: Schedule.spaced(100),
          }),
        );
    },
  );

  return database().runPromise(work.pipe(Effect.provide(openCode(options))));
}

/** A JSON object with unknown fields. */
const jsonObject = S.Record(S.String, S.Unknown);

/** Change fields of the session record in an answer, which may wrap the record in `data`. */
function changeRecord(body: unknown, change: object) {
  const answer = S.decodeUnknownSync(jsonObject)(body);

  const { data } = answer;

  return S.is(jsonObject)(data)
    ? {
        ...answer,
        data: {
          ...data,
          ...change,
        },
      }
    : {
        ...answer,
        ...change,
      };
}

/** Tell whether a request reads the record of the session. */
function readsRecord(request: Request, session: string) {
  const { pathname } = new URL(request.url);

  return request.method === "GET" && pathname.endsWith(`/session/${session}`);
}

/** Pass the session record on with changed fields. Every other answer stays as it is. */
function changingTransport(session: string, change: object) {
  /** Encode the changed record again, so that even an unchanged one takes this path. */
  return async function transport(...args: Parameters<typeof fetch>) {
    const request = new Request(...args);

    const response = await fetch(request);

    if (!readsRecord(request, session)) {
      return response;
    }

    const body = changeRecord(await response.json(), change);

    return new Response(JSON.stringify(body), {
      status: response.status,
      headers: {
        "content-type": "application/json",
      },
    });
  };
}

/** Read the report through a transport that changes fields of the session record. */
function reportChanged(
  database: DatabaseFixture["database"],
  options: Options,
  session: string,
  change: object,
) {
  return reportWith(database, {
    ...options,
    fetch: changingTransport(session, change),
  });
}

/** Name the members of a service. */
function memberNames(service: object) {
  return Object.keys(service);
}

/** Look up the extension and name what its service offers. */
function offeredMembers(enabled: readonly string[]) {
  return useExtension(sessionUsage, enabled).pipe(Effect.map(Option.map(memberNames)));
}

/** Ask the adapter for the capabilities that it offers at entry. */
const probedCapabilities = Effect.gen(
  /** Probe without a session. */
  function* probeEntry() {
    const runtime = yield* AgentRuntime;

    const offer = yield* runtime.probe(target, "entry");

    return offer.capabilities;
  },
);

/** Read what both layers of the adapter offer to a caller. */
async function readOffers(database: DatabaseFixture["database"], options: Options) {
  const layer = openCode(options);

  const bound = openCodeExecutor(options).implementation.bind(
    {
      directory: options.directory,
      workspace: options.workspace,
    },
    Effect.succeed(true),
  );

  return {
    probed: await database().runPromise(probedCapabilities.pipe(Effect.provide(layer))),
    withheld: await database().runPromise(offeredMembers(shared).pipe(Effect.provide(layer))),
    enabled: await database().runPromise(
      offeredMembers([...shared, reported]).pipe(Effect.provide(layer)),
    ),
    bound: await database().runPromise(offeredMembers([reported]).pipe(Effect.provide(bound))),
  };
}

/** Keep the paths that the adapter requests. */
function recordingTransport() {
  const paths: string[] = [];

  /** Record the request before the service gets it. */
  function transport(...args: Parameters<typeof fetch>) {
    const request = new Request(...args);

    paths.push(new URL(request.url).pathname);

    return fetch(request);
  }

  /** Copy the paths that have been requested so far. */
  function requested() {
    return [...paths];
  }

  return {
    transport,
    requested,
  };
}

/** Allow every action except the one that reads work. */
function allowAllButObserve(_target: Target, action: string) {
  return action !== "observe";
}

/** End the right to observe while the record of the session is on its way. */
function endingAccess(session: string) {
  let reads = 0;

  /** Refuse to observe once the record has been answered. */
  function allow(_target: Target, action: string) {
    return action !== "observe" || reads === 0;
  }

  /** Count each answer of the record after the service has given it. */
  async function transport(...args: Parameters<typeof fetch>) {
    const request = new Request(...args);

    const response = await fetch(request);

    if (readsRecord(request, session)) {
      reads += 1;
    }

    return response;
  }

  /** Count the answers of the record. */
  function answered() {
    return reads;
  }

  return {
    allow,
    transport,
    answered,
  };
}

postgresSuite(
  "OpenCode usage report",
  /** Run the report against a real service, a scripted model and a real journal. */
  function usageReportSuite({ database }) {
    test(
      "report exactly the tokens and the cost of the own session",
      /** One service carries the report before and after the prompt and the unusable answers. */
      async function reportOwnSession() {
        await withPricedService(
          database,
          /** Read the report at each step of one operation. */
          async function reportSteps({ options, calls }) {
            const unsaved = await reportWith(database, options);
            const session = await createSession(database, options);
            const before = await reportWith(database, options);
            const offers = await readOffers(database, options);

            const ended = await finishWork(database, options, session);

            const report = await reportWith(database, options);
            const untouched = await reportChanged(database, options, session, {});
            const withoutTokens = await reportChanged(database, options, session, {
              tokens: undefined,
            });
            const negativeCost = await reportChanged(database, options, session, {
              cost: -1,
            });

            expectFacts(
              {
                unsaved,
                before,
                offers,
                state: ended.state,
                report,
                untouched,
                withoutTokens,
                negativeCost,
                calls: calls(),
              },
              {
                unsaved: "UnknownOutcome",
                before: nothing,
                offers: {
                  probed: [...shared, reported],
                  withheld: Option.none(),
                  enabled: Option.some(["read"]),
                  bound: Option.some(["read"]),
                },
                state: "completed",
                report: spent,
                untouched: spent,
                withoutTokens: "UnknownOutcome",
                negativeCost: "UnknownOutcome",
                calls: 1,
              },
            );
          },
        );
      },
      caseTimeout,
    );

    test(
      "give no numbers to a caller that may not observe",
      /** Access is checked before the first request and again after the answer of the session. */
      async function refuseWithoutAccess() {
        await withPricedService(
          database,
          /** Read one created session with three rules of access. */
          async function readWithRules({ options }) {
            const session = await createSession(database, options);
            const silent = recordingTransport();
            const counted = recordingTransport();
            const ending = endingAccess(session);

            const never = await reportWith(database, {
              ...options,
              allow: allowAllButObserve,
              fetch: silent.transport,
            });
            const allowed = await reportWith(database, {
              ...options,
              fetch: counted.transport,
            });
            const revoked = await reportWith(database, {
              ...options,
              allow: ending.allow,
              fetch: ending.transport,
            });

            expectFacts(
              {
                never,
                silent: silent.requested(),
                allowed,
                isCounted: counted.requested().length > 0,
                revoked,
                answered: ending.answered(),
              },
              {
                never: "Denied",
                silent: [],
                allowed: nothing,
                isCounted: true,
                revoked: "Denied",
                answered: 1,
              },
            );
          },
        );
      },
      caseTimeout,
    );
  },
);

test(
  "offer the report beside the lifecycle without changing the identity",
  /** The longer list of capabilities leaves the fingerprint of saved bindings as it was. */
  function declareReport() {
    const { support, identity } = presentOpenCode();

    const offer = {
      capability: sessionUsage.capability,
      capabilities: support.capabilities,
      identity: identity(),
    };

    expectFacts(offer, {
      capability: reported,
      capabilities: [...shared, reported],
      identity: ["http://127.0.0.1:4096", "probe", "fixture"],
    });
  },
);

test(
  "keep the gap of a binding that an older registration made",
  /** Recall accepts the saved binding and does not add the capability to it. */
  function keepSavedGap() {
    const older = Result.getOrThrow(createRegistry([olderOpenCode()]));
    const present = presentOpenCode();
    const newer = Result.getOrThrow(createRegistry([present]));
    const request = selection("opencode", {
      optional: [reported],
    });
    const saved = Result.getOrThrow(resolveBinding(older, request));
    const before = JSON.stringify(saved);

    const recalled = Result.getOrThrow(recallBinding(newer, saved));

    expectFacts(
      {
        gaps: saved.gaps,
        isPresent: recalled === present,
        after: JSON.stringify(saved),
      },
      {
        gaps: [reported],
        isPresent: true,
        after: before,
      },
    );
  },
);

/** Keep what a selection decided: its gaps, or the reason of its refusal. */
function decisionOf(result: ReturnType<typeof resolveBinding<Executor>>) {
  return Result.match(result, {
    /** Keep the reason and the adapter that was refused. */
    onFailure: ({ reason, adapter }) => ({
      reason,
      adapter,
    }),

    /** Keep the adapter and what it lacks. */
    onSuccess: ({ adapter, gaps }) => ({
      gaps,
      adapter,
    }),
  });
}

test.each<{
  /** Say how the stage asks for the report. */
  readonly need: string;
  /** Supply the capability lists of the request. */
  readonly inputs: Partial<BindingRequest>;
  /** Require this decision for Claude. */
  readonly onClaude: object;
}>([
  {
    need: "an optional",
    inputs: {
      optional: [reported],
    },
    onClaude: {
      adapter: "claude",
      gaps: [reported],
    },
  },
  {
    need: "a required",
    inputs: {
      required: [reported],
    },
    onClaude: {
      adapter: "claude",
      reason: "Unsupported",
    },
  },
])(
  "answer $need report on Claude without giving up OpenCode",
  /** Only the executor without the report records its absence or refuses. */
  function selectByReport({ inputs, onClaude }) {
    const registry = Result.getOrThrow(createRegistry([presentOpenCode(), presentClaude()]));

    const claude = decisionOf(resolveBinding(registry, selection("claude", inputs)));
    const openCode = decisionOf(resolveBinding(registry, selection("opencode", inputs)));

    expectFacts(
      {
        claude,
        openCode,
      },
      {
        claude: onClaude,
        openCode: {
          adapter: "opencode",
          gaps: [],
        },
      },
    );
  },
);
