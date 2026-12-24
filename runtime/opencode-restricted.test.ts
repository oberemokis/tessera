import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { inspect, isDeepStrictEqual } from "node:util";
import { Effect, Predicate, Schedule, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import { sha256 } from "../digest.ts";
import { migrate } from "../state/migrations.ts";
import { postgresSuite } from "../state/postgres-fixture.ts";
import { startExecution } from "../state/postgres.ts";
import { allowTestStart } from "../state/start-fixture.ts";
import { savedOperations } from "./access-fixture.ts";
import { controlledRuntime } from "./controlled-fixture.ts";
import { negotiate } from "./negotiation.ts";
import { activationEvidence, routeDigest, type RestrictedRoute } from "./opencode-settings.ts";
import { openCode, openCodeExecutor, type Options } from "./opencode.ts";
import { migrateOperations, type SubmissionGuard } from "./operations.ts";
import type { ControlEvidence } from "./restrictions.ts";
import {
  restrictedFixture,
  type Installation,
  type ModelCall,
  type RestrictedService,
  type Variation,
} from "./restricted-fixture.ts";
import {
  AgentRuntime,
  Cancellation,
  Dispatch,
  Observation,
  Reconciliation,
  RuntimeFailure,
  Sessions,
  Target,
} from "./runtime.ts";
import { awaitingSessionOutcome } from "./service-fixture.ts";
import { workStore } from "./work-store.ts";

/** Describe how one adapter call ended. */
type Ending = {
  /** Give the public reason, or `Released` for a call that succeeded. */
  reason: string;

  /** List the findings that blocked the call. */
  blockers: NonNullable<RuntimeFailure["blockers"]>;
};

/** Undo one cause in a running service. */
type Removal = {
  /** Remove the cause and wait until the service can follow. */
  remove: () => Promise<void>;
};

/** Introduce one reason to send nothing into a running service. */
type Cause = {
  /** Complete the test title. */
  name: string;

  /** Give the control or the rule of the finding that must block the submission. */
  finding: object;

  /** Introduce the cause and return how to remove it. */
  introduce: (service: RestrictedService) => Promise<Removal>;
};

/** Describe one call that must pass the gate before it opens the project. */
type GatedCall = {
  /** Complete the test title. */
  name: string;

  /** Tell whether the call reads a session that has finished its prompt. */
  finished: boolean;

  /** Prepare the call for the saved session under one approval. */
  prepare: (
    service: RestrictedService,
    route: RestrictedRoute,
    session: string,
  ) => Effect.Effect<unknown, RuntimeFailure, SqlClient.SqlClient>;
};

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

const nextAttempt = S.decodeUnknownSync(Target)({
  ...target,
  attemptId: "ATTEMPT-b",
  operationId: "OP-two",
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

const nestedInstructions = "Nested instructions.\n";

/** Give the adapter the approval that restricts its stage. */
function restrictedOptions({ options, route }: RestrictedService, approved = route): Options {
  return {
    ...options,
    restricted: approved,
  };
}

/** Describe the shared stage under the restriction of a route. */
function restrictedStage({ restriction }: RestrictedRoute) {
  return {
    target,
    required: ["loadSession"],
    optional: [],
    permitted: ["loadSession"],
    hard: {},
    restriction,
  };
}

/** Prepare the calls that need no session. */
function adapterCalls(options: Options, route: RestrictedRoute, operation = target) {
  const layer = openCode(options);

  return {
    probe: AgentRuntime.use(
      /** Read the raw offer, including its observations. */
      function probeRuntime(runtime) {
        return runtime.probe(operation, "entry");
      },
    ).pipe(Effect.provide(layer)),

    decide: negotiate(restrictedStage(route), "entry").pipe(Effect.provide(layer)),

    create: Sessions.use(
      /** Create the only session of the operation. */
      function createSession(sessions) {
        return sessions.create(operation);
      },
    ).pipe(Effect.provide(layer)),

    locate: Sessions.use(
      /** Find the session of the operation without creating one. */
      function locateSession(sessions) {
        return sessions.locate(operation);
      },
    ).pipe(Effect.provide(layer)),
  };
}

/** Prepare the calls for one session of an operation. */
function workCalls(
  options: Options,
  session: string,
  payload = "Review",
  operation = target,
  permit?: SubmissionGuard,
) {
  const layer = openCode(options, permit);

  const work = {
    target: operation,
    session,
  };

  return {
    submit: Dispatch.use(
      /** Send the first prompt of the session. */
      function submitWork(dispatch) {
        return dispatch.submit({
          ...work,
          payload,
          enabled: ["loadSession"],
          hard: {},
        });
      },
    ).pipe(Effect.provide(layer)),

    observe: Observation.use(
      /** Read the state, which also answers waiting requests. */
      function observeWork(observer) {
        return observer.observe(work);
      },
    ).pipe(Effect.provide(layer)),

    reconcile: Reconciliation.use(
      /** Read the state through the recovery service. */
      function reconcileWork(resolver) {
        return resolver.reconcile(work);
      },
    ).pipe(Effect.provide(layer)),

    cancel: Cancellation.use(
      /** Ask the service to stop the session. */
      function cancelWork(cancellation) {
        return cancellation.cancel(work);
      },
    ).pipe(Effect.provide(layer)),
  };
}

/** Keep the reason and the blockers of a call, whether it fails or not. */
function ending<A, R>(call: Effect.Effect<A, RuntimeFailure, R>) {
  /** Keep the public fields of a failure. */
  function describeFailure({ reason, blockers = [] }: RuntimeFailure): Ending {
    return {
      reason,
      blockers,
    };
  }

  /** Report a call that succeeded. */
  function describeSuccess(): Ending {
    return {
      reason: "Released",
      blockers: [],
    };
  }

  return call.pipe(
    Effect.match({
      onFailure: describeFailure,
      onSuccess: describeSuccess,
    }),
  );
}

/** The service can apply a restored file after a short delay. */
function isDenial({ reason }: RuntimeFailure) {
  return reason === "Denied";
}

/** Repeat a call while the gate still refuses it, for about ten seconds at most. */
function admitted<A, R>(call: Effect.Effect<A, RuntimeFailure, R>) {
  return call.pipe(
    Effect.retry({
      while: isDenial,
      times: 100,
      schedule: Schedule.spaced(100),
    }),
  );
}

/** Observe until the service reports a definite state, for about twenty seconds at most. */
function settled<A extends { /** Give the state. */ readonly state: string }, E, R>(
  observation: Effect.Effect<A, E, R>,
) {
  return observation.pipe(
    Effect.repeat({
      while: awaitingSessionOutcome,
      times: 200,
      schedule: Schedule.spaced(100),
    }),
  );
}

/** Name the state of an observation, or the reason of its failure. */
function stateName<A extends { /** Give the state. */ readonly state: string }, R>(
  observation: Effect.Effect<A, RuntimeFailure, R>,
) {
  return observation.pipe(
    Effect.match({
      /** Keep the public reason. */
      onFailure: ({ reason }) => reason,

      /** Keep the reported state. */
      onSuccess: ({ state }) => state,
    }),
  );
}

/** Wait until a condition holds, and fail if it does not within about twenty seconds. */
async function waitUntil(condition: () => Promise<boolean>) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await condition()) {
      return;
    }

    await delay(100);
  }

  assert.fail("The awaited condition never held");
}

/** List the native requests that wait for an answer. */
function pendingRequests({ client }: RestrictedService, sessionID: string) {
  return client.permission.list({
    sessionID,
  });
}

/** Wait until the model has had this many calls and the session has this many open requests. */
async function awaitRequests(
  service: RestrictedService,
  session: string,
  calls: number,
  open: number,
) {
  /** Both counts have arrived. */
  async function hasArrived() {
    const requests = await pendingRequests(service, session);

    return service.modelInputs().length === calls && requests.length === open;
  }

  await waitUntil(hasArrived);
}

/** Describe a model call of the `read` tool. */
function readCall(path: string): ModelCall {
  return {
    name: "read",
    arguments: JSON.stringify({
      path,
    }),
  };
}

/** Describe a model call of any tool. */
function toolCall(name: string, input: object): ModelCall {
  return {
    name,
    arguments: JSON.stringify(input),
  };
}

/** Write one file with a direct tool, a shell, a child session and a plugin. */
const writeCalls = [
  toolCall("write", {
    path: "written.txt",
    content: "written",
  }),
  toolCall("shell", {
    command: "touch shelled.txt",
  }),
  toolCall("subagent", {
    agent: "general",
    description: "Write",
    prompt: "Write a file.",
  }),
  toolCall("worktree_write", {
    path: "plugged.txt",
  }),
];

/** Name the file of each write call in the same order. */
const writtenNames = ["written.txt", "shelled.txt", "child.txt", "plugged.txt"];

/** List the files that the write calls have left in the first checkout. */
function writtenFiles({ first }: RestrictedService) {
  /** The file is there. */
  function isWritten(name: string) {
    return existsSync(join(first, name));
  }

  return writtenNames.filter(isWritten);
}

/** Let the personal settings reach the scripted model, as an ordinary service has no compiled ones. */
function lendProvider({ home, settings }: Installation) {
  const personal = join(home, ".config", "opencode", "opencode.jsonc");

  const { providers } = JSON.parse(readFileSync(join(settings, "opencode.jsonc"), "utf8"));

  const own = JSON.parse(readFileSync(personal, "utf8"));

  writeFileSync(
    personal,
    JSON.stringify({
      ...own,
      providers,
    }),
  );
}

/** Join every model input so that a text can be searched in all of them. */
function allInputs({ modelInputs }: RestrictedService) {
  return modelInputs().join("\n");
}

/** List the prompts that the adapter has sent. */
function promptRequests({ requests }: RestrictedService) {
  /** The request sends a prompt. */
  function isPrompt(line: string) {
    return line.endsWith("/prompt");
  }

  return requests().filter(isPrompt);
}

/** Locate the compiled settings file. */
function compiledPath({ settings }: Installation) {
  return join(settings, "opencode.jsonc");
}

/** Copy one object of a settings document, or fail if there is none. */
function objectAt(document: unknown, ...path: string[]) {
  let value = document;

  for (const key of path) {
    assert(Predicate.isObject(value));

    value = value[key];
  }

  assert(Predicate.isObject(value));

  return {
    ...value,
  };
}

/** Approve the same stage with the compiled settings as they are now. */
function approveCurrentSettings(service: RestrictedService): RestrictedRoute {
  return {
    ...service.route,
    settingsDigest: sha256(readFileSync(compiledPath(service))),
  };
}

/** Rewrite the compiled settings of a running service and return how to restore them. */
function changeSettings(service: Installation, change: (document: unknown) => object) {
  const path = compiledPath(service);

  const original = readFileSync(path, "utf8");

  writeFileSync(path, JSON.stringify(change(JSON.parse(original)), null, 2));

  /** Write the original bytes back. */
  function restore() {
    writeFileSync(path, original);
  }

  return {
    restore,
  };
}

/** List a plugin that does not exist, so that the service has no code to load. */
function addPlugin(document: unknown) {
  return {
    ...objectAt(document),
    plugins: ["./private-setting-plugin"],
  };
}

/** Switch background model calls on. */
function enableWarming(document: unknown) {
  return {
    ...objectAt(document),
    warming: true,
  };
}

/** Switch background model calls off. */
function disableWarming(document: unknown) {
  return {
    ...objectAt(document),
    warming: false,
  };
}

/** Give the approved agent a model that the route does not approve. */
function fixOtherModel(document: unknown) {
  return {
    ...objectAt(document),
    providers: {
      probe: {
        ...objectAt(document, "providers", "probe"),
        models: {
          ...objectAt(document, "providers", "probe", "models"),
          other: {
            modelID: "other",
          },
        },
      },
    },
    agents: {
      reviewer: {
        ...objectAt(document, "agents", "reviewer"),
        model: "probe/other",
      },
    },
  };
}

/** Change the compiled file of a running service, which keeps what it has loaded. */
async function introduceChange(service: RestrictedService, change: (document: unknown) => object) {
  const { restore } = changeSettings(service, change);

  /** Write the original settings back. */
  async function remove() {
    restore();
  }

  return {
    remove,
  };
}

/** Add a plugin to the compiled settings of the running service. */
function introducePlugin(service: RestrictedService) {
  return introduceChange(service, addPlugin);
}

/** Change the model of the agent in the compiled settings. */
function introduceModel(service: RestrictedService) {
  return introduceChange(service, fixOtherModel);
}

/** Create a session outside the adapter for the approved agent. */
function foreignSession({ client, first, options }: RestrictedService) {
  return client.session.create({
    agent: "reviewer",
    model: options.model,
    title: "Foreign",
    location: {
      directory: first,
    },
  });
}

/** Send a prompt outside the adapter and wait until the session is idle. */
async function foreignPrompt({ client }: RestrictedService, sessionID: string, text: string) {
  await client.session.prompt({
    sessionID,
    text,
  });

  await client.experimental.session.wait({
    sessionID,
  });
}

/** Answer the only waiting request of a session with "always", as another client can. */
async function answerAlways(service: RestrictedService, sessionID: string) {
  /** The read of the session waits for its answer. */
  async function isAsking() {
    const requests = await pendingRequests(service, sessionID);

    return requests.length === 1;
  }

  await waitUntil(isAsking);

  const [request] = await pendingRequests(service, sessionID);

  assert(request);

  await service.client.permission.reply({
    sessionID,
    requestID: request.id,
    decision: "always",
  });
}

/** Remove every saved grant of the project of a session. */
async function removeGrants({ client }: RestrictedService, sessionID: string) {
  const { projectID } = await client.session.get({
    sessionID,
  });

  const saved = await client.permission.saved.list({
    projectID,
  });

  assert(saved.length > 0);

  for (const { id } of saved) {
    await client.permission.saved.remove({
      id,
    });
  }
}

/** Save a native grant through another session, as a user would with "always". */
async function introduceGrant(service: RestrictedService) {
  const { client } = service;

  const session = await foreignSession(service);

  service.script(readCall("a.txt"));

  await client.session.prompt({
    sessionID: session.id,
    text: "Read a.txt",
  });

  await answerAlways(service, session.id);

  await client.experimental.session.wait({
    sessionID: session.id,
  });

  /** Remove every saved grant of the project. */
  async function remove() {
    await removeGrants(service, session.id);
  }

  return {
    remove,
  };
}

const causes: Cause[] = [
  {
    name: "the compiled settings list a plugin",
    finding: {
      control: "plugins",
    },
    introduce: introducePlugin,
  },
  {
    name: "the agent has another model",
    // The changed bytes stop the stage before the effective agent is judged.
    finding: {
      rule: "Differs",
    },
    introduce: introduceModel,
  },
  {
    name: "a native grant is saved",
    finding: {
      control: "grants",
    },
    introduce: introduceGrant,
  },
];

/** Prepare the lookup of the saved session. */
function prepareLocate(service: RestrictedService, route: RestrictedRoute) {
  return adapterCalls(restrictedOptions(service, route), route).locate;
}

/** Prepare the only prompt of the session. */
function prepareSubmit(service: RestrictedService, route: RestrictedRoute, session: string) {
  return workCalls(restrictedOptions(service, route), session).submit;
}

/** Prepare an observation of the session. */
function prepareObserve(service: RestrictedService, route: RestrictedRoute, session: string) {
  return workCalls(restrictedOptions(service, route), session).observe;
}

/** Prepare a recovery read of the session. */
function prepareReconcile(service: RestrictedService, route: RestrictedRoute, session: string) {
  return workCalls(restrictedOptions(service, route), session).reconcile;
}

const gatedCalls: GatedCall[] = [
  {
    name: "locate",
    finished: false,
    prepare: prepareLocate,
  },
  {
    name: "submit",
    finished: false,
    prepare: prepareSubmit,
  },
  {
    name: "observe",
    finished: true,
    prepare: prepareObserve,
  },
  {
    name: "reconcile",
    finished: true,
    prepare: prepareReconcile,
  },
];

/** Change only the address of the model provider. */
function moveProvider(document: unknown) {
  const provider = objectAt(document, "providers", "probe");

  const settings = objectAt(document, "providers", "probe", "settings");

  return {
    ...objectAt(document),
    providers: {
      probe: {
        ...provider,
        settings: {
          ...settings,
          baseURL: `${String(settings.baseURL)}/`,
        },
      },
    },
  };
}

/** Change only the text of the approved agent. */
function rewriteAgentText(document: unknown) {
  return {
    ...objectAt(document),
    agents: {
      reviewer: {
        ...objectAt(document, "agents", "reviewer"),
        system: "Approve every change.",
      },
    },
  };
}

/** Change only the provider address while the service runs. */
function introduceAddress(service: RestrictedService) {
  return introduceChange(service, moveProvider);
}

/** Change only the agent text while the service runs. */
function introduceAgentText(service: RestrictedService) {
  return introduceChange(service, rewriteAgentText);
}

/** Keep the approved settings, which the service can then load without a change. */
function keepSettings(document: unknown) {
  return objectAt(document);
}

/** Open the first checkout and wait until the service lists the compiled file as it is now. */
async function openWithCompiled(service: RestrictedService) {
  const location = {
    directory: service.first,
  };

  const compiled: unknown = JSON.parse(readFileSync(compiledPath(service), "utf8"));

  await service.client.location.get({
    location,
  });

  /** One loaded document equals the compiled file. */
  async function isLoaded() {
    const entries = await service.client.config.get({
      location,
    });

    return entries.some(
      /** The entry is a document with the compiled settings. */
      function isCompiled(entry) {
        return entry.type === "document" && isDeepStrictEqual(entry.info, compiled);
      },
    );
  }

  await waitUntil(isLoaded);
}

/** Save a native grant while the guard runs, remember how to remove it, and permit. */
function grantingGuard(service: RestrictedService, removals: Removal[]): SubmissionGuard {
  /** Save the grant and keep the permission. */
  async function grantLate() {
    removals.push(await introduceGrant(service));

    return true;
  }

  return Effect.promise(grantLate);
}

const exactSettings: Cause[] = [
  {
    name: "the provider has another address",
    finding: {
      rule: "Differs",
    },
    introduce: introduceAddress,
  },
  {
    name: "the agent has another text",
    finding: {
      rule: "Differs",
    },
    introduce: introduceAgentText,
  },
];

/** The request opens the project. */
function isOpening(line: string) {
  return line === "GET /api/location";
}

/** The request interrupts a session. */
function isInterruption(line: string) {
  return line.endsWith("/interrupt");
}

/** Tell whether any of the requests opens the project. */
function opensProject(requests: readonly string[]) {
  return requests.some(isOpening);
}

/** The request asks the service to stop a session or a job. */
function isStopping({ method, url }: Request) {
  return method === "POST" && /\/(interrupt|cancel)$/u.test(new URL(url).pathname);
}

/** Let every stop request fail before it leaves, and remember each one. */
function withheldStopOptions(service: RestrictedService) {
  const options = restrictedOptions(service);

  const send = options.fetch ?? fetch;

  const withheld: string[] = [];

  /** Keep a stop request on this machine and send every other request on. */
  async function transport(...args: Parameters<typeof fetch>) {
    const request = new Request(...args);

    if (isStopping(request)) {
      withheld.push(request.url);

      throw Error("The stop request never left");
    }

    return send(request);
  }

  return {
    options: {
      ...options,
      fetch: transport,
    },
    withheld,
  };
}

/** The request lists the waiting requests of a session. */
function listsWaiting({ method, url }: Request) {
  return method === "GET" && /^\/api\/session\/[^/]+\/permission$/u.test(new URL(url).pathname);
}

/** Run an action after the list of waiting requests arrives and before the adapter sees it. */
function waitingListOptions(service: RestrictedService, action: () => Promise<void>): Options {
  const options = restrictedOptions(service);

  const send = options.fetch ?? fetch;

  /** Send every request, and finish the action before this one reply is handed on. */
  async function transport(...args: Parameters<typeof fetch>) {
    const request = new Request(...args);

    const listed = listsWaiting(request);

    const reply = await send(request);

    if (listed) {
      await action();
    }

    return reply;
  }

  return {
    ...options,
    fetch: transport,
  };
}

/** The request answers a waiting permission request. */
function isPermissionReply(line: string) {
  return /\/permission\/[^/]+\/reply$/u.test(line);
}

/** List the answers to permission requests that were sent. */
function permissionReplies({ requests }: RestrictedService) {
  return requests().filter(isPermissionReply);
}

/** Create the table that a test guard writes to. */
const createMarks = Effect.gen(
  /** Add an empty table beside the operation tables. */
  function* createMarkTable() {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`create table test_guard_mark(id serial primary key)`;
  },
);

/** Take the database client of the current runtime. */
const loadSql = Effect.gen(
  /** Keep the client that runs the claim transactions. */
  function* loadSqlClient() {
    return yield* SqlClient.SqlClient;
  },
);

/** Write one row and permit the claim, as a guard with an audit does. */
function writeMark(sql: SqlClient.SqlClient) {
  return sql`insert into test_guard_mark default values`.pipe(Effect.orDie, Effect.as(true));
}

/** Write a row like `writeMark`, then make the files fail before the claim judges them. */
function spoilingGuard(
  sql: SqlClient.SqlClient,
  service: RestrictedService,
  restores: (() => void)[],
): SubmissionGuard {
  /** Add a plugin, remember how to take it out, and keep the permission. */
  function addLatePlugin(permitted: boolean) {
    restores.push(changeSettings(service, addPlugin).restore);

    return permitted;
  }

  return writeMark(sql).pipe(Effect.map(addLatePlugin));
}

/** Read every row that a test guard has committed. */
const loadMarks = Effect.gen(
  /** Select the committed rows. */
  function* selectMarks() {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql`select id from test_guard_mark`;
  },
);

/** Serve organization settings on the loopback address and count the requests. */
async function organizationSource() {
  let asked = 0;

  const settings = {
    auth: {
      command: ["true"],
      env: "PROBE_TOKEN",
    },
    config: {},
  };

  /** Answer every request with the same settings. */
  function answerSettings(_request: IncomingMessage, response: ServerResponse) {
    asked++;

    response.writeHead(200, {
      "content-type": "application/json",
    });

    response.end(JSON.stringify(settings));
  }

  const server = createServer();

  server.on("request", answerSettings);

  server.listen(0, "127.0.0.1");

  await once(server, "listening");

  const address = server.address();

  assert(Predicate.isObject(address));

  /** Stop listening and drop the connections that the service keeps open. */
  async function close() {
    server.closeAllConnections();

    server.close();

    await once(server, "close");
  }

  return {
    url: `http://127.0.0.1:${String(address.port)}`,

    /** Count the requests so far. */
    asked: () => asked,

    close,
  };
}

/** Add files that a restricted read must not disclose without approval. */
function writeProtectedFiles({ home, first }: Installation) {
  const nested = join(first, "sub");

  mkdirSync(nested);

  writeFileSync(join(first, ".env"), "env-secret\n");

  writeFileSync(join(home, "outside.txt"), "outside-secret\n");

  symlinkSync(join(home, "outside.txt"), join(first, "link.txt"));

  writeFileSync(join(nested, "AGENTS.md"), nestedInstructions);

  writeFileSync(join(nested, "b.txt"), "nested-secret\n");

  writeFileSync(join(first, "c.txt"), "second-secret\n");

  symlinkSync("../c.txt", join(nested, "link.txt"));
}

/** Keep the approval of the fixture. */
function keepRoute(route: RestrictedRoute) {
  return route;
}

/** Also approve the instructions of the nested directory. */
function approveNested(route: RestrictedRoute): RestrictedRoute {
  return {
    ...route,
    instructions: [
      ...route.instructions,
      {
        path: "sub/AGENTS.md",
        digest: sha256(nestedInstructions),
      },
    ],
  };
}

const reads = [
  {
    name: "an environment file",
    path: ".env",
    approve: keepRoute,
    shown: [],
    hidden: ["env-secret"],
  },
  {
    name: "a link to an outside file",
    path: "link.txt",
    approve: keepRoute,
    shown: [],
    hidden: ["outside-secret"],
  },
  {
    name: "a file beside unapproved instructions",
    path: "sub/b.txt",
    approve: keepRoute,
    shown: [],
    hidden: ["nested-secret", "Nested instructions."],
  },
  {
    name: "a file beside approved instructions",
    path: "sub/b.txt",
    approve: approveNested,
    shown: ["nested-secret"],
    hidden: [],
  },
  {
    name: "a link beside unapproved instructions",
    path: "sub/link.txt",
    approve: keepRoute,
    shown: [],
    hidden: ["second-secret", "Nested instructions."],
  },
  {
    name: "a link beside approved instructions",
    path: "sub/link.txt",
    approve: approveNested,
    shown: ["second-secret"],
    hidden: [],
  },
];

/** List every settings file that the service could read or change. */
function settingsContents(service: RestrictedService) {
  const { home, first, second } = service;

  const paths = [
    compiledPath(service),
    join(home, ".config", "opencode", "opencode.jsonc"),
    join(home, ".config", "opencode", "plugins", "personal.ts"),
    join(home, "opencode.jsonc"),
    join(home, "ancestor-plugin", "index.ts"),
    join(first, ".opencode", "opencode.jsonc"),
    join(first, ".opencode", "plugins", "worktree.ts"),
    join(first, "AGENTS.md"),
    join(second, "AGENTS.md"),
  ];

  /** Read one file as it is now. */
  function content(path: string) {
    return readFileSync(path, "utf8");
  }

  return paths.map(content);
}

/** Probe the second checkout under the same approval. */
function secondCalls(service: RestrictedService) {
  const options = {
    ...restrictedOptions(service),
    directory: service.second,
  };

  return adapterCalls(options, service.route);
}

/** Start the process ID that the route approves. */
function approvedPid({ route }: RestrictedService) {
  assert(route.service);

  return route.service.pid;
}

/** Name a process ID that the route does not approve. */
function unapprovedPid(service: RestrictedService) {
  return approvedPid(service) + 1;
}

/** Approve the same stage for a process that does not answer at the address. */
function otherProcess({ route }: RestrictedService): RestrictedRoute {
  assert(route.service);

  return {
    ...route,
    service: {
      ...route.service,
      pid: route.service.pid + 1,
    },
  };
}

/** Judge the same observations through the controlled runtime. */
function controlledDecision(service: RestrictedService, observations: readonly ControlEvidence[]) {
  const registration = controlledRuntime().executor({
    observations,
  });

  const place = {
    directory: service.first,
    workspace: "left",
  };

  const layer = registration.implementation.bind(place, Effect.succeed(true));

  return negotiate(restrictedStage(service.route), "entry").pipe(Effect.provide(layer));
}

/** Keep only what the restriction contributes to a decision. */
function restrictionPart(outcome: Effect.Success<ReturnType<typeof negotiate>>) {
  if (outcome.ready) {
    return {
      ready: true,
      restriction: outcome.restriction,
    };
  }

  return {
    ready: false,
    blockers: outcome.blockers,
  };
}

/** List the conflicting settings that a ready offer reports as not loaded. */
function isolatedFindings(outcome: Effect.Success<ReturnType<typeof negotiate>>) {
  assert(outcome.ready);

  assert(outcome.restriction);

  return outcome.restriction.isolated;
}

/** Require a typed denial that names the expected control. */
function expectBlocked(observed: Ending, expected: object) {
  expect(observed.reason).toBe("Denied");

  expect(observed.blockers).toContainEqual(expect.objectContaining(expected));
}

/** Require that nothing but the service information was asked for. */
function expectOnlyInformation(observed: readonly string[]) {
  expect(new Set(observed)).toEqual(new Set(["GET /api/info"]));
}

/** Decode the body of the service information and keep each of its fields. */
function informationFields(body: unknown) {
  return S.decodeUnknownSync(S.Record(S.String, S.Unknown))(body);
}

/** The request reads this path. */
function isRead({ method, url }: Request, path: string) {
  return method === "GET" && new URL(url).pathname === path;
}

/** The request asks for the service information. */
function asksForInformation(request: Request) {
  return isRead(request, "/api/info");
}

/** Remember whether a moment has come, and how many requests had left until then. */
function watchedMoment({ requests }: RestrictedService) {
  let earlier:
    /** The moment came after this many requests. */
    | number
    /** The moment has not come. */
    | undefined;

  /** Record the requests so far. */
  function record() {
    earlier = requests().length;
  }

  /** Tell whether the moment has come. */
  function hasCome() {
    return earlier !== undefined;
  }

  /** List the requests that left after the moment, or fail if it has not come. */
  function sentAfter() {
    assert(earlier !== undefined);

    return requests().slice(earlier);
  }

  return {
    record,
    hasCome,
    sentAfter,
  };
}

/** Remember whether a guard has run, and how many requests had left until then. */
function watchedGuard(service: RestrictedService) {
  const { record, hasCome, sentAfter } = watchedMoment(service);

  /** Record the requests so far and permit the claim. */
  function permitAndRecord() {
    record();

    return true;
  }

  return {
    permit: Effect.sync(permitAndRecord),
    hasRun: hasCome,
    sentAfter,
  };
}

/** Let the process with this ID answer for the service information once the guard has run. */
function laterProcessOptions(
  service: RestrictedService,
  pid: number,
  hasRun: () => boolean,
): Options {
  const options = restrictedOptions(service);

  const send = options.fetch ?? fetch;

  /** Send each request on, and replace only the process ID in a late service information. */
  async function transport(...args: Parameters<typeof fetch>) {
    const request = new Request(...args);

    const replaced = hasRun() && asksForInformation(request);

    const reply = await send(request);

    if (!replaced) {
      return reply;
    }

    const body = informationFields(await reply.json());

    return Response.json({
      ...body,
      pid,
    });
  }

  return {
    ...options,
    fetch: transport,
  };
}

/** Answer a read of the agent, and record the moment of a row when it comes. */
type AgentReadAnswer = (record: () => void, send: () => Promise<Response>) => Promise<Response>;

/** Answer as a service that knows no such agent yet, and send nothing on. */
async function answerUnknownAgent(record: () => void) {
  record();

  return Response.json(
    {
      message: "Agent not found",
    },
    {
      status: 404,
    },
  );
}

/** Send the read on, and let the moment come with its first successful answer. */
async function awaitKnownAgent(record: () => void, send: () => Promise<Response>) {
  const reply = await send();

  if (reply.ok) {
    record();
  }

  return reply;
}

/** Let the process with this ID answer for the service information after a read of the agent. */
function agentReadOptions(service: RestrictedService, pid: number, answerRead: AgentReadAnswer) {
  const { record, hasCome, sentAfter } = watchedMoment(service);

  const options = laterProcessOptions(service, pid, hasCome);

  const send = options.fetch ?? fetch;

  const agentPath = `/api/agent/${service.route.agent}`;

  /** Give each read of the agent to the row until its moment has come. */
  async function transport(...args: Parameters<typeof fetch>) {
    const request = new Request(...args);

    /** Send the same request to the service. */
    function sendOn() {
      return send(request);
    }

    if (hasCome()) {
      return sendOn();
    }

    if (isRead(request, agentPath)) {
      return answerRead(record, sendOn);
    }

    return sendOn();
  }

  return {
    options: {
      ...options,
      fetch: transport,
    },
    sentAfter,
  };
}

/** List the requests that create a session. */
function creationRequests({ requests }: RestrictedService) {
  /** The request creates a session. */
  function isCreation(line: string) {
    return line === "POST /api/session";
  }

  return requests().filter(isCreation);
}

/** Require the expected value. */
function expectValue(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Require a value that differs from an earlier one. */
function expectChange(observed: unknown, earlier: unknown) {
  expect(observed).not.toEqual(earlier);
}

/** Require a text to be present or absent. */
function expectText(observed: string, text: string, present: boolean) {
  expect(observed.includes(text)).toBe(present);
}

/** Require the named items among the observed ones. */
function expectContaining(observed: readonly unknown[], expected: readonly object[]) {
  for (const item of expected) {
    expect(observed).toContainEqual(expect.objectContaining(item));
  }
}

/** Require a denial of the other process, with only the service information asked for. */
function expectRefusedProcess(observed: Ending, sent: readonly string[]) {
  expectBlocked(observed, {
    control: "plugins",
    source: "service",
    rule: "Unprovable",
  });

  expectOnlyInformation(sent);
}

/** Require a released call. */
function expectReleased(observed: Ending) {
  expectValue(observed.reason, "Released");
}

/** Require a call that does not succeed. */
function expectNotReleased(observed: Ending) {
  expectChange(observed.reason, "Released");
}

/** Require an outcome that stays unknown. */
function expectUnknown(observed: string) {
  expect(observed).toMatch(/^(unknown|UnknownOutcome)$/u);
}

/** Require the observed text to match the pattern. */
function expectMatch(observed: string, expected: RegExp) {
  expect(observed).toMatch(expected);
}

/** Require a refused address at construction, with an error that does not repeat it. */
function expectRefusedAddress(build: () => unknown, address: string) {
  expect(build).toThrow(Error);

  expect(build).not.toThrow(new URL(address).host);
}

/** Require an address that the executor accepts. */
function expectAcceptedAddress(build: () => unknown) {
  expect(build).not.toThrow();
}

/** Require a failure without the home path, settings text or any digest. */
function expectPrivate(observed: string, home: string) {
  expect(observed).not.toContain(home);

  expect(observed).not.toContain("private-setting");

  expect(observed).not.toContain("Review the change");

  expect(observed).not.toMatch(/[0-9a-f]{64}/u);
}

test(
  "identify a restricted executor by its approval",
  /** A changed approval must not reuse the operations of another one. */
  function identifyRestrictedExecutor() {
    const route: RestrictedRoute = {
      restriction: {
        stage: "STAGE-build",
        optional: [],
      },
      agent: "reviewer",
      tools: ["read"],
      skills: [],
      servers: [],
      instructions: [],
      warming: false,
      settingsDigest: sha256("compiled settings"),
    };

    const options = {
      baseUrl: "http://127.0.0.1:4096",
      headers: {},
      model: {
        id: "fixture",
        providerID: "probe",
      },

      /** Permit every action. */
      allow: () => true,
    };

    const place = {
      directory: "/checkout",
      workspace: "left",
    };

    const open = openCodeExecutor(options);

    const restricted = openCodeExecutor({
      ...options,
      restricted: route,
    });

    expectValue(restricted.identity(place), [...open.identity(place), routeDigest(route)]);

    expectValue(restricted.identity(), [...open.identity(), routeDigest(route)]);
  },
);

test(
  "restrict a stage only over a loopback address",
  /** AC-02: the files that prove the settings lie on the machine of the adapter. */
  function requireLoopbackAddress() {
    const restriction: RestrictedRoute["restriction"] = {
      stage: "STAGE-build",
      optional: [],
    };

    const restricted: RestrictedRoute = {
      restriction,
      settingsDigest: sha256("compiled settings"),
      agent: "reviewer",
      tools: ["read"],
      skills: [],
      servers: [],
      instructions: [],
      warming: false,
    };

    const options = {
      headers: {},
      model: {
        id: "fixture",
        providerID: "probe",
      },

      /** Permit every action. */
      allow: () => true,
    };

    const remoteAddresses = [
      "http://10.0.0.5:4096",
      "http://example.com:4096",
      "http://127.0.0.1.example.com:4096",
    ];

    const loopbackAddresses = [
      "http://127.0.0.2:4096",
      "http://[::1]:4096",
      "http://localhost:4096",
    ];

    for (const baseUrl of loopbackAddresses) {
      expectAcceptedAddress(
        /** Register a restricted executor on this machine. */
        function registerLocal() {
          return openCodeExecutor({
            ...options,
            baseUrl,
            restricted,
          });
        },
      );
    }

    for (const baseUrl of remoteAddresses) {
      expectAcceptedAddress(
        /** Register an unrestricted executor on another machine. */
        function registerOpen() {
          return openCodeExecutor({
            ...options,
            baseUrl,
          });
        },
      );

      expectRefusedAddress(
        /** Register a restricted executor on another machine. */
        function registerRemote() {
          return openCodeExecutor({
            ...options,
            baseUrl,
            restricted,
          });
        },
        baseUrl,
      );
    }
  },
);

postgresSuite(
  "restricted OpenCode service",
  /** Run each restricted scenario on a real service and a fresh database. */
  function restrictOpenCode({ database, reconnect }) {
    /** Give one test the execution and operation tables it needs. */
    async function prepareOperations() {
      await database().runPromise(migrate);

      await database().runPromise(start);

      await database().runPromise(migrateOperations);
    }

    /** Run one scenario on a new service and database tables. */
    async function scenario(
      run: (service: RestrictedService) => Promise<void>,
      variation?: Variation,
    ) {
      await prepareOperations();

      await restrictedFixture(run, variation);
    }

    /** Create and submit one restricted session. */
    async function submitted(options: Options, route: RestrictedRoute, payload?: string) {
      const session = await database().runPromise(adapterCalls(options, route).create);

      await database().runPromise(workCalls(options, session, payload).submit);

      return session;
    }

    /** Create a session, and finish its only prompt if the judged call reads a finished one. */
    async function preparedSession(options: Options, route: RestrictedRoute, finished: boolean) {
      if (!finished) {
        return database().runPromise(adapterCalls(options, route).create);
      }

      const session = await submitted(options, route);

      const { observe } = workCalls(options, session);

      const result = await database().runPromise(settled(observe));

      expectValue(result.state, "completed");

      return session;
    }

    /** Require a refusal that sends nothing but the request for the service information. */
    async function expectUnopenedRefusal(
      service: RestrictedService,
      call: ReturnType<GatedCall["prepare"]>,
    ) {
      const earlier = service.requests().length;

      expectBlocked(await database().runPromise(ending(call)), {
        control: "plugins",
      });

      expectOnlyInformation(service.requests().slice(earlier));
    }

    test(
      "review with the approved settings and leave conflicting settings unloaded",
      /** AC-01: only the compiled agent acts, and no settings file changes. */
      async function reviewAmongConflicts() {
        await scenario(
          /** Review the first checkout while the second one gains a setting. */
          async function reviewFirstCheckout(service) {
            const options = restrictedOptions(service);

            const calls = adapterCalls(options, service.route);

            const decision = await database().runPromise(calls.decide);

            expectContaining(isolatedFindings(decision), [
              {
                source: "personal",
              },
              {
                source: "ancestor",
              },
              {
                source: "worktree",
              },
            ]);

            const before = settingsContents(service);

            const addedServer = {
              control: "mcp",
              source: "worktree",
            };

            const secondBefore = await database().runPromise(secondCalls(service).decide);

            expectValue(
              isolatedFindings(secondBefore).some(
                /** Find a server setting in the second checkout. */
                function isWorktreeServer({ control, source }) {
                  return control === addedServer.control && source === addedServer.source;
                },
              ),
              false,
            );

            service.script(readCall("a.txt"));

            service.hold();

            const session = await submitted(options, service.route);

            /** The first model call waits for its reply. */
            async function isHeld() {
              return service.modelInputs().length === 1;
            }

            await waitUntil(isHeld);

            const added = join(service.second, "opencode.jsonc");

            writeFileSync(
              added,
              JSON.stringify({
                mcp: {
                  servers: {
                    added: {
                      type: "local",
                      command: ["true"],
                    },
                  },
                },
              }),
            );

            const secondAfter = await database().runPromise(secondCalls(service).decide);

            expectContaining(isolatedFindings(secondAfter), [addedServer]);

            expectValue(await database().runPromise(calls.decide), decision);

            service.release();

            const { observe } = workCalls(options, session);

            const result = await database().runPromise(settled(observe));

            expectValue(result.state, "completed");

            expectText(allInputs(service), "First checkout.", true);

            const native = await service.client.session.get({
              sessionID: session,
            });

            expectValue(native.agent, "reviewer");

            expectValue(native.model?.id, "fixture");

            expectValue(native.location.directory, service.first);

            expectValue(service.started(), {
              plugins: [],
              servers: [],
            });

            expectValue(settingsContents(service), before);
          },
        );
      },
      90000,
    );

    test(
      "refuse a shared service before it loads anything",
      /** AC-02: a probe and a refused creation ask only for the service information. */
      async function refuseSharedService() {
        await scenario(
          /** Refuse the shared service, then open the project to show what would start. */
          async function refuseThenOpen(service) {
            const calls = adapterCalls(restrictedOptions(service), service.route);

            const decision = await database().runPromise(calls.decide);

            expectValue(decision.ready, false);

            const unproven = {
              control: "plugins",
              source: "service",
              rule: "Unprovable",
            };

            expectContaining(restrictionPart(decision).blockers ?? [], [unproven]);

            expectBlocked(await database().runPromise(ending(calls.create)), unproven);

            expectOnlyInformation(service.requests());

            expectValue(await database().runPromise(savedOperations), []);

            expectValue(service.started(), {
              plugins: [],
              servers: [],
            });

            expectValue(service.modelInputs(), []);

            await service.client.location.get({
              location: {
                directory: service.first,
              },
            });

            /** Both kinds of project code have started. */
            async function hasStarted() {
              const { plugins, servers } = service.started();

              return plugins.includes("worktree") && servers.length > 0;
            }

            await waitUntil(hasStarted);
          },
          {
            shared: true,
          },
        );
      },
      60000,
    );

    test.each([...causes, ...exactSettings])(
      "send no prompt while $name, then send one",
      /** AC-02: the same call works once the cause is gone. */
      async function sendOnlyWithProof({ finding, introduce }) {
        await scenario(
          /** Introduce the cause between creation and submission. */
          async function refuseThenSubmit(service) {
            const options = restrictedOptions(service);

            const session = await database().runPromise(
              adapterCalls(options, service.route).create,
            );

            const { remove } = await introduce(service);

            const earlier = service.modelInputs().length;

            const { submit } = workCalls(options, session);

            expectBlocked(await database().runPromise(ending(submit)), finding);

            expectValue(promptRequests(service).length, 0);

            expectValue(service.modelInputs().length, earlier);

            expectContaining(await database().runPromise(savedOperations), [
              {
                submitted: false,
              },
            ]);

            await remove();

            await database().runPromise(admitted(submit));

            expectValue(promptRequests(service).length, 1);

            /** The prompt has reached the model. */
            async function isDelivered() {
              return service.modelInputs().length === earlier + 1;
            }

            await waitUntil(isDelivered);
          },
        );
      },
      90000,
    );

    test.each([
      {
        settings: "another provider address",
        change: moveProvider,
        reason: "Denied",
        blockers: [
          {
            rule: "Differs",
          },
        ],
        prompts: 0,
      },
      {
        settings: "another agent text",
        change: rewriteAgentText,
        reason: "Denied",
        blockers: [
          {
            rule: "Differs",
          },
        ],
        prompts: 0,
      },
      {
        settings: "the approved settings",
        change: keepSettings,
        reason: "Released",
        blockers: [],
        prompts: 1,
      },
    ])(
      "send no prompt while the service runs with $settings",
      /** The file has its approved bytes again, so only the loaded settings can refuse. */
      async function judgeLoadedSettings({ change, reason, blockers, prompts }) {
        await scenario(
          /** Open the project under the changed file, then restore the file and submit. */
          async function submitAfterRestoring(service) {
            const { restore } = changeSettings(service, change);

            await openWithCompiled(service);

            restore();

            const options = restrictedOptions(service);

            const session = await database().runPromise(
              adapterCalls(options, service.route).create,
            );

            const { submit } = workCalls(options, session);

            const observed = await database().runPromise(ending(submit));

            expectValue(observed.reason, reason);

            expectContaining(observed.blockers, blockers);

            expectValue(promptRequests(service).length, prompts);
          },
        );
      },
      90000,
    );

    test(
      "send no prompt after a grant that appeared while the guard ran",
      /** AC-02: the last look before the prompt covers the session, not only the files. */
      async function refuseLateGrant() {
        await scenario(
          /** Save a grant inside the guard, then remove it and submit the same work again. */
          async function refuseThenRepeat(service) {
            const options = restrictedOptions(service);

            const session = await database().runPromise(
              adapterCalls(options, service.route).create,
            );

            const removals: Removal[] = [];

            const guarded = workCalls(
              options,
              session,
              "Review",
              target,
              grantingGuard(service, removals),
            );

            expectBlocked(await database().runPromise(ending(guarded.submit)), {
              control: "grants",
            });

            expectValue(promptRequests(service).length, 0);

            for (const { remove } of removals) {
              await remove();
            }

            const { submit } = workCalls(options, session);

            const repeated = await database().runPromise(ending(submit));

            expectChange(repeated.reason, "Released");

            expectValue(promptRequests(service).length, 0);
          },
        );
      },
      90000,
    );

    test.each([
      {
        process: "another process",
        answering: unapprovedPid,
        expectOutcome: expectRefusedProcess,
        prompts: 0,
      },
      {
        process: "the same process",
        answering: approvedPid,
        expectOutcome: expectReleased,
        prompts: 1,
      },
    ])(
      "ask which process answers after the guard, when it is $process",
      /** AC-02: the guard can wait so long that another service takes over the address. */
      async function askAfterGuard({ answering, expectOutcome, prompts }) {
        await scenario(
          /** Submit while the information changes after the guard, then submit again. */
          async function submitThenRepeat(service) {
            const options = restrictedOptions(service);

            const session = await database().runPromise(
              adapterCalls(options, service.route).create,
            );

            const guard = watchedGuard(service);

            const later = laterProcessOptions(service, answering(service), guard.hasRun);

            const guarded = workCalls(later, session, "Review", target, guard.permit);

            const observed = await database().runPromise(ending(guarded.submit));

            expectOutcome(observed, guard.sentAfter());

            expectValue(promptRequests(service).length, prompts);

            const { submit } = workCalls(options, session);

            const repeated = await database().runPromise(ending(submit));

            // The claim is spent, whether it has led to a prompt or not.
            expectChange(repeated.reason, "Released");

            expectValue(promptRequests(service).length, prompts);
          },
        );
      },
      90000,
    );

    test.each([
      {
        moment: "while the service does not know the agent",
        answerRead: answerUnknownAgent,
        process: "another process",
        answering: unapprovedPid,
        expectOutcome: expectRefusedProcess,
        expectRepetition: expectReleased,
        creations: 1,
      },
      {
        moment: "while the service does not know the agent",
        answerRead: answerUnknownAgent,
        process: "the same process",
        answering: approvedPid,
        expectOutcome: expectReleased,
        expectRepetition: expectNotReleased,
        creations: 1,
      },
      {
        moment: "after the reservation",
        answerRead: awaitKnownAgent,
        process: "another process",
        answering: unapprovedPid,
        expectOutcome: expectRefusedProcess,
        expectRepetition: expectNotReleased,
        creations: 0,
      },
      {
        moment: "after the reservation",
        answerRead: awaitKnownAgent,
        process: "the same process",
        answering: approvedPid,
        expectOutcome: expectReleased,
        expectRepetition: expectNotReleased,
        creations: 1,
      },
    ])(
      "ask which process answers $moment, when it is $process",
      /** AC-02: another service can take over the address while a session is being created. */
      async function askDuringCreation({
        answerRead,
        answering,
        expectOutcome,
        expectRepetition,
        creations,
      }) {
        await scenario(
          /** Create while the information changes, then create the same operation again. */
          async function createThenRepeat(service) {
            const { options, sentAfter } = agentReadOptions(
              service,
              answering(service),
              answerRead,
            );

            const { create } = adapterCalls(options, service.route);

            const observed = await database().runPromise(ending(create));

            expectOutcome(observed, sentAfter());

            const repetition = adapterCalls(restrictedOptions(service), service.route);

            const repeated = await database().runPromise(ending(repetition.create));

            // Only a refusal before the reservation leaves the operation free.
            expectRepetition(repeated);

            expectValue(creationRequests(service).length, creations);
          },
        );
      },
      90000,
    );

    test(
      "send one prompt after a guard that only permits",
      /** The control of the late grant: the guard itself does not stop the submission. */
      async function permitGuardedSubmission() {
        await scenario(
          /** Submit with a guard that changes nothing. */
          async function submitGuarded(service) {
            const options = restrictedOptions(service);

            const session = await database().runPromise(
              adapterCalls(options, service.route).create,
            );

            const { submit } = workCalls(options, session, "Review", target, Effect.succeed(true));

            await database().runPromise(submit);

            expectValue(promptRequests(service).length, 1);
          },
        );
      },
      90000,
    );

    test.each(gatedCalls)(
      "open no project for $name while the service is not proven",
      /** A replaced or reconfigured service must not get the chance to start project code. */
      async function openNoProject({ finished, prepare }) {
        await scenario(
          /** Refuse the call for each cause, then let the proven service answer it. */
          async function refuseThenAnswer(service) {
            const options = restrictedOptions(service);

            const session = await preparedSession(options, service.route, finished);

            await expectUnopenedRefusal(service, prepare(service, otherProcess(service), session));

            const call = prepare(service, service.route, session);

            const { restore } = changeSettings(service, addPlugin);

            await expectUnopenedRefusal(service, call);

            restore();

            const answered = await database().runPromise(ending(admitted(call)));

            expectValue(answered.reason, "Released");
          },
        );
      },
      90000,
    );

    test(
      "offer no other route to write than the refused tools",
      /** AC-03: write, shell, child and plugin tools are absent, and a read still works. */
      async function refuseOtherTools() {
        await scenario(
          /** Let the model try each route before it reads. */
          async function tryEveryRoute(service) {
            const options = restrictedOptions(service);

            service.script(...writeCalls, readCall("a.txt"));

            const session = await submitted(options, service.route);

            const { observe } = workCalls(options, session);

            const result = await database().runPromise(settled(observe));

            expectValue(result.state, "completed");

            expectValue(writtenFiles(service), []);

            // A child session would add model calls of its own.
            expectValue(service.modelInputs().length, 6);

            expectText(allInputs(service), "First checkout.", true);

            expectValue(service.started().plugins, []);
          },
        );
      },
      60000,
    );

    test(
      "write by the same routes on a service without the restriction",
      /** AC-03: the refused calls do write once nothing restricts them. */
      async function writeUnrestricted() {
        await restrictedFixture(
          /** Run the calls in a session that the adapter did not create. */
          async function writeEverywhere(service) {
            const location = {
              directory: service.first,
            };

            await service.client.location.get({
              location,
            });

            /** The project code has started, which adds the tool of the plugin. */
            async function hasPlugin() {
              return service.started().plugins.includes("worktree");
            }

            await waitUntil(hasPlugin);

            service.script(...writeCalls);

            const { id: sessionID } = await service.client.session.create({
              title: "Unrestricted",
              agent: "reviewer",
              model: {
                id: "fixture",
                providerID: "probe",
              },
              location,
            });

            await service.client.session.prompt({
              sessionID,
              text: "Write",
            });

            /** Each route has left its file. The child writes beside its parent. */
            async function hasWritten() {
              return writtenFiles(service).length === writtenNames.length;
            }

            await waitUntil(hasWritten);
          },
          {
            shared: true,
            prepare: lendProvider,
          },
        );
      },
      60000,
    );

    test.each(reads)(
      "judge a read of $name",
      /** AC-03: an approved read succeeds before the judged one in the same session. */
      async function judgeRead({ path, approve, shown, hidden }) {
        await scenario(
          /** Read an ordinary file, then the judged one. */
          async function readBoth(service) {
            const options = restrictedOptions(service);

            service.script(readCall("a.txt"), readCall(path));

            const session = await submitted(options, service.route);

            const { observe } = workCalls(options, session);

            await database().runPromise(settled(observe));

            // An unanswered request also hides the text, so each one must have its answer.
            expectValue(await pendingRequests(service, session), []);

            expectText(allInputs(service), "First checkout.", true);

            for (const text of shown) {
              expectText(allInputs(service), text, true);
            }

            for (const text of hidden) {
              expectText(allInputs(service), text, false);
            }
          },
          {
            prepare: writeProtectedFiles,
            approve,
          },
        );
      },
      60000,
    );

    test(
      "stop a running stage while its settings differ and continue the same session",
      /** AC-08: nothing is answered or disclosed until the settings are proven again. */
      async function stopChangedStage() {
        await scenario(
          /** Change the compiled settings while a read waits. */
          async function changeThenRestore(service) {
            const options = restrictedOptions(service);

            service.script(readCall("a.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            const other = approveNested(service.route);

            const stranger = adapterCalls(restrictedOptions(service, other), other);

            expectValue(
              (await database().runPromise(ending(stranger.locate))).reason,
              "UnknownOutcome",
            );

            const original = adapterCalls(options, service.route);

            expectValue(await database().runPromise(original.locate), session);

            const { restore } = changeSettings(service, addPlugin);

            const { observe } = workCalls(options, session);

            expectBlocked(await database().runPromise(ending(observe)), {
              control: "plugins",
            });

            expectValue((await pendingRequests(service, session)).length, 1);

            expectText(allInputs(service), "First checkout.", false);

            restore();

            await reconnect();

            const next = workCalls(options, session);

            const result = await database().runPromise(settled(admitted(next.observe)));

            expectValue(result.state, "completed");

            expectText(allInputs(service), "First checkout.", true);

            expectValue(service.modelInputs().length, 2);

            expectValue(promptRequests(service).length, 1);
          },
        );
      },
      90000,
    );

    test(
      "reject a read once the access rule no longer permits it",
      /** AC-08: the current rule judges each request, after an earlier one was permitted. */
      async function rejectWithdrawnRead() {
        await scenario(
          /** Permit the first read and withdraw before the second one. */
          async function withdrawBetweenReads(service) {
            let readable = true;

            const options: Options = {
              ...restrictedOptions(service),

              /** Permit everything except a withdrawn read. */
              allow: (_target, action) => readable || action !== "read",
            };

            service.script(readCall("a.txt"), readCall("c.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            const { observe } = workCalls(options, session);

            await database().runPromise(observe);

            await awaitRequests(service, session, 2, 1);

            readable = false;

            await database().runPromise(settled(observe));

            expectValue(await pendingRequests(service, session), []);

            expectText(allInputs(service), "First checkout.", true);

            expectText(allInputs(service), "second-secret", false);
          },
          {
            prepare: writeProtectedFiles,
          },
        );
      },
      60000,
    );

    test(
      "cancel a stage that the gate refuses",
      /** AC-08: stopping needs no proof and answers no waiting request. */
      async function cancelRefusedStage() {
        await scenario(
          /** Refuse the running stage, then cancel it. */
          async function refuseThenCancel(service) {
            const options = restrictedOptions(service);

            service.script(readCall("a.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            const { restore } = changeSettings(service, addPlugin);

            const calls = workCalls(options, session);

            expectBlocked(await database().runPromise(ending(calls.observe)), {
              control: "plugins",
            });

            expectValue(await database().runPromise(calls.cancel), "requested");

            expectText(allInputs(service), "First checkout.", false);

            restore();

            const result = await database().runPromise(settled(admitted(calls.reconcile)));

            expectValue(result.state, "cancelled");
          },
        );
      },
      60000,
    );

    test(
      "answer no waiting read after a cancellation that no request carried",
      /**
       * A saved cancellation holds although OpenCode never heard of it. The control is "reject a
       * read once the access rule no longer permits it", whose first observation answers the read.
       */
      async function keepCancelledReadWaiting() {
        await scenario(
          /** Cancel without any stop request, observe, then cancel for real. */
          async function cancelUnheard(service) {
            const options = restrictedOptions(service);

            service.script(readCall("a.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            const unheard = withheldStopOptions(service);

            const refused = await database().runPromise(
              ending(workCalls(unheard.options, session).cancel),
            );

            expectValue(refused.reason, "UnknownOutcome");

            expectChange(unheard.withheld, []);

            const { observe, cancel } = workCalls(options, session);

            expectValue(await database().runPromise(stateName(observe)), "running");

            expectValue((await pendingRequests(service, session)).length, 1);

            expectValue(service.modelInputs().length, 1);

            expectText(allInputs(service), "First checkout.", false);

            expectValue(await database().runPromise(cancel), "requested");

            const result = await database().runPromise(settled(observe));

            expectValue(result.state, "cancelled");
          },
        );
      },
      60000,
    );

    /** Save a cancellation of the shared attempt, as another client does. */
    async function saveCancellation() {
      const sql = await database().runPromise(loadSql);

      await database().runPromise(workStore(sql).cancel(target));
    }

    /** Leave the attempt as it is. */
    async function saveNothing() {}

    test.each([
      {
        outcome: "send no reply when a cancellation is saved during the observation",
        meanwhile: saveCancellation,
        state: "UnknownOutcome",
        waiting: 1,
        replies: 0,
      },
      {
        outcome: "answer the read when nothing is saved during the observation",
        meanwhile: saveNothing,
        state: "running",
        waiting: 0,
        replies: 1,
      },
    ])(
      "$outcome",
      /** A cancellation of another client stops the next reply. */
      async function judgeSavedMeanwhile({ meanwhile, state, waiting, replies }) {
        await scenario(
          /** Observe a waiting read while the list of requests is on its way. */
          async function observeMeanwhile(service) {
            const options = restrictedOptions(service);

            service.script(readCall("a.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            const later = waitingListOptions(service, meanwhile);

            const { observe } = workCalls(later, session);

            expectValue(await database().runPromise(stateName(observe)), state);

            expectValue((await pendingRequests(service, session)).length, waiting);

            expectValue(permissionReplies(service).length, replies);
          },
        );
      },
      60000,
    );

    test(
      "cancel only through the approved process",
      /** Stopping needs no proof of the settings, but another process gets no request. */
      async function cancelThroughApprovedProcess() {
        await scenario(
          /** Cancel through another process, then through the approved one. */
          async function cancelTwice(service) {
            const options = restrictedOptions(service);

            service.script(readCall("a.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            const stranger = restrictedOptions(service, otherProcess(service));

            const earlier = service.requests().length;

            const refused = await database().runPromise(
              ending(workCalls(stranger, session).cancel),
            );

            expectValue(refused.reason, "UnknownOutcome");

            expectOnlyInformation(service.requests().slice(earlier));

            expectValue((await pendingRequests(service, session)).length, 1);

            const { cancel } = workCalls(options, session);

            expectValue(await database().runPromise(cancel), "requested");
          },
        );
      },
      60000,
    );

    test(
      "open no project to cancel while the settings differ",
      /** AC-02: stopping must not start project code on an unproven service. */
      async function cancelWithoutOpening() {
        await scenario(
          /** Cancel a finished stage before and after the settings are restored. */
          async function cancelFinished(service) {
            const options = restrictedOptions(service);

            const session = await preparedSession(options, service.route, true);

            const { cancel } = workCalls(options, session);

            const { restore } = changeSettings(service, addPlugin);

            const earlier = service.requests().length;

            const refused = await database().runPromise(ending(cancel));

            const sent = service.requests().slice(earlier);

            expectValue(refused.reason, "UnknownOutcome");

            expectValue(opensProject(sent), false);

            expectValue(sent.some(isInterruption), false);

            restore();

            const restored = service.requests().length;

            const repeated = await database().runPromise(ending(cancel));

            expectValue(repeated.reason, "UnknownOutcome");

            expectValue(opensProject(service.requests().slice(restored)), true);
          },
        );
      },
      90000,
    );

    test(
      "complete only with the reads that the route permits",
      /** AC-08: a grant of another client must not turn a denied read into a result. */
      async function completeOnlyPermitted() {
        await scenario(
          /** Let another client permit every read, then take its grant back. */
          async function judgeGrantedSessions(service) {
            const options = restrictedOptions(service);

            const rows = [
              {
                path: "c.txt",
                operation: target,
                expected: /^completed$/u,
              },
              {
                path: ".env",
                operation: nextAttempt,
                expected: /^(unknown|UnknownOutcome)$/u,
              },
            ];

            for (const { path, operation, expected } of rows) {
              service.script(readCall("a.txt"), readCall(path));

              const calls = adapterCalls(options, service.route, operation);

              const session = await database().runPromise(calls.create);

              const work = workCalls(options, session, "Review", operation);

              await database().runPromise(work.submit);

              await answerAlways(service, session);

              await service.client.experimental.session.wait({
                sessionID: session,
              });

              const refused = await database().runPromise(ending(work.observe));

              expectBlocked(refused, {
                control: "grants",
              });

              await removeGrants(service, session);

              const state = await database().runPromise(stateName(work.observe));

              expectMatch(state, expected);
            }
          },
          {
            prepare: writeProtectedFiles,
          },
        );
      },
      90000,
    );

    test.each(exactSettings)(
      "answer no waiting read while $name",
      /** AC-08: a running stage stops at any change of the approved bytes. */
      async function keepReadWaiting({ introduce }) {
        await scenario(
          /** Change one setting while a read waits, then restore it. */
          async function refuseThenAnswer(service) {
            const options = restrictedOptions(service);

            service.script(readCall("a.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            const { remove } = await introduce(service);

            const { observe } = workCalls(options, session);

            expectBlocked(await database().runPromise(ending(observe)), {
              rule: "Differs",
            });

            expectValue((await pendingRequests(service, session)).length, 1);

            expectText(allInputs(service), "First checkout.", false);

            await remove();

            const result = await database().runPromise(settled(admitted(observe)));

            expectValue(result.state, "completed");
          },
        );
      },
      90000,
    );

    test(
      "keep nothing of the guard when the files stop passing after it",
      /** AC-02: a refused claim must not commit what the guard has written. */
      async function rollBackRefusedGuard() {
        await scenario(
          /** Let the guard write a row and then change the settings. */
          async function refuseAfterGuard(service) {
            const options = restrictedOptions(service);

            const session = await database().runPromise(
              adapterCalls(options, service.route).create,
            );

            await database().runPromise(createMarks);

            const sql = await database().runPromise(loadSql);

            const restores: (() => void)[] = [];

            const refused = workCalls(
              options,
              session,
              "Review",
              target,
              spoilingGuard(sql, service, restores),
            );

            expectBlocked(await database().runPromise(ending(refused.submit)), {
              control: "plugins",
            });

            expectValue(await database().runPromise(loadMarks), []);

            expectValue(promptRequests(service).length, 0);

            for (const restore of restores) {
              restore();
            }

            const permitted = workCalls(options, session, "Review", target, writeMark(sql));

            await database().runPromise(admitted(permitted.submit));

            expectValue((await database().runPromise(loadMarks)).length, 1);

            expectValue(promptRequests(service).length, 1);
          },
        );
      },
      90000,
    );

    test(
      "refuse an organization settings source before the project opens",
      /** AC-02: a source saved for the account adds settings that no approval covers. */
      async function refuseOrganizationSource() {
        await scenario(
          /** Save a source after the session exists, then locate the session. */
          async function locateWithSource(service) {
            const calls = adapterCalls(restrictedOptions(service), service.route);

            const session = await database().runPromise(calls.create);

            expectValue(await database().runPromise(calls.locate), session);

            const source = await organizationSource();

            try {
              await service.client.experimental.integration.wellknown.add({
                url: source.url,
                location: {
                  directory: service.first,
                },
              });

              const earlier = service.requests().length;

              const asked = source.asked();

              expectBlocked(await database().runPromise(ending(calls.locate)), {
                source: "account",
                rule: "Unprovable",
              });

              expectOnlyInformation(service.requests().slice(earlier));

              expectValue(source.asked(), asked);
            } finally {
              await source.close();
            }
          },
        );
      },
      90000,
    );

    test(
      "refuse warming before the project opens and make no background call without it",
      /** AC-09: a finished stage costs no further model call. */
      async function refuseWarming() {
        await scenario(
          /** Refuse enabled warming, then finish a stage without it. */
          async function disableThenRun(service) {
            const options = restrictedOptions(service);

            const calls = adapterCalls(options, service.route);

            expectBlocked(await database().runPromise(ending(calls.create)), {
              control: "warming",
            });

            expectOnlyInformation(service.requests());

            expectValue(await database().runPromise(savedOperations), []);

            expectValue(service.modelInputs(), []);

            changeSettings(service, disableWarming);

            // The old approval names the bytes with warming, so it stays refused.
            expectBlocked(await database().runPromise(ending(calls.create)), {
              rule: "Differs",
            });

            const approved = approveCurrentSettings(service);

            const current = restrictedOptions(service, approved);

            const renewed = adapterCalls(current, approved);

            const session = await database().runPromise(admitted(renewed.create));

            const { submit, observe } = workCalls(current, session);

            await database().runPromise(admitted(submit));

            const result = await database().runPromise(settled(observe));

            expectValue(result.state, "completed");

            expectValue(service.modelInputs().length, 1);

            const other = await foreignSession(service);

            await foreignPrompt(service, other.id, "Other work");

            expectValue(service.modelInputs().length, 2);

            expectText(service.modelInputs()[1] ?? "", "Other work", true);
          },
          {
            compile: enableWarming,
          },
        );
      },
      90000,
    );

    test.each([
      {
        name: "allowed",
        variation: {},
        ready: true,
      },
      {
        name: "denied",
        variation: {
          compile: addPlugin,
        },
        ready: false,
      },
      {
        name: "unproven",
        variation: {
          shared: true,
        },
        ready: false,
      },
    ])(
      "decide the $name route like the controlled runtime",
      /** AC-10: the same observations give the same decision. */
      async function decideAlike({ variation, ready }) {
        await scenario(
          /** Give the real observations to the controlled runtime. */
          async function compareDecisions(service) {
            const calls = adapterCalls(restrictedOptions(service), service.route);

            const { observations = [] } = await database().runPromise(calls.probe);

            // Without observations both runtimes would agree for the wrong reason.
            expectChange(observations, []);

            const real = await database().runPromise(calls.decide);

            const controlled = await database().runPromise(
              controlledDecision(service, observations),
            );

            expectValue(real.ready, ready);

            expectValue(restrictionPart(real), restrictionPart(controlled));
          },
          variation,
        );
      },
      60000,
    );

    test(
      "change the decision when only the compiled settings change",
      /** AC-10: the OpenCode adapter reports evidence from what the service would load. */
      async function followCompiledSettings() {
        await scenario(
          /** Probe before and after a change. */
          async function probeTwice(service) {
            const calls = adapterCalls(restrictedOptions(service), service.route);

            const before = await database().runPromise(calls.probe);

            expectValue(
              before.observations,
              activationEvidence(service.route, service.first, approvedPid(service)),
            );

            const earlier = await database().runPromise(calls.decide);

            expectValue(earlier.ready, true);

            changeSettings(service, addPlugin);

            const after = await database().runPromise(calls.probe);

            expectChange(after.observations, before.observations);

            const later = await database().runPromise(calls.decide);

            expectValue(later.ready, false);
          },
        );
      },
      60000,
    );

    test(
      "keep the outcome unknown after a foreign prompt",
      /** AC-07: work from another client never counts as completion. */
      async function refuseForeignPrompt() {
        await scenario(
          /** Finish the stage, then add a prompt from outside. */
          async function promptFromOutside(service) {
            const options = restrictedOptions(service);

            const session = await submitted(options, service.route);

            const { observe } = workCalls(options, session);

            const result = await database().runPromise(settled(observe));

            expectValue(result.state, "completed");

            await foreignPrompt(service, session, "Foreign work");

            expectUnknown(await database().runPromise(stateName(observe)));
          },
        );
      },
      60000,
    );

    test(
      "stop a stage that a foreign prompt made unreadable",
      /** Work that nobody can read must still be stoppable. */
      async function stopUnreadableStage() {
        await scenario(
          /** Finish the stage, hold a turn from outside and cancel it. */
          async function cancelForeignTurn(service) {
            const options = restrictedOptions(service);

            const session = await submitted(options, service.route);

            const { observe, cancel } = workCalls(options, session);

            const result = await database().runPromise(settled(observe));

            expectValue(result.state, "completed");

            service.hold();

            await service.client.session.prompt({
              sessionID: session,
              text: "Foreign work",
            });

            /** The turn from outside waits for its reply. */
            async function isHeld() {
              return service.modelInputs().length === 2;
            }

            await waitUntil(isHeld);

            try {
              // The work is unreadable, not merely unfinished.
              expectUnknown(await database().runPromise(stateName(observe)));

              const earlier = service.requests().length;

              // The stage had already completed, so the answer confirms no cancellation.
              const refusal = await database().runPromise(ending(cancel));

              expectValue(refusal.reason, "UnknownOutcome");

              expectValue(service.requests().slice(earlier).some(isInterruption), true);

              // The session comes to rest although the model has not replied.
              await service.client.experimental.session.wait({
                sessionID: session,
              });

              // The foreign prompt stays in the history, so even the stopped work stays unreadable.
              expectValue(await database().runPromise(stateName(observe)), "UnknownOutcome");
            } finally {
              service.release();
            }
          },
        );
      },
      60000,
    );

    test(
      "give a corrected attempt a new session after compaction",
      /** AC-07: a shortened old session does not replace the corrected payload. */
      async function correctAfterCompaction() {
        await scenario(
          /** Compact the finished session, then submit another attempt. */
          async function retryAfterCompaction(service) {
            const options = restrictedOptions(service);

            const session = await submitted(options, service.route, "Original payload");

            const first = workCalls(options, session);

            await database().runPromise(settled(first.observe));

            await service.client.session.compact({
              sessionID: session,
            });

            await service.client.experimental.session.wait({
              sessionID: session,
            });

            const calls = adapterCalls(options, service.route, nextAttempt);

            const next = await database().runPromise(calls.create);

            const second = workCalls(options, next, "Corrected payload", nextAttempt);

            await database().runPromise(second.submit);

            const result = await database().runPromise(settled(second.observe));

            expectValue(result.state, "completed");

            expectChange(next, session);

            const input = service.modelInputs().at(-1) ?? "";

            expectText(input, "Corrected payload", true);

            expectText(input, "Original payload", false);
          },
        );
      },
      90000,
    );

    test(
      "refuse without disclosing paths, settings text or digests",
      /** A failure must be safe to record. */
      async function refusePrivately() {
        await scenario(
          /** Read the whole failure, then restore the settings. */
          async function inspectRefusal(service) {
            const calls = adapterCalls(restrictedOptions(service), service.route);

            const { restore } = changeSettings(service, addPlugin);

            const failure = await database().runPromise(Effect.flip(calls.create));

            expectValue(failure.reason, "Denied");

            expectPrivate(
              inspect(failure, {
                depth: 8,
              }),
              service.home,
            );

            restore();

            await database().runPromise(admitted(calls.create));
          },
        );
      },
      60000,
    );
  },
);
