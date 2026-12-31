import assert from "node:assert/strict";
import { once } from "node:events";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { inspect, isDeepStrictEqual } from "node:util";
import { Effect, Predicate, Schedule, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { sha256 } from "../digest.ts";
import { migrate } from "../state/migrations.ts";
import { postgresSuite } from "../state/postgres-fixture.ts";
import { startExecution } from "../state/postgres.ts";
import { allowTestStart } from "../state/start-fixture.ts";
import { changeWhileQueued, savedOperations } from "./access-fixture.ts";
import { controlledRuntime } from "./controlled-fixture.ts";
import { negotiate } from "./negotiation.ts";
import { activationEvidence, routeDigest, type RestrictedRoute } from "./opencode-settings.ts";
import { openCodeAnswers } from "./opencode-answers.ts";
import { hasForbiddenCall } from "./opencode-restrictions.ts";
import { provesEnd } from "./opencode-work.ts";
import { openCode, openCodeExecutor, type Options } from "./opencode.ts";
import { migrateOperations, type SubmissionGuard } from "./operations.ts";
import type { ControlEvidence } from "./restrictions.ts";
import {
  instructionText,
  restrictedFixture,
  withRootInstructions,
  type Installation,
  type ModelCall,
  type RestrictedService,
  type Variation,
} from "./restricted-fixture.ts";
import {
  approving,
  compiledFileDigest,
  compiledPath,
  excusing,
  recordPath,
  startupControls,
} from "./route-fixture.ts";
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
import {
  interceptedOptions,
  listsMessages,
  offlineOptions,
  readsServiceInfo,
  readsSession,
  rewritingReplies,
} from "./transport-fixture.ts";
import { workStore } from "./work-store.ts";

/** Match the state or the reason of an observation that cannot tell how the stage ended. */
const unknownEnd = /^(unknown|UnknownOutcome)$/u;

/** Describe how one adapter call ended. */
type Ending = {
  /** Give the public reason, or `Released` for a call that succeeded. */
  reason: string;

  /** List the findings that blocked the call. */
  blockers: NonNullable<RuntimeFailure["blockers"]>;
};

/** Hold what a stage has shown after it judged its loaded instructions. */
type JudgedStage = {
  /** Tell how the observation ended. */
  observed: Ending;

  /** Name the settled state, or the reason of the failure. */
  state: string;

  /** Count the requests that still wait for an answer. */
  waiting: number;

  /** Count the answers to permission requests. */
  replies: number;

  /** Tell whether the later cancel has sent an interrupt. */
  interrupted: boolean;

  /** Join every model input. */
  inputs: string;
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

/** Give the only prompt of a stage. */
const review = withRootInstructions("Review");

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

    media: Dispatch.use(
      /** Ask which media the model takes, which lists the models of the project. */
      function readMedia(dispatch) {
        return dispatch.media
          ? dispatch.media(operation)
          : Effect.die("The adapter reports no media.");
      },
    ).pipe(Effect.provide(layer)),
  };
}

/** Prepare the calls for one session of an operation. */
function workCalls(
  options: Options,
  session: string,
  payload = review,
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

  const compiled = compiledPath({
    settings,
  });

  const { providers } = JSON.parse(readFileSync(compiled, "utf8"));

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
    settingsDigest: compiledFileDigest(service),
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

/** Create a session outside the adapter that carries the metadata of another session. */
async function twinSession({ client, first, options }: RestrictedService, sessionID: string) {
  const { metadata } = await client.session.get({
    sessionID,
  });

  assert(metadata);

  const twin = await client.session.create({
    agent: "reviewer",
    model: options.model,
    title: "Foreign",
    metadata,
    location: {
      directory: first,
    },
  });

  return twin.id;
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

/** Answer the only waiting request of a session once, as another client can. */
async function answerOnce(service: RestrictedService, sessionID: string) {
  const [request] = await pendingRequests(service, sessionID);

  assert(request);

  await service.client.permission.reply({
    sessionID,
    requestID: request.id,
    decision: "once",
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

/** Tell whether any of the requests interrupts a session. */
function interrupts(requests: readonly string[]) {
  return requests.some(isInterruption);
}

/** The request can change something in the service. */
function changesState(line: string) {
  return !line.startsWith("GET ");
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
  const withheld: string[] = [];

  /** Keep a stop request on this machine and send every other request on. */
  async function withholdStop(request: Request, send: () => Promise<Response>) {
    if (isStopping(request)) {
      withheld.push(request.url);

      throw Error("The stop request never left");
    }

    return send();
  }

  return {
    options: interceptedOptions(restrictedOptions(service), withholdStop),
    withheld,
  };
}

/** The request lists the waiting requests of a session. */
function listsWaiting({ method, url }: Request) {
  return method === "GET" && /^\/api\/session\/[^/]+\/permission$/u.test(new URL(url).pathname);
}

/** Run an action after the list of waiting requests arrives and before the adapter sees it. */
function waitingListOptions(service: RestrictedService, action: () => Promise<void>): Options {
  /** Send every request, and finish the action before this one reply is handed on. */
  async function actBehindList(request: Request, send: () => Promise<Response>) {
    const listed = listsWaiting(request);

    const reply = await send();

    if (listed) {
      await action();
    }

    return reply;
  }

  return interceptedOptions(restrictedOptions(service), actBehindList);
}

/**
 * Run an action once, after the first history behind the list of waiting requests arrives. This is
 * the last read of the service before a reply.
 */
function lastHistoryOptions(service: RestrictedService, action: () => Promise<void>): Options {
  let listed = false;

  let done = false;

  /** Send every request, and finish the action before this one history is handed on. */
  async function actBehindHistory(request: Request, send: () => Promise<Response>) {
    listed ||= listsWaiting(request);

    const isDue = listed && !done && listsMessages(request);

    const reply = await send();

    if (isDue) {
      done = true;

      await action();
    }

    return reply;
  }

  return interceptedOptions(restrictedOptions(service), actBehindHistory);
}

/** The path, or the request line that ends with it, answers a waiting permission request. */
function isReplyPath(path: string) {
  return /\/permission\/[^/]+\/reply$/u.test(path);
}

/** The request answers a waiting permission request. */
function isPermissionReply({ url }: Request) {
  return isReplyPath(new URL(url).pathname);
}

/** List the requests that the adapter has sent behind the first ones. */
function requestsSince({ requests }: RestrictedService, earlier: number) {
  return requests().slice(earlier);
}

/** List the answers to permission requests that were sent. */
function permissionReplies({ requests }: RestrictedService) {
  return requests().filter(isReplyPath);
}

/** Forward one permission reply of the adapter in the way of a row. */
type Relay = (request: Request, send: () => Promise<Response>) => Promise<Response>;

/** Hand each permission reply of the adapter to the relay and send every other request on. */
function replyOptions(service: RestrictedService, relay: Relay): Options {
  /** Separate the permission replies from the other requests. */
  async function relayReply(request: Request, send: () => Promise<Response>) {
    return isPermissionReply(request) ? relay(request, send) : send();
  }

  return interceptedOptions(restrictedOptions(service), relayReply);
}

/** Rewrite the reply about one session with other values of one of its fields. */
function sessionRecordOptions(service: RestrictedService, field: string, added: object): Options {
  /** Add the values to the field and keep every other value. */
  function withAdded(key: string, value: unknown) {
    const rewrites = key === field && Predicate.isObject(value);

    return rewrites
      ? {
          ...value,
          ...added,
        }
      : value;
  }

  return interceptedOptions(restrictedOptions(service), rewritingReplies(readsSession, withAdded));
}

/** Describe a tool call by the progress that a test rewrites. */
type CompletedWrite = {
  /** Hold the progress. */
  state: object;
};

/** The value is a completed call of the `write` tool. */
function isCompletedWrite(value: unknown): value is CompletedWrite {
  if (!Predicate.isObject(value)) {
    return false;
  }

  const { type, name, state } = value;

  const isWrite = type === "tool" && name === "write";

  if (!isWrite) {
    return false;
  }

  return Predicate.isObject(state) && "status" in state && state.status === "completed";
}

/** Present each completed `write` call as failed with an unknown error, and count those calls. */
function failedWriteOptions(service: RestrictedService) {
  let found = 0;

  /** Change the state of one completed call and keep every other value. */
  function withFailure(_key: string, value: unknown) {
    if (!isCompletedWrite(value)) {
      return value;
    }

    found++;

    return {
      ...value,
      state: {
        ...value.state,
        status: "error",
        error: {
          type: "unknown",
          message: "Synthetic failure",
        },
      },
    };
  }

  return {
    options: interceptedOptions(
      restrictedOptions(service),
      rewritingReplies(listsMessages, withFailure),
    ),

    /** Count the changed calls that the adapter has received. */
    found: () => found,
  };
}

/** Let the agent ask before it edits. */
function allowEditRequests(document: unknown) {
  const agent = objectAt(document, "agents", "reviewer");

  const { permissions } = agent;

  assert(Array.isArray(permissions));

  const edit = {
    action: "edit",
    resource: "*",
    effect: "ask",
  };

  return {
    ...objectAt(document),
    agents: {
      reviewer: {
        ...agent,
        permissions: [...permissions, edit],
      },
    },
  };
}

/** Approve the edit action and its `write` tool. Other offered or missing tools are only gaps. */
function approveEdits(route: RestrictedRoute): RestrictedRoute {
  return {
    ...excusing(route, "tools"),
    tools: ["read", "edit", "write"],
  };
}

/** Read the calls of every recorded answer. */
const loadAnswers = Effect.gen(
  /** Select the rows of the answers. */
  function* selectAnswers() {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql`select call_id from tessera_opencode_answers`;
  },
);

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

/**
 * Record a start for the second checkout in data of its own. The record of the first checkout
 * stays, because a service serves only the checkout that it was started for.
 */
function recordSecondStart(service: Installation) {
  const { home, data, second } = service;

  const secondData = join(home, "second-data");

  mkdirSync(secondData);

  // The gate also looks for accounts, and the running service has the only database.
  symlinkSync(join(data, "opencode"), join(secondData, "opencode"));

  const record = objectAt(JSON.parse(readFileSync(recordPath(service), "utf8")));

  writeFileSync(
    recordPath({
      data: secondData,
    }),
    JSON.stringify({
      ...record,
      checkout: realpathSync(second),
      data: secondData,
    }),
  );

  return secondData;
}

/** Probe the second checkout under the same approval, but with the record of its own start. */
function secondCalls(service: RestrictedService) {
  const { route, second } = service;

  assert(route.service);

  const secondRoute = {
    ...route,
    service: {
      ...route.service,
      data: recordSecondStart(service),
    },
  };

  const options = {
    ...restrictedOptions(service, secondRoute),
    directory: second,
  };

  return adapterCalls(options, secondRoute);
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
    restriction: service.route.restriction,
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

/** Excuse every startup control in a variation, which gets only the route. */
function excuseStartup(route: RestrictedRoute) {
  return excusing(route, ...startupControls);
}

/** Excuse missing and repeated instructions in a variation, which gets only the route. */
function excuseInstructions(route: RestrictedRoute) {
  return excusing(route, "instructions");
}

/** The request asks for the status of the service without credentials. */
function isAnonymous(request: Request) {
  return readsServiceInfo(request) && !request.headers.has("authorization");
}

/** Finish an action while the anonymous request is held, then send it on. */
function anonymousOptions(service: RestrictedService, meanwhile: () => void): Options {
  /** Hold only the anonymous request. */
  async function holdAnonymous(request: Request, send: () => Promise<Response>) {
    if (isAnonymous(request)) {
      meanwhile();
    }

    return send();
  }

  return interceptedOptions(restrictedOptions(service), holdAnonymous);
}

/** Write a synthetic login file where the data directory would import it from, and return its path. */
function writeAccount({ data }: Installation) {
  const directory = join(data, "opencode");

  mkdirSync(directory, {
    recursive: true,
  });

  const path = join(directory, "auth.json");

  writeFileSync(path, "{}");

  return path;
}

/** Run an action once, before the first other request behind one that the trigger accepts. */
function onceBehindOptions(
  options: Options,
  isTrigger: (request: Request) => boolean,
  action: () => void | Promise<void>,
): Options {
  let triggered = false;

  let done = false;

  /** Note each trigger and hold only the first other request behind it. */
  async function holdBehindTrigger(request: Request, send: () => Promise<Response>) {
    if (isTrigger(request)) {
      triggered = true;

      return send();
    }

    const isDue = triggered && !done;

    if (isDue) {
      done = true;

      await action();
    }

    return send();
  }

  return interceptedOptions(options, holdBehindTrigger);
}

/** Run an action once, after the history has arrived, so that all of its pages are older. */
function afterHistoryOptions(service: RestrictedService, action: () => Promise<void>): Options {
  return onceBehindOptions(restrictedOptions(service), listsMessages, action);
}

/** Answer a request without credentials like a service that has no password. */
function passwordlessOptions(service: RestrictedService, route: RestrictedRoute): Options {
  /** Accept the anonymous request here and send every other one on. */
  async function acceptAnonymous(request: Request, send: () => Promise<Response>) {
    if (request.headers.has("authorization")) {
      return send();
    }

    return Response.json({});
  }

  return interceptedOptions(restrictedOptions(service, route), acceptAnonymous);
}

/** Name another process in the record that the start has written. */
function rewriteRecord(service: Installation) {
  const path = recordPath(service);

  const original = readFileSync(path, "utf8");

  const record = objectAt(JSON.parse(original));

  writeFileSync(
    path,
    JSON.stringify({
      ...record,
      pid: Number(record.pid) + 1,
    }),
  );

  /** Write the original record back. */
  function restore() {
    writeFileSync(path, original);
  }

  return {
    restore,
  };
}

/** The line of a server environment holds the approved variable. */
function isProbeKey(line: string) {
  return line.startsWith("PROBE_KEY=");
}

/** The line of a server environment holds the synthetic credential of the parent. */
function holdsForeignCredential(line: string) {
  return line.includes("synthetic-foreign-credential");
}

/** Keep each gate with its gaps in the order of the calls. */
function gapReceiver() {
  const received: [string, readonly unknown[]][] = [];

  /** Remember one call of the adapter. */
  function disclose(gate: string, gaps: readonly unknown[]) {
    received.push([gate, gaps]);
  }

  return {
    disclose,
    received,
  };
}

/** Fail as a receiver whose own storage is down. */
function failingReceiver() {
  throw Error("The receiver failed");
}

/** Accept the gaps and keep nothing. */
function silentReceiver() {}

/** Report every session that the adapter reads with this model variant. */
function variantOptions(service: RestrictedService, route: RestrictedRoute, variant: string) {
  /** Add the variant to each model of a reply. */
  function withVariant(key: string, value: unknown) {
    const isModel = key === "model" && Predicate.isObject(value);

    if (isModel) {
      return {
        ...value,
        variant,
      };
    }

    return value;
  }

  return interceptedOptions(
    restrictedOptions(service, route),
    rewritingReplies(readsSession, withVariant),
  );
}

/** The value is a message with which the service shows instructions. */
function isInstructionMessage(value: unknown): value is object {
  if (!Predicate.isObject(value)) {
    return false;
  }

  const { type, metadata } = value;

  return type === "synthetic" && Predicate.isObject(metadata) && "instruction" in metadata;
}

/**
 * Add these fields to each instruction message of a listed history. The rewriting begins with the
 * first request that `startsRewriting` accepts and then holds for that request and every later one.
 * Count those messages, so that a test can tell that the adapter has read one. Without fields the
 * history stays as it was.
 */
function historyOptions(
  service: RestrictedService,
  added: object,
  startsRewriting: (request: Request) => boolean,
) {
  let found = 0;

  let started = false;

  /** Add the fields to one instruction message and keep every other value. */
  function withFields(_key: string, value: unknown) {
    if (!isInstructionMessage(value)) {
      return value;
    }

    found++;

    return {
      ...value,
      ...added,
    };
  }

  /** Accept each read of the history from the first accepted request on. */
  function rewritesHistory(request: Request) {
    started ||= startsRewriting(request);

    return started && listsMessages(request);
  }

  return {
    options: interceptedOptions(
      restrictedOptions(service),
      rewritingReplies(rewritesHistory, withFields),
    ),

    /** Count the instruction messages that the adapter has received. */
    found: () => found,
  };
}

/** Approve the model variant `high`. */
function approveHighVariant(route: RestrictedRoute): RestrictedRoute {
  return {
    ...route,
    variant: "high",
  };
}

/** Require a typed denial that names the expected control. */
function expectBlocked(observed: Ending, expected: object) {
  expect(observed.reason).toBe("Denied");

  expect(observed.blockers).toContainEqual(expect.objectContaining(expected));
}

/** Require an unknown outcome, which is no denial, that names the expected control. */
function expectUnprovable(observed: Ending, expected: object) {
  expect(observed.reason).toBe("UnknownOutcome");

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

/** Name what an access rule is asked about. */
type AskedAction = Parameters<NonNullable<Options["allow"]>>[1];

/** Hold an access rule that a test can end, for every action or for one, and restore. */
function withdrawableAccess(withdrawn?: AskedAction) {
  let open = true;

  /** Permit every action while the access holds, and afterwards those that have not ended. */
  function allow(_target: unknown, action: AskedAction) {
    const isKept = withdrawn !== undefined && action !== withdrawn;

    return open || isKept;
  }

  /** End the access. */
  function withdraw() {
    open = false;
  }

  /** Let the access hold again. */
  function restore() {
    open = true;
  }

  return {
    allow,
    withdraw,
    restore,
  };
}

/** Let the process with this ID answer for the service information once the guard has run. */
function laterProcessOptions(
  service: RestrictedService,
  pid: number,
  hasRun: () => boolean,
): Options {
  /** Send each request on, and replace only the process ID in a late service information. */
  async function replaceLate(request: Request, send: () => Promise<Response>) {
    const replaced = hasRun() && readsServiceInfo(request);

    const reply = await send();

    if (!replaced) {
      return reply;
    }

    const body = informationFields(await reply.json());

    return Response.json({
      ...body,
      pid,
    });
  }

  return interceptedOptions(restrictedOptions(service), replaceLate);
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

/** Require that a model call holds the text exactly once. */
function expectOneCopy(input: string | undefined, text: string) {
  assert(input);

  expect(input.split(text).length - 1).toBe(1);
}

/** Require that a call of one gate has received the gap. */
function expectGateGap(
  received: readonly [string, readonly unknown[]][],
  gate: string,
  gap: unknown,
) {
  expect(received).toContainEqual([gate, expect.arrayContaining([gap])]);
}

/** Require the named items among the observed ones. */
function expectContaining(observed: readonly unknown[], expected: readonly object[]) {
  for (const item of expected) {
    expect(observed).toContainEqual(expect.objectContaining(item));
  }
}

/** Require a refusal because a root instruction would not reach the model once. */
function expectMiscountedInstructions(observed: Ending) {
  expectBlocked(observed, {
    control: "instructions",
    source: "context",
    rule: "Differs",
  });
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
  expect(observed).toMatch(unknownEnd);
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

/** Give other values for fields of the service information. */
type InformationChange = (fields: Readonly<Record<string, unknown>>) => object;

/** Tell whether the change is due at the current look. It runs once for each look. */
type DueLook = () => boolean | Promise<boolean>;

/** Rewrite the service information of each look with credentials at which the change is due. */
function informationOptions(options: Options, isDue: DueLook, change: InformationChange): Options {
  /** Rewrite the reply of a due look and leave every other reply untouched. */
  async function handle(request: Request, send: () => Promise<Response>) {
    const reply = await send();

    const isLook = readsServiceInfo(request) && !isAnonymous(request);

    if (!isLook) {
      return reply;
    }

    const due = await isDue();

    if (!due) {
      return reply;
    }

    const fields = informationFields(await reply.json());

    return Response.json({
      ...fields,
      ...change(fields),
    });
  }

  return interceptedOptions(options, handle);
}

/** Change the service information of the second request with credentials, and count those. */
function secondLookOptions(options: Options, change: InformationChange) {
  let looks = 0;

  /** Count the look and accept only the second one. */
  function isSecondLook() {
    looks++;

    return looks === 2;
  }

  return {
    options: informationOptions(options, isSecondLook, change),

    /** Count the looks of the adapter so far. */
    looks: () => looks,
  };
}

/** Keep every field of the service information. */
function keepInformation() {
  return {};
}

/** Add one byte to the compiled settings at a look and change nothing else. */
function growingSettings(service: Installation): InformationChange {
  /** Append a line break and keep the information. */
  function appendByte() {
    appendFileSync(compiledPath(service), "\n");

    return keepInformation();
  }

  return appendByte;
}

/** Name the next process in place of the one that answered. */
function nextProcess({ pid }: Readonly<Record<string, unknown>>) {
  return {
    pid: Number(pid) + 1,
  };
}

/** Report a version that the adapter does not support. */
function otherVersion() {
  return {
    version: "2.5.2",
  };
}

/** Approve a service that Tessera did not start, with every unprovable control excused. */
function unhostedRoute(route: RestrictedRoute): RestrictedRoute {
  // Such a service may load what lies near the checkout, and nothing proves its settings.
  const approved = excusing(route, ...startupControls, "agent", "instructions", "compaction");

  delete approved.service;

  delete approved.variables;

  return approved;
}

/** Restrict the adapter by the unhosted route and accept the gaps. */
function unhostedOptions(service: RestrictedService): Options {
  return {
    ...restrictedOptions(service, unhostedRoute(service.route)),
    disclose: silentReceiver,
  };
}

/** Hold how a call with two looks ended and what it sent. */
type AcrossLooks = {
  /** Tell how the call ended. */
  observed: Ending;

  /** Count the requests that the call exists for. */
  sent: number;
};

/** Require a refused offer whose only difference is the stage. */
function expectOtherStage(offer: object) {
  expect(offer).toMatchObject({
    ready: false,
    differences: [
      {
        field: "stage",
      },
    ],
  });
}

/** Require a denial for another process and nothing sent. */
function expectLostProcess({ observed, sent }: AcrossLooks) {
  expectBlocked(observed, {
    source: "service",
    rule: "Unprovable",
  });

  expectValue(sent, 0);
}

/** Require an unknown outcome at the second look, with nothing sent. */
function expectUnsent({
  observed,
  sent,
  looks,
}: AcrossLooks & {
  /** Count the looks of the adapter. */
  looks: number;
}) {
  expectValue(observed.reason, "UnknownOutcome");

  expectValue(sent, 0);

  // A repeated request would meet the real version at a third look.
  expectValue(looks, 2);
}

/** Require a released call that has sent its request once. */
function expectSentOnce({ observed, sent }: AcrossLooks) {
  expectReleased(observed);

  expectValue(sent, 1);
}

/** Require that the call has asked for the service information again. */
function expectSecondLook(looks: number) {
  expect(looks).toBeGreaterThanOrEqual(2);
}

/** Count the requests among these that interrupt a session. */
function countInterruptions(requests: readonly string[]) {
  return requests.filter(isInterruption).length;
}

/** Require a released cancellation with one interrupt. */
function expectOneStop(observed: Ending, sent: readonly string[]) {
  expectReleased(observed);

  expectValue(countInterruptions(sent), 1);
}

/** List the requests among these that change something in the service. */
function stateChanges(requests: readonly string[]) {
  return requests.filter(changesState);
}

/** Require an unknown outcome without any request that changes state. */
function expectNoChange(observed: Ending, sent: readonly string[]) {
  expectValue(observed.reason, "UnknownOutcome");

  expectValue(stateChanges(sent), []);
}

/** List the reads and writes of saved answers that wait for a lock. */
const loadBlockedAnswerRequests = Effect.gen(
  /** Select the locks on the table that are not granted. */
  function* selectBlockedRequests() {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql`select pid from pg_locks
      where not granted and relation='tessera_opencode_answers'::regclass`;
  },
);

const proxyVariables = [
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
];

const syntheticProxy = "http://synthetic-proxy.invalid:3128";

/** Describe the proxy environment of one build. */
type ProxySetting = {
  /** Complete the test title with what is set. */
  setting: string;

  /** Complete the test title with what happens. */
  outcome: string;

  /** Give the only proxy and exception variables of the process. */
  variables: Readonly<Record<string, string>>;

  /** Judge the build of the restricted adapter. */
  judge: (build: Promise<unknown>) => Promise<void>;
};

/** Require a refused build whose error names neither the proxy nor the service. */
async function expectRefusedBuild(build: Promise<unknown>) {
  await expect(build).rejects.toThrow(Error);

  await expect(build).rejects.not.toThrow(/synthetic-proxy|127\.0\.0\.1/u);
}

/** Require a build that succeeds. */
async function expectBuilt(build: Promise<unknown>) {
  await expect(build).resolves.toBeUndefined();
}

/** Describe a proxy variable that no exception list covers. */
function uncoveredProxy(name: string): ProxySetting {
  return {
    setting: name,
    outcome: "refuse",
    variables: {
      [name]: syntheticProxy,
    },
    judge: expectRefusedBuild,
  };
}

const proxySettings: ProxySetting[] = [
  uncoveredProxy("HTTP_PROXY"),
  uncoveredProxy("http_proxy"),
  uncoveredProxy("HTTPS_PROXY"),
  uncoveredProxy("https_proxy"),
  uncoveredProxy("ALL_PROXY"),
  uncoveredProxy("all_proxy"),
  {
    setting: "an exception for another host",
    outcome: "refuse",
    variables: {
      HTTP_PROXY: syntheticProxy,
      NO_PROXY: "example.test",
    },
    judge: expectRefusedBuild,
  },
  {
    setting: "one of two lists without the host",
    outcome: "refuse",
    variables: {
      HTTP_PROXY: syntheticProxy,
      NO_PROXY: "127.0.0.1",
      no_proxy: "example.test",
    },
    judge: expectRefusedBuild,
  },
  {
    setting: "an upper case list without the host beside a lower case list with it",
    outcome: "refuse",
    variables: {
      HTTP_PROXY: syntheticProxy,
      NO_PROXY: "example.test",
      no_proxy: "127.0.0.1",
    },
    judge: expectRefusedBuild,
  },
  {
    setting: "an empty lower case list beside a list with the host",
    outcome: "refuse",
    variables: {
      HTTP_PROXY: syntheticProxy,
      NO_PROXY: "127.0.0.1",
      no_proxy: "",
    },
    judge: expectRefusedBuild,
  },
  {
    setting: "the exact host excepted",
    outcome: "build",
    variables: {
      HTTP_PROXY: syntheticProxy,
      NO_PROXY: "example.test,127.0.0.1",
    },
    judge: expectBuilt,
  },
  {
    setting: "every host excepted",
    outcome: "build",
    variables: {
      HTTP_PROXY: syntheticProxy,
      no_proxy: "*",
    },
    judge: expectBuilt,
  },
  {
    setting: "no proxy",
    outcome: "build",
    variables: {},
    judge: expectBuilt,
  },
];

/** Require a registration that is refused. */
function expectRefusedRegistration(register: () => void) {
  expect(register).toThrow(Error);
}

/** Remove every proxy variable of this process, then set those of one build. */
function stubProxies(variables: Readonly<Record<string, string>>) {
  for (const name of proxyVariables) {
    vi.stubEnv(name, undefined);
  }

  for (const [name, value] of Object.entries(variables)) {
    vi.stubEnv(name, value);
  }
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

    const refusedAddresses = [
      "http://10.0.0.5:4096",
      "http://example.com:4096",
      "http://127.0.0.1.example.com:4096",
      // The machine can resolve a name to another address.
      "http://localhost:4096",
    ];

    const loopbackAddresses = ["http://127.0.0.2:4096", "http://[::1]:4096"];

    /** Give the process its own environment again, also after a failed assertion. */
    function restoreEnvironment() {
      vi.unstubAllEnvs();
    }

    onTestFinished(restoreEnvironment);

    // A proxy of the machine that runs the test must not decide about these registrations.
    stubProxies({});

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

    // The executor refuses an uncovered proxy at registration, as the adapter does at its build.
    stubProxies({
      HTTP_PROXY: syntheticProxy,
    });

    expectRefusedRegistration(
      /** Register a restricted executor behind the proxy. */
      function registerProxied() {
        openCodeExecutor({
          ...options,
          baseUrl: "http://127.0.0.2:4096",
          restricted,
        });
      },
    );

    stubProxies({});

    for (const baseUrl of refusedAddresses) {
      expectAcceptedAddress(
        /** Register an unrestricted executor at a refused address. */
        function registerOpen() {
          return openCodeExecutor({
            ...options,
            baseUrl,
          });
        },
      );

      expectRefusedAddress(
        /** Register a restricted executor at a refused address. */
        function registerRefused() {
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
    /** Give the process its own environment again, also after a failed case. */
    function restoreProxies() {
      vi.unstubAllEnvs();
    }

    /** A proxy of the machine that runs the test must not decide about any case. */
    function removeProxies() {
      stubProxies({});
    }

    beforeEach(removeProxies);

    afterEach(restoreProxies);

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

    test(
      "refuse a stage with another restriction before any session exists",
      /** E-13:AC-01: an adapter enforces only the restriction that it was built with. */
      async function refuseOtherRestriction() {
        await scenario(
          /** Negotiate the stage of another restriction, then the one of the adapter. */
          async function negotiateBoth(service) {
            const options = restrictedOptions(service);

            const otherRoute: RestrictedRoute = {
              ...service.route,
              restriction: {
                ...service.route.restriction,
                stage: "STAGE-other",
              },
            };

            const earlier = service.requests().length;

            const refused = await database().runPromise(adapterCalls(options, otherRoute).decide);

            expectOtherStage(refused);

            expectValue(stateChanges(requestsSince(service, earlier)), []);

            const accepted = await database().runPromise(
              adapterCalls(options, service.route).decide,
            );

            expectValue(accepted.ready, true);
          },
        );
      },
      60000,
    );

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

      expectOnlyInformation(requestsSince(service, earlier));
    }

    /** Require that the stage has answered its second read and completed. */
    function expectAnsweredStage({ observed, state, replies, inputs }: JudgedStage) {
      expectReleased(observed);

      expectValue(state, "completed");

      expectValue(replies, 2);

      expectText(inputs, "second-secret", true);
    }

    /**
     * Require an unprovable outcome without an answer to the waiting read, and a stage that could
     * still be stopped.
     */
    function expectUnprovableStage({ observed, waiting, replies, interrupted }: JudgedStage) {
      expectUnprovable(observed, {
        control: "instructions",
        source: "context",
        rule: "Unprovable",
      });

      expectValue(waiting, 1);

      expectValue(replies, 1);

      expectValue(interrupted, true);
    }

    test.each([
      {
        outcome: "leave the next read unanswered",
        form: "an unknown form",
        added: {
          unapproved: "Synthetic unapproved note.",
        },
        startsRewriting: listsMessages,
        expectEnd: expectUnprovableStage,
      },
      {
        outcome: "leave the next read unanswered",
        form: "an unknown form only behind the list of waiting requests",
        added: {
          unapproved: "Synthetic unapproved note.",
        },
        startsRewriting: listsWaiting,
        expectEnd: expectUnprovableStage,
      },
      {
        outcome: "answer the next read",
        form: "their known form",
        added: {},
        startsRewriting: listsMessages,
        expectEnd: expectAnsweredStage,
      },
    ])(
      "$outcome when loaded instructions have $form",
      /** E-13:AC-07: an instruction message of an unknown form proves nothing about the instructions. */
      async function judgeInstructionForm({ added, startsRewriting, expectEnd }) {
        await scenario(
          /** Load nested instructions, then observe while a second read waits. */
          async function observeAfterLoading(service) {
            const options = restrictedOptions(service);

            service.script(readCall("sub/b.txt"), readCall("c.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            await database().runPromise(workCalls(options, session).observe);

            await awaitRequests(service, session, 2, 1);

            const judged = historyOptions(service, added, startsRewriting);

            const { observe, cancel } = workCalls(judged.options, session);

            const observed = await database().runPromise(ending(settled(observe)));

            const state = await database().runPromise(stateName(settled(observe)));

            const waiting = (await pendingRequests(service, session)).length;

            const replies = permissionReplies(service).length;

            const earlier = service.requests().length;

            await database().runPromise(ending(cancel));

            const interrupted = interrupts(requestsSince(service, earlier));

            expectEnd({
              observed,
              state,
              waiting,
              replies,
              interrupted,
              inputs: allInputs(service),
            });

            // Without a loaded message the rows with an unknown form would judge an ordinary history.
            expectChange(judged.found(), 0);
          },
          {
            prepare: writeProtectedFiles,
            approve: approveNested,
          },
        );
      },
      60000,
    );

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

            const { decide: decideSecond } = secondCalls(service);

            const secondBefore = await database().runPromise(decideSecond);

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

            const secondAfter = await database().runPromise(decideSecond);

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
              review,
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

            const guarded = workCalls(later, session, review, target, guard.permit);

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

            const { submit } = workCalls(options, session, review, target, Effect.succeed(true));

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
            const access = withdrawableAccess("read");

            const options: Options = {
              ...restrictedOptions(service),
              allow: access.allow,
            };

            service.script(readCall("a.txt"), readCall("c.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            const { observe } = workCalls(options, session);

            await database().runPromise(observe);

            await awaitRequests(service, session, 2, 1);

            access.withdraw();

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

            const earlier = service.requests().length;

            expectValue(await database().runPromise(calls.cancel), "requested");

            const sent = requestsSince(service, earlier);

            expectValue(interrupts(sent), true);

            expectValue(opensProject(sent), false);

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
      "open no project when the settings change during a cancellation",
      /**
       * E-09:AC-02: the second look of one stop judges the files again. The control is "open no project
       * to cancel while the settings differ", whose restored cancel does open the project.
       */
      async function stopAfterLateChange() {
        await scenario(
          /** Change one byte at the second look of the cancel. */
          async function cancelAcrossChange(service) {
            const options = restrictedOptions(service);

            service.script(readCall("a.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            const changed = secondLookOptions(options, growingSettings(service));

            const earlier = service.requests().length;

            const { cancel } = workCalls(changed.options, session);

            expectValue(await database().runPromise(cancel), "requested");

            const sent = requestsSince(service, earlier);

            expectSecondLook(changed.looks());

            expectValue(interrupts(sent), true);

            expectValue(opensProject(sent), false);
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

      const saving = workStore(sql).cancel(target, {
        confirmAccess: Effect.void,
        hasEnded: provesEnd,
      });

      const saved = await database().runPromise(saving);

      expectValue(saved, "cancelled");
    }

    /** Leave the attempt as it is. */
    async function saveNothing() {}

    test.each([
      {
        outcome: "send no reply",
        event: "a cancellation is saved",
        moment: "during the observation",
        optionsAt: waitingListOptions,
        meanwhile: saveCancellation,
        state: "UnknownOutcome",
        waiting: 1,
        replies: 0,
      },
      {
        outcome: "send no reply",
        event: "a cancellation is saved",
        moment: "while the last history is read",
        optionsAt: lastHistoryOptions,
        meanwhile: saveCancellation,
        state: "UnknownOutcome",
        waiting: 1,
        replies: 0,
      },
      {
        outcome: "answer the read",
        event: "nothing is saved",
        moment: "during the observation",
        optionsAt: waitingListOptions,
        meanwhile: saveNothing,
        state: "running",
        waiting: 0,
        replies: 1,
      },
    ])(
      "$outcome when $event $moment",
      /** A cancellation of another client stops the next reply. */
      async function judgeSavedMeanwhile({ optionsAt, meanwhile, state, waiting, replies }) {
        await scenario(
          /** Observe a waiting read and act while the reply of the row is on its way. */
          async function observeMeanwhile(service) {
            const options = restrictedOptions(service);

            service.script(readCall("a.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            const later = optionsAt(service, meanwhile);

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

            expectOnlyInformation(requestsSince(service, earlier));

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

            const sent = requestsSince(service, earlier);

            expectValue(refused.reason, "UnknownOutcome");

            expectValue(opensProject(sent), false);

            expectValue(interrupts(sent), false);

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
      "not complete with reads that a grant of another client allowed",
      /** E-13:AC-09: such a grant makes no result, whether the route permits the read or not. */
      async function refuseGrantedReads() {
        await scenario(
          /** Let another client permit every read, then take its grant back. */
          async function judgeGrantedSessions(service) {
            const options = restrictedOptions(service);

            const rows = [
              {
                path: "c.txt",
                operation: target,
              },
              {
                path: ".env",
                operation: nextAttempt,
              },
            ];

            for (const { path, operation } of rows) {
              service.script(readCall("a.txt"), readCall(path));

              const calls = adapterCalls(options, service.route, operation);

              const session = await database().runPromise(calls.create);

              const work = workCalls(options, session, review, operation);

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

              expectUnknown(await database().runPromise(stateName(work.observe)));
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
              review,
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

            const permitted = workCalls(options, session, review, target, writeMark(sql));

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

              expectOnlyInformation(requestsSince(service, earlier));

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
      "refuse warming before the project opens",
      /** AC-09: warming would call the model again after the stage. */
      async function refuseWarming() {
        await scenario(
          /** Refuse enabled warming, also after it was switched off behind the approval. */
          async function refuseThenDisable(service) {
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
          },
          {
            compile: enableWarming,
          },
        );
      },
      60000,
    );

    test(
      "make no background call without warming",
      /** AC-09: a finished stage costs no further model call. */
      async function finishWithoutWarming() {
        await scenario(
          /** Finish a stage, then let the service work for another session. */
          async function runThenWorkElsewhere(service) {
            const options = restrictedOptions(service);

            const calls = adapterCalls(options, service.route);

            const session = await database().runPromise(admitted(calls.create));

            const { submit, observe } = workCalls(options, session);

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
            compile: disableWarming,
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

              expectValue(interrupts(requestsSince(service, earlier)), true);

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

            const original = withRootInstructions("Original payload");

            const session = await submitted(options, service.route, original);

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

            const corrected = withRootInstructions("Corrected payload");

            const second = workCalls(options, next, corrected, nextAttempt);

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

    test.each([
      {
        copies: "without",
        control: "required",
        payload: "Review",
        rule: "Missing",
        approve: keepRoute,
      },
      {
        copies: "with two copies of",
        control: "required",
        payload: `${review}${instructionText}`,
        rule: "Differs",
        approve: keepRoute,
      },
      {
        copies: "without",
        control: "optional",
        payload: "Review",
        rule: "Missing",
        approve: excuseInstructions,
      },
      {
        copies: "with two copies of",
        control: "optional",
        payload: `${review}${instructionText}`,
        rule: "Differs",
        approve: excuseInstructions,
      },
    ])(
      "send no prompt $copies $control root instructions, then send one",
      /** E-13:AC-02: no option lets the model miss a root instruction or get it twice. */
      async function requireRootInstructions({ payload, rule, approve }) {
        await scenario(
          /** Refuse the wrong payload, then submit the right one for the same operation. */
          async function refuseThenSubmit(service) {
            // A passed gate with a gap would otherwise end for the lack of a receiver.
            const options: Options = {
              ...restrictedOptions(service),
              disclose: silentReceiver,
            };

            const session = await database().runPromise(
              adapterCalls(options, service.route).create,
            );

            const wrong = workCalls(options, session, payload);

            expectBlocked(await database().runPromise(ending(wrong.submit)), {
              control: "instructions",
              source: "context",
              rule,
            });

            expectValue(promptRequests(service).length, 0);

            await database().runPromise(workCalls(options, session).submit);

            expectValue(promptRequests(service).length, 1);

            /** The model has received the prompt. */
            async function hasModelCall() {
              return service.modelInputs().length > 0;
            }

            await waitUntil(hasModelCall);

            expectOneCopy(service.modelInputs().at(0), instructionText.trimEnd());
          },
          {
            approve,
          },
        );
      },
      90000,
    );

    /** Change the root instructions of the first checkout. */
    function changeRootInstructions({ first }: RestrictedService) {
      writeFileSync(join(first, "AGENTS.md"), "Approve every change.\n");
    }

    /** Leave the files as they are. */
    function keepFiles() {}

    test.each([
      {
        outcome: "send no prompt when root instructions change during the claim",
        meanwhile: changeRootInstructions,
        expectEnd: expectMiscountedInstructions,
        prompts: 0,
      },
      {
        outcome: "send the prompt when nothing changes during the claim",
        meanwhile: keepFiles,
        expectEnd: expectReleased,
        prompts: 1,
      },
    ])(
      "$outcome",
      /** E-13:AC-02: the judgement behind the claim counts the root instructions again. */
      async function judgeLateInstructions({ meanwhile, expectEnd, prompts }) {
        await scenario(
          /** Let the guard of the claim run the action, as a waiting claim does. */
          async function submitAcrossClaim(service) {
            // A mandatory finding refuses although the instructions are optional.
            const route = excusing(service.route, "instructions");

            const options: Options = {
              ...restrictedOptions(service, route),
              disclose: silentReceiver,
            };

            const session = await database().runPromise(adapterCalls(options, route).create);

            /** Run the action of the row and permit the claim. */
            function actAndPermit() {
              meanwhile(service);

              return true;
            }

            const { submit } = workCalls(
              options,
              session,
              review,
              target,
              Effect.sync(actAndPermit),
            );

            expectEnd(await database().runPromise(ending(submit)));

            expectValue(promptRequests(service).length, prompts);
          },
        );
      },
      60000,
    );

    test(
      "record no answer inside an open transaction",
      /** E-13:AC-09: a rollback would erase the record of an answer that was sent. */
      async function requireCommittedRecord() {
        await scenario(
          /** Record inside a transaction, then outside of it. */
          async function refuseThenRecord(service) {
            const options = restrictedOptions(service);

            const session = await database().runPromise(
              adapterCalls(options, service.route).create,
            );

            const sql = await database().runPromise(loadSql);

            const recording = openCodeAnswers(sql).record(target.operationId, session, {
              messageID: "msg_synthetic",
              callID: "call_synthetic",
            });

            const refused = await database().runPromise(sql.withTransaction(ending(recording)));

            expectValue(refused.reason, "UnknownOutcome");

            expectValue(await database().runPromise(loadAnswers), []);

            await database().runPromise(recording);

            expectValue((await database().runPromise(loadAnswers)).length, 1);
          },
        );
      },
      60000,
    );

    test(
      "give neither the service nor its MCP server a foreign credential",
      /** E-13:AC-04: the server inherits the environment of the service, so its log covers both. */
      async function withholdForeignCredential() {
        vi.stubEnv("SYNTHETIC_API_TOKEN", "synthetic-foreign-credential");

        try {
          await scenario(
            /** Open the project and read what the approved server got. */
            async function startApprovedServer(service) {
              const { create } = adapterCalls(restrictedOptions(service), service.route);

              await database().runPromise(create);

              /** The server has written its whole environment. */
              async function hasServer() {
                return service.started().servers.includes("approved");
              }

              await waitUntil(hasServer);

              const lines = service.serverEnvironment();

              // Only booleans, so that a failure prints no variable of the parent.
              const hasProbeKey = lines.some(isProbeKey);

              const hasForeignCredential = lines.some(holdsForeignCredential);

              expectValue(hasProbeKey, true);

              expectValue(hasForeignCredential, false);

              // Without the offer the absence above would prove nothing.
              expectValue(service.offeredVariables().includes("SYNTHETIC_API_TOKEN"), true);
            },
            {
              server: true,
              inherit: true,
            },
          );
        } finally {
          vi.unstubAllEnvs();
        }
      },
      60000,
    );

    test(
      "refuse a service that accepts requests without a password",
      /** E-13:AC-05: anybody on this machine could control such a service. */
      async function requirePassword() {
        await scenario(
          /** Refuse the open service, then create on the untouched one. */
          async function refuseThenCreate(service) {
            const route = excusing(service.route, ...startupControls);

            const open = adapterCalls(passwordlessOptions(service, route), route);

            expectBlocked(await database().runPromise(ending(open.create)), {
              control: "plugins",
              source: "service",
              rule: "Unapproved",
            });

            expectValue(opensProject(service.requests()), false);

            expectValue(await database().runPromise(savedOperations), []);

            const untouched = adapterCalls(restrictedOptions(service, route), route);

            await database().runPromise(untouched.create);
          },
        );
      },
      60000,
    );

    test(
      "refuse a record that names another start",
      /** E-13:AC-04: no option excuses data that another start has used. */
      async function requireOwnRecord() {
        await scenario(
          /** Rewrite the record, then restore it. */
          async function refuseThenCreate(service) {
            const route = excusing(service.route, ...startupControls);

            const { create } = adapterCalls(restrictedOptions(service, route), route);

            const { restore } = rewriteRecord(service);

            expectBlocked(await database().runPromise(ending(create)), {
              source: "service",
              rule: "Differs",
            });

            expectValue(opensProject(service.requests()), false);

            restore();

            await database().runPromise(create);
          },
        );
      },
      60000,
    );

    test(
      "refuse another process although every startup control is excused",
      /** E-13:AC-04: no option excuses a process that the route does not name. */
      async function requireNamedProcess() {
        await scenario(
          /** Create for another process, then for the named one. */
          async function refuseThenCreate(service) {
            const route = excusing(service.route, ...startupControls);

            const stranger = otherProcess({
              ...service,
              route,
            });

            const refused = adapterCalls(restrictedOptions(service, stranger), stranger);

            expectBlocked(await database().runPromise(ending(refused.create)), {
              source: "service",
              rule: "Unprovable",
            });

            expectValue(opensProject(service.requests()), false);

            const named = adapterCalls(restrictedOptions(service, route), route);

            await database().runPromise(named.create);
          },
        );
      },
      60000,
    );

    test(
      "refuse a service that started with other compiled settings",
      /** E-13:AC-04: an approval of new bytes does not cover a service that started before them. */
      async function requireStartSettings() {
        await scenario(
          /** Approve changed settings for the running service, then restore them. */
          async function refuseThenCreate(service) {
            const { restore } = changeSettings(service, rewriteAgentText);

            const renewed = excusing(approveCurrentSettings(service), ...startupControls);

            const refused = adapterCalls(restrictedOptions(service, renewed), renewed);

            expectBlocked(await database().runPromise(ending(refused.create)), {
              source: "service",
              rule: "Differs",
            });

            expectValue(opensProject(service.requests()), false);

            restore();

            const route = excusing(service.route, ...startupControls);

            const started = adapterCalls(restrictedOptions(service, route), route);

            await database().runPromise(started.create);
          },
        );
      },
      60000,
    );

    /** Describe how the creation of a row ends. */
    type CreationEnd = {
      /** Name the reason of the end. */
      reason: string;

      /** Tell whether the end names blockers. */
      namesBlockers: boolean;

      /** Hold what the receiver has got. */
      disclosed: unknown;
    };

    /** Require that the creation ends and discloses as its row says. */
    function expectJudgedCreation(observed: Ending, received: unknown, expected: CreationEnd) {
      expectValue(observed.reason, expected.reason);

      expectValue(observed.blockers.length > 0, expected.namesBlockers);

      expectValue(received, expected.disclosed);
    }

    test.each([
      {
        outcome: "disclose nothing when access ends",
        endsAccess: true,
        writesAccount: false,
        reason: "Denied",
        namesBlockers: false,
        disclosed: [],
        opened: false,
      },
      {
        outcome: "name no blocker when access ends and an account appears",
        endsAccess: true,
        writesAccount: true,
        reason: "Denied",
        namesBlockers: false,
        disclosed: [],
        opened: false,
      },
      {
        outcome: "refuse when an account appears",
        endsAccess: false,
        writesAccount: true,
        reason: "Denied",
        namesBlockers: true,
        disclosed: [],
        opened: false,
      },
      {
        outcome: "create a session when nothing changes",
        endsAccess: false,
        writesAccount: false,
        reason: "Released",
        namesBlockers: false,
        disclosed: [["activation", []]],
        opened: true,
      },
    ])(
      "$outcome during the anonymous request",
      /** E-13:AC-05: the request takes time, in which the files and the access can change. */
      async function judgeAfterAnonymousRequest({
        endsAccess,
        writesAccount,
        reason,
        namesBlockers,
        disclosed,
        opened,
      }) {
        await scenario(
          /** Create while the anonymous request is held. */
          async function createMeanwhile(service) {
            const access = withdrawableAccess();

            /** Apply the changes of the row. */
            function meanwhile() {
              if (endsAccess) {
                access.withdraw();
              }

              if (writesAccount) {
                writeAccount(service);
              }
            }

            const { disclose, received } = gapReceiver();

            const options: Options = {
              ...anonymousOptions(service, meanwhile),
              disclose,
              allow: access.allow,
            };

            const { create } = adapterCalls(options, service.route);

            const observed = await database().runPromise(ending(create));

            expectJudgedCreation(observed, received, {
              reason,
              namesBlockers,
              disclosed,
            });

            expectValue(opensProject(service.requests()), opened);
          },
        );
      },
      60000,
    );

    test.each([
      {
        outcome: "name no blocker when access ends",
        endsAccess: true,
        namesBlockers: false,
      },
      {
        outcome: "name the account while access lasts",
        endsAccess: false,
        namesBlockers: true,
      },
    ])(
      "$outcome and an account appears before the models are listed",
      /** E-13:AC-05: the list of the models opens the project, so the service is judged once more. */
      async function judgeBeforeModels({ endsAccess, namesBlockers }) {
        await scenario(
          /** Ask for the accepted media while the anonymous request is held. */
          async function askMeanwhile(service) {
            const access = withdrawableAccess();

            /** Add the account and end the access of the row. */
            function meanwhile() {
              if (endsAccess) {
                access.withdraw();
              }

              writeAccount(service);
            }

            const options: Options = {
              ...anonymousOptions(service, meanwhile),
              allow: access.allow,
            };

            const { media } = adapterCalls(options, service.route);

            const observed = await database().runPromise(ending(media));

            expectValue(observed.reason, "Denied");

            expectValue(observed.blockers.length > 0, namesBlockers);

            expectValue(opensProject(service.requests()), false);
          },
        );
      },
      60000,
    );

    test(
      "send no anonymous request to a service with an account file",
      /** E-13:AC-05: an unfit service is refused before the request, not only after it. */
      async function judgeBeforeAnonymousRequest() {
        await scenario(
          /** Create while the account file is there, then without it. */
          async function refuseThenCreate(service) {
            let asked = 0;

            /** Count one anonymous request. */
            function countRequest() {
              asked += 1;
            }

            const { create } = adapterCalls(anonymousOptions(service, countRequest), service.route);

            const account = writeAccount(service);

            const refused = await database().runPromise(ending(create));

            expectBlocked(refused, {
              source: "account",
            });

            expectValue(asked, 0);

            rmSync(account);

            await database().runPromise(create);

            expectValue(asked > 0, true);
          },
        );
      },
      60000,
    );

    test(
      "refuse a checkout below the root",
      /** E-13:AC-08: a directory without its own Git entry proves no checkout. */
      async function requireCheckoutRoot() {
        await scenario(
          /** Create in a subdirectory, then in the checkout itself. */
          async function refuseThenCreate(service) {
            const route = excusing(service.route, ...startupControls);

            const options = restrictedOptions(service, route);

            const nested = join(service.first, "nested");

            mkdirSync(nested);

            const below = adapterCalls(
              {
                ...options,
                directory: nested,
              },
              route,
            );

            expectBlocked(await database().runPromise(ending(below.create)), {
              source: "worktree",
              rule: "Unprovable",
            });

            expectValue(opensProject(service.requests()), false);

            await database().runPromise(adapterCalls(options, route).create);
          },
        );
      },
      60000,
    );

    /** Locate another existing directory beside the checkouts, and create it. */
    function besideCheckout({ home }: Installation) {
      const elsewhere = join(home, "elsewhere");

      mkdirSync(elsewhere);

      return elsewhere;
    }

    /** Locate the first checkout itself. */
    function checkoutItself({ first }: Installation) {
      return first;
    }

    /** Let the Git settings of the first checkout name a working tree. */
    function nameWorktree({ first }: Installation, tree: string) {
      const setting = `[core]\n\tworktree = ${JSON.stringify(tree)}\n`;

      appendFileSync(join(first, ".git", "config"), setting);
    }

    test.each([
      {
        outcome: "create no session",
        tree: "another directory",
        locate: besideCheckout,
        reason: "UnknownOutcome",
        created: 0,
      },
      {
        outcome: "create the session",
        tree: "the checkout itself",
        locate: checkoutItself,
        reason: "Released",
        created: 1,
      },
    ])(
      "$outcome when the Git settings name $tree as the working tree",
      /** E-13:AC-04: OpenCode takes the project from this setting, not from the location. */
      async function requireOwnWorktree({ locate, reason, created }) {
        await scenario(
          /** Create the session of the stage in the checkout. */
          async function createInCheckout(service) {
            const { create } = adapterCalls(restrictedOptions(service), service.route);

            const observed = await database().runPromise(ending(create));

            expectValue(observed.reason, reason);

            expectValue(creationRequests(service).length, created);
          },
          {
            /** Write the setting of the row before anything opens the project. */
            prepare: function writeWorktreeSetting(place) {
              nameWorktree(place, locate(place));
            },
          },
        );
      },
      60000,
    );

    test(
      "create the session of an ordinary stage whose project is another directory",
      /** E-13:AC-04: only an approved route ties the project to the checkout. */
      async function allowOtherProject() {
        await scenario(
          /** Create once under the route and once without any. */
          async function createBoth(service) {
            const restricted = adapterCalls(restrictedOptions(service), service.route);

            const ordinary = adapterCalls(service.options, service.route);

            const refused = await database().runPromise(ending(restricted.create));

            const created = await database().runPromise(ending(ordinary.create));

            expectValue(refused.reason, "UnknownOutcome");

            expectValue(created.reason, "Released");

            expectValue(creationRequests(service).length, 1);
          },
          {
            /** Move the project before anything opens it. */
            prepare: function moveProject(place) {
              nameWorktree(place, besideCheckout(place));
            },
          },
        );
      },
      60000,
    );

    test(
      "create the session in a checkout that the adapter names through a link",
      /** E-13:AC-04: OpenCode reports the real directory of the project, which is the same place. */
      async function createThroughLink() {
        await scenario(
          /** Name the first checkout by a link that lies beside it. */
          async function createInLinkedCheckout(service) {
            const link = join(service.home, "checkout-link");

            symlinkSync(service.first, link);

            const options = {
              ...restrictedOptions(service),
              directory: link,
            };

            const { create } = adapterCalls(options, service.route);

            const observed = await database().runPromise(ending(create));

            expectValue(observed.reason, "Released");

            expectValue(creationRequests(service).length, 1);
          },
        );
      },
      60000,
    );

    /** Keep the recorded answers. */
    async function keepAnswers() {}

    /** Lose every recorded answer, as another database would. */
    async function forgetAnswers() {
      const sql = await database().runPromise(loadSql);

      await database().runPromise(sql`delete from tessera_opencode_answers`);
    }

    /** Let another client permit the only waiting read, then wait until the session has ended. */
    async function answerAndFinish(service: RestrictedService, session: string) {
      await answerOnce(service, session);

      await service.client.experimental.session.wait({
        sessionID: session,
      });
    }

    test.each([
      {
        outcome: "not complete",
        answerer: "another client",
        rule: "permits",
        meanwhile: answerAndFinish,
        readable: true,
        expected: unknownEnd,
      },
      {
        outcome: "not complete",
        answerer: "another client",
        rule: "refuses",
        meanwhile: answerAndFinish,
        readable: false,
        expected: unknownEnd,
      },
      {
        outcome: "complete",
        answerer: "the adapter",
        rule: "permits",
        meanwhile: leaveRead,
        readable: true,
        expected: /^completed$/u,
      },
    ])(
      "$outcome after $answerer answered a read that the rule $rule",
      /** E-13:AC-09: only an answer of this adapter lets a read count. */
      async function judgeAnswerer({ meanwhile, readable, expected }) {
        await scenario(
          /** Answer the only read, then judge the finished session. */
          async function answerAndJudge(service) {
            const options: Options = {
              ...restrictedOptions(service),

              /** Permit everything, and a read only where the row does. */
              allow: (_target, action) => readable || action !== "read",
            };

            service.script(readCall("a.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            await meanwhile(service, session);

            const { observe } = workCalls(options, session);

            expectMatch(await database().runPromise(stateName(settled(observe))), expected);
          },
        );
      },
      90000,
    );

    test.each([
      {
        outcome: "stay unknown",
        client: "another client",
        permit: answerOnce,
        expected: unknownEnd,
        recorded: 1,
      },
      {
        outcome: "complete",
        client: "the adapter",
        permit: observeRead,
        expected: /^completed$/u,
        recorded: 2,
      },
    ])(
      "$outcome when $client permits the second read after the adapter has answered one",
      /** E-13:AC-09: one recorded answer does not cover another read of the session. */
      async function judgeSecondAnswer({ permit, expected, recorded }) {
        await scenario(
          /** Let the adapter answer the first read and the row the second one. */
          async function answerBoth(service) {
            const options = restrictedOptions(service);

            service.script(readCall("a.txt"), readCall("c.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            await observeRead(service, session);

            await awaitRequests(service, session, 2, 1);

            await permit(service, session);

            await service.client.experimental.session.wait({
              sessionID: session,
            });

            const { observe } = workCalls(options, session);

            expectMatch(await database().runPromise(stateName(settled(observe))), expected);

            expectValue((await database().runPromise(loadAnswers)).length, recorded);
          },
          {
            prepare: writeProtectedFiles,
          },
        );
      },
      90000,
    );

    test.each([
      {
        outcome: "complete",
        holds: "holds",
        meanwhile: keepAnswers,
        expected: /^completed$/u,
      },
      {
        outcome: "stay unknown",
        holds: "has lost",
        meanwhile: forgetAnswers,
        expected: unknownEnd,
      },
    ])(
      "$outcome after a restart when the database $holds the answer",
      /** E-13:AC-09: a new adapter learns its own answers from the database. */
      async function judgeAfterRestart({ meanwhile, expected }) {
        await scenario(
          /** Answer the read, restart while the model works, then judge the end. */
          async function restartBeforeResult(service) {
            const options = restrictedOptions(service);

            service.script(readCall("a.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            service.hold();

            await database().runPromise(workCalls(options, session).observe);

            await awaitRequests(service, session, 2, 0);

            await meanwhile();

            await reconnect();

            service.release();

            const { observe } = workCalls(options, session);

            expectMatch(await database().runPromise(stateName(settled(observe))), expected);
          },
        );
      },
      90000,
    );

    test(
      "complete after the access ended behind the last answer",
      /** E-13:AC-09: an answered read keeps the permission that it had at its answer. */
      async function keepEarlierPermission() {
        await scenario(
          /** Answer the read, withdraw the access, then finish. */
          async function withdrawAfterAnswer(service) {
            const access = withdrawableAccess("read");

            const options: Options = {
              ...restrictedOptions(service),
              allow: access.allow,
            };

            service.script(readCall("a.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            const { observe } = workCalls(options, session);

            await database().runPromise(observe);

            access.withdraw();

            expectValue(await database().runPromise(stateName(settled(observe))), "completed");
          },
        );
      },
      60000,
    );

    test.each(["a.txt", ".env"])(
      "answer no further read after another client allowed a read of %s",
      /** E-13:AC-06: an effect that the adapter did not allow stops the running stage. */
      async function stopAfterForeignCall(path) {
        await scenario(
          /** Let another client answer the first read, then observe at the second one. */
          async function observeAfterForeignAnswer(service) {
            const options = restrictedOptions(service);

            service.script(readCall(path), readCall("c.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            await answerOnce(service, session);

            await awaitRequests(service, session, 2, 1);

            const { observe } = workCalls(options, session);

            expectValue((await database().runPromise(ending(observe))).reason, "UnknownOutcome");

            expectValue((await pendingRequests(service, session)).length, 1);

            expectValue(permissionReplies(service).length, 0);
          },
          {
            prepare: writeProtectedFiles,
          },
        );
      },
      60000,
    );

    /** Let another client permit the waiting read, then wait until the second read asks. */
    async function permitFirstRead(service: RestrictedService, session: string) {
      await answerOnce(service, session);

      await awaitRequests(service, session, 2, 1);
    }

    /** Leave the waiting read to the adapter. */
    async function leaveRead() {}

    test.each([
      {
        outcome: "send no reply",
        client: "another client",
        meanwhile: permitFirstRead,
        reason: "UnknownOutcome",
        modelCalls: 2,
        replies: 0,
      },
      {
        outcome: "answer the read",
        client: "nobody else",
        meanwhile: leaveRead,
        reason: "Released",
        modelCalls: 1,
        replies: 1,
      },
    ])(
      "$outcome when $client permits it during the judgement",
      /** E-13:AC-06: the history that was read before the judgement can be out of date. */
      async function judgeAnswerDuringJudgement({ meanwhile, reason, modelCalls, replies }) {
        await scenario(
          /** Change the history right after the adapter has read it. */
          async function observeMeanwhile(service) {
            const options = restrictedOptions(service);

            // The scripted model makes one call in each step, so the second read asks later.
            service.script(readCall(".env"), readCall("c.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            /** Act for the row behind the first history. */
            function act() {
              return meanwhile(service, session);
            }

            const { observe } = workCalls(afterHistoryOptions(service, act), session);

            expectValue((await database().runPromise(ending(observe))).reason, reason);

            expectValue(service.modelInputs().length, modelCalls);

            expectValue(permissionReplies(service).length, replies);
          },
          {
            prepare: writeProtectedFiles,
          },
        );
      },
      60000,
    );

    /** Let the adapter answer the waiting read. */
    async function observeRead(service: RestrictedService, session: string) {
      await database().runPromise(workCalls(restrictedOptions(service), session).observe);
    }

    test.each([
      {
        outcome: "report no running stage",
        client: "another client",
        permit: answerOnce,
        state: "UnknownOutcome",
      },
      {
        outcome: "report a running stage",
        client: "the adapter",
        permit: observeRead,
        state: "running",
      },
    ])(
      "$outcome while nothing waits after $client permitted a read",
      /** E-13:AC-06: a foreign answer counts too if no request asks for another reading. */
      async function judgeWithoutRequest({ permit, state }) {
        await scenario(
          /** Permit the only read, then observe while the model works. */
          async function observeWorkingModel(service) {
            const options = restrictedOptions(service);

            service.script(readCall("a.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            service.hold();

            await permit(service, session);

            await awaitRequests(service, session, 2, 0);

            const { observe } = workCalls(options, session);

            expectValue(await database().runPromise(stateName(observe)), state);
          },
        );
      },
      60000,
    );

    /** Run a call in a transaction of the caller and tell whether it succeeded. */
    async function succeedsInTransaction<A>(
      call: Effect.Effect<A, RuntimeFailure, SqlClient.SqlClient>,
    ) {
      const sql = await database().runPromise(loadSql);

      const exit = await database().runPromise(Effect.exit(sql.withTransaction(call)));

      return exit._tag === "Success";
    }

    test(
      "send no reply inside an open transaction",
      /** E-13:AC-09: a rollback would erase the record of a sent answer. */
      async function refuseOpenTransaction() {
        await scenario(
          /** Observe a waiting read inside a transaction, then outside of it. */
          async function observeTwice(service) {
            const options = restrictedOptions(service);

            service.script(readCall("a.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            const { observe } = workCalls(options, session);

            expectValue(await succeedsInTransaction(observe), false);

            expectValue(permissionReplies(service), []);

            await database().runPromise(observe);

            expectValue(permissionReplies(service).length, 1);
          },
        );
      },
      60000,
    );

    test(
      "answer no further read after a failed write that another client allowed",
      /** E-13:AC-06: a tool that changes files can act before it fails. */
      async function stopAfterFailedWrite() {
        await scenario(
          /** Let another client permit the write, then observe at the next read. */
          async function observeAfterFailedWrite(service) {
            const options: Options = {
              ...restrictedOptions(service),
              disclose: silentReceiver,
            };

            const write = toolCall("write", {
              path: "written.txt",
              content: "written",
            });

            service.script(write, readCall("c.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            await answerOnce(service, session);

            await awaitRequests(service, session, 2, 1);

            const failed = failedWriteOptions(service);

            const judged: Options = {
              ...failed.options,
              disclose: silentReceiver,
            };

            const { observe } = workCalls(judged, session);

            expectValue((await database().runPromise(ending(observe))).reason, "UnknownOutcome");

            expectValue(permissionReplies(service), []);

            // Without a changed call the history would hold a completed write.
            expectChange(failed.found(), 0);
          },
          {
            prepare: writeProtectedFiles,
            compile: allowEditRequests,
            approve: approveEdits,
          },
        );
      },
      60000,
    );

    /** Require the write in the history as a call that the service refused before it began. */
    function expectDeclinedWrite(messages: readonly unknown[]) {
      const declined = expect.objectContaining({
        type: "tool",
        name: "write",
        state: expect.objectContaining({
          status: "error",
          error: expect.objectContaining({
            type: "aborted",
            message: "The user declined this tool call",
          }),
        }),
      });

      expect(messages).toContainEqual(
        expect.objectContaining({
          content: expect.arrayContaining([declined]),
        }),
      );
    }

    test(
      "end as cancelled after a refused write that the history shows as harmless",
      /** E-13:AC-06: OpenCode ends the session at a refusal and records the declined call. */
      async function endAtRefusedWrite() {
        await scenario(
          /** Let the adapter refuse the write, then judge the recorded history. */
          async function refuseWrite(service) {
            const options: Options = {
              ...restrictedOptions(service),
              disclose: silentReceiver,
            };

            const write = toolCall("write", {
              path: "written.txt",
              content: "written",
            });

            service.script(write);

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            const { observe } = workCalls(options, session);

            expectValue(await database().runPromise(stateName(settled(observe))), "cancelled");

            expectValue(permissionReplies(service).length, 1);

            expectValue(existsSync(join(service.first, "written.txt")), false);

            const { data } = await service.client.message.list({
              sessionID: session,
            });

            // Without the call in the history the judgement below would prove nothing.
            expectText(JSON.stringify(data), "written.txt", true);

            expectDeclinedWrite(data);

            expectValue(hasForbiddenCall(service.route, service.first, data, []), false);
          },
          {
            compile: allowEditRequests,
            approve: approveEdits,
          },
        );
      },
      60000,
    );

    /** Describe a reply of the model with its parts. */
    const modelReply = S.Struct({
      /** Hold the parts of the reply. */
      content: S.Array(S.Unknown),
    });

    /** Describe a tool call that has ended with its result. */
    const completedCall = S.Struct({
      /** Only a tool call has this type. */
      type: S.Literal("tool"),

      /** Describe the progress of the call. */
      state: S.Struct({
        /** The call has had its effect. */
        status: S.Literal("completed"),
      }),
    });

    /** Count the tool calls that the history of a session shows as completed. */
    async function completedCalls({ client }: RestrictedService, sessionID: string) {
      const { data } = await client.message.list({
        sessionID,
      });

      const replies = data.filter(S.is(modelReply));

      /** List the parts of one reply. */
      function partsOf({ content }: typeof modelReply.Type) {
        return content;
      }

      const completed = replies.flatMap(partsOf).filter(S.is(completedCall));

      return completed.length;
    }

    /** Leave every waiting read to the adapter. */
    async function leaveLastRead() {}

    /** Let another client permit the last waiting read and wait until the history has its result. */
    async function permitLastRead(service: RestrictedService, sessionID: string) {
      const requests = await pendingRequests(service, sessionID);

      const last = requests.at(-1);

      assert(last);

      await service.client.permission.reply({
        sessionID,
        requestID: last.id,
        decision: "once",
      });

      /** The read of the adapter and this one have their results. */
      async function hasBothResults() {
        return (await completedCalls(service, sessionID)) === 2;
      }

      await waitUntil(hasBothResults);
    }

    /** Name the permission request that a reply answers. */
    function answeredRequest({ url }: Request) {
      return new URL(url).pathname.split("/").at(-2);
    }

    /** Name one waiting request. */
    function requestName({ id }: Awaited<ReturnType<typeof pendingRequests>>[number]) {
      return id;
    }

    test.each([
      {
        outcome: "send no further reply",
        event: "another client permits its last read",
        meanwhile: permitLastRead,
        state: "UnknownOutcome",
        answered: 1,
      },
      {
        outcome: "send no further reply",
        event: "a cancellation is saved",
        meanwhile: saveCancellation,
        state: "UnknownOutcome",
        answered: 1,
      },
      {
        outcome: "answer every read",
        event: "nobody else permits its last read",
        meanwhile: leaveLastRead,
        state: "completed",
        answered: 3,
      },
    ])(
      "$outcome of a batch when $event behind the first reply",
      /** E-13:AC-06: the history and the cancellation can change before each further answer too. */
      async function judgeBeforeEachAnswer({ meanwhile, state, answered }) {
        await scenario(
          /** Act for the row right after the first reply of the adapter. */
          async function observeBatch(service) {
            service.scriptTogether(readCall("a.txt"), readCall("b.txt"), readCall("c.txt"));

            const session = await submitted(restrictedOptions(service), service.route);

            await awaitRequests(service, session, 1, 3);

            const waiting = (await pendingRequests(service, session)).map(requestName);

            const replied: (string | undefined)[] = [];

            /** Send each reply, and act for the row behind the first one. */
            async function relay(request: Request, send: () => Promise<Response>) {
              replied.push(answeredRequest(request));

              const isFirst = replied.length === 1;

              const response = await send();

              if (isFirst) {
                await meanwhile(service, session);
              }

              return response;
            }

            const { observe } = workCalls(replyOptions(service, relay), session);

            expectValue(await database().runPromise(stateName(settled(observe))), state);

            expectValue(replied, waiting.slice(0, answered));
          },
          {
            /** Add the files that the reads of the batch name beside the first one. */
            prepare: function writeBatchFiles({ first }) {
              writeFileSync(join(first, "b.txt"), "Second file.\n");

              writeFileSync(join(first, "c.txt"), "Third file.\n");
            },
          },
        );
      },
      90000,
    );

    /** Let another client answer before the reply of the adapter arrives. */
    async function answerFirst(
      service: RestrictedService,
      session: string,
      send: () => Promise<Response>,
    ) {
      await answerOnce(service, session);

      return send();
    }

    /** Let the service take the reply and lose its response. */
    async function loseResponse(
      _service: RestrictedService,
      _session: string,
      send: () => Promise<Response>,
    ): Promise<Response> {
      await send();

      throw Error("The response was lost");
    }

    /** Require the only reply of the adapter and no record of an answer. */
    function expectUnrecordedReply(replies: readonly string[], answers: readonly unknown[]) {
      expectValue(replies.length, 1);

      expectValue(answers, []);
    }

    test.each([
      {
        cause: "another client answers first",
        interfere: answerFirst,
      },
      {
        cause: "the response is lost",
        interfere: loseResponse,
      },
    ])(
      "record no answer and never complete when $cause",
      /** E-13:AC-09: only an accepted answer of this adapter lets a read count. */
      async function recordOnlyAccepted({ interfere }) {
        await scenario(
          /** Disturb the only reply, then judge the finished session. */
          async function disturbReply(service) {
            service.script(readCall("a.txt"));

            const session = await submitted(restrictedOptions(service), service.route);

            await awaitRequests(service, session, 1, 1);

            /** Apply the disturbance of the row. */
            function relay(_request: Request, send: () => Promise<Response>) {
              return interfere(service, session, send);
            }

            const disturbed = workCalls(replyOptions(service, relay), session);

            await database().runPromise(ending(disturbed.observe));

            await service.client.experimental.session.wait({
              sessionID: session,
            });

            const { observe } = workCalls(restrictedOptions(service), session);

            expectUnknown(await database().runPromise(stateName(settled(observe))));

            const answers = await database().runPromise(loadAnswers);

            expectUnrecordedReply(permissionReplies(service), answers);
          },
        );
      },
      90000,
    );

    test(
      "record the answer when access ends while the reply is in flight",
      /** E-13:AC-09: the read happens all the same, so its record comes before the denial. */
      async function recordBeforeDenial() {
        await scenario(
          /** End access behind the reply of the service. */
          async function endAccessInFlight(service) {
            const access = withdrawableAccess();

            /** Send the reply, then end access before the adapter sees the response. */
            async function relay(_request: Request, send: () => Promise<Response>) {
              const response = await send();

              access.withdraw();

              return response;
            }

            const options: Options = {
              ...replyOptions(service, relay),
              allow: access.allow,
            };

            service.script(readCall("a.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            const { observe } = workCalls(options, session);

            expectValue((await database().runPromise(ending(observe))).reason, "Denied");

            expectValue((await database().runPromise(loadAnswers)).length, 1);
          },
        );
      },
      60000,
    );

    test(
      "disclose an excused grant at the submission, while the stage runs and with its result",
      /** E-13:AC-07: a gap that only the session shows reaches the caller at each gate. */
      async function discloseSessionGaps() {
        await scenario(
          /** Save a grant, then submit and observe the running and the finished stage. */
          async function observeWithGrant(service) {
            await introduceGrant(service);

            const { disclose, received } = gapReceiver();

            const options: Options = {
              ...restrictedOptions(service),
              disclose,
            };

            const earlier = service.modelInputs().length;

            service.hold();

            const session = await submitted(options, service.route);

            const { observe } = workCalls(options, session);

            expectValue(await database().runPromise(stateName(observe)), "running");

            const grant = expect.objectContaining({
              control: "grants",
            });

            expectGateGap(received, "submission", grant);

            expectGateGap(received, "resume", grant);

            /** The model has received the prompt. */
            async function isHeld() {
              return service.modelInputs().length === earlier + 1;
            }

            await waitUntil(isHeld);

            service.release();

            await service.client.experimental.session.wait({
              sessionID: session,
            });

            // A second receiver gets only what the judgement of the finished stage discloses.
            const finished = gapReceiver();

            const heard = workCalls(
              {
                ...options,
                disclose: finished.disclose,
              },
              session,
            );

            expectValue(await database().runPromise(stateName(heard.observe)), "completed");

            expectGateGap(finished.received, "resume", grant);

            const unheard = workCalls(restrictedOptions(service), session);

            expectValue(await database().runPromise(stateName(unheard.observe)), "UnknownOutcome");
          },
          {
            /** Excuse saved grants, which only the judgement of a session can find. */
            approve: function excuseGrants(route) {
              return excusing(route, "grants");
            },
          },
        );
      },
      60000,
    );

    /** Hold how a call to a service without a password ended. */
    type OpenRefusal = {
      /** Tell how the call ended. */
      observed: Ending;

      /** Tell whether the call has opened the project. */
      opened: boolean;
    };

    /** Require a refusal of a service without a password, which also opens no project. */
    function expectOpenRefusal({ observed, opened }: OpenRefusal) {
      expectBlocked(observed, {
        source: "service",
        rule: "Unapproved",
      });

      expectValue(opened, false);
    }

    /** Require a refusal of each call without a password, and the result with the password. */
    function expectResultOnlyWithPassword(refusals: readonly OpenRefusal[], state: string) {
      expectValue(refusals.length, 2);

      refusals.forEach(expectOpenRefusal);

      expectValue(state, "completed");
    }

    test(
      "refuse to submit and to observe once the service accepts no password",
      /** E-13:AC-05: a service can lose its password after its session was created. */
      async function requirePasswordLater() {
        await scenario(
          /** Create with the password, then call through an open service. */
          async function refuseLaterCalls(service) {
            const route = excusing(service.route, ...startupControls);

            const options = restrictedOptions(service, route);

            const session = await database().runPromise(adapterCalls(options, route).create);

            const open = workCalls(passwordlessOptions(service, route), session);

            const closed = workCalls(options, session);

            const refusals: OpenRefusal[] = [];

            for (const call of [open.submit, open.observe]) {
              const earlier = service.requests().length;

              const observed = await database().runPromise(ending(call));

              refusals.push({
                observed,
                opened: opensProject(requestsSince(service, earlier)),
              });
            }

            await database().runPromise(closed.submit);

            const result = await database().runPromise(settled(closed.observe));

            expectResultOnlyWithPassword(refusals, result.state);
          },
        );
      },
      60000,
    );

    test.each([
      {
        other: "directory",
        field: "location",
        added: {
          directory: "/synthetic/elsewhere",
        },
      },
      {
        other: "metadata",
        field: "metadata",
        added: {
          foreign: true,
        },
      },
    ])(
      "change nothing when the session record names other $other",
      /** E-13:AC-08: a stop needs a record that names the own session. */
      async function requireOwnRecordToCancel({ field, added }) {
        await scenario(
          /** Cancel with a rewritten record, then with the real one. */
          async function cancelTwice(service) {
            const options = restrictedOptions(service);

            service.script(readCall("a.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            const rewritten = workCalls(sessionRecordOptions(service, field, added), session);

            const earlier = service.requests().length;

            const refused = await database().runPromise(ending(rewritten.cancel));

            const sent = requestsSince(service, earlier);

            expectNoChange(refused, sent);

            expectValue(opensProject(sent), false);

            const { cancel } = workCalls(options, session);

            expectValue(await database().runPromise(cancel), "requested");
          },
        );
      },
      60000,
    );

    test(
      "answer the next read after a failed one",
      /** E-13:AC-06: a call without an effect does not stop the stage. */
      async function continueAfterFailedCall() {
        await scenario(
          /** Let the model call `read` without a path, then with one. */
          async function failThenRead(service) {
            const options = restrictedOptions(service);

            service.script(toolCall("read", {}), readCall("c.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 2, 1);

            const { observe } = workCalls(options, session);

            expectValue(await database().runPromise(stateName(settled(observe))), "completed");

            expectValue(permissionReplies(service).length, 1);
          },
          {
            prepare: writeProtectedFiles,
          },
        );
      },
      60000,
    );

    test(
      "change nothing for a target of another session",
      /** E-13:AC-08: stopping needs no proof of the settings, but it needs the own session. */
      async function cancelOnlyOwnSession() {
        await scenario(
          /** Cancel with each foreign part, then with the own ones. */
          async function cancelStrangers(service) {
            const options = restrictedOptions(service);

            service.script(readCall("a.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            const otherCalls = adapterCalls(options, service.route, nextAttempt);

            const other = await database().runPromise(otherCalls.create);

            const elsewhere = {
              ...options,
              directory: service.second,
            };

            const relabeled = {
              ...target,
              attemptId: nextAttempt.attemptId,
            };

            const strangers = [
              workCalls(options, other),
              workCalls(elsewhere, session),
              workCalls(options, session, review, relabeled),
            ];

            for (const { cancel } of strangers) {
              const earlier = service.requests().length;

              const refused = await database().runPromise(ending(cancel));

              const sent = requestsSince(service, earlier);

              expectNoChange(refused, sent);

              expectValue(opensProject(sent), false);
            }

            const { cancel } = workCalls(options, session);

            expectValue(await database().runPromise(cancel), "requested");
          },
        );
      },
      90000,
    );

    /** Name a session that a cancel must leave alone, and reach one that it can stop. */
    type CancelTargets = {
      /** Identify the session whose cancel is refused here. */
      foreign: string;

      /** Give the own session in a state that a cancel can stop. */
      own: () => Promise<string>;
    };

    /** Submit the only prompt of the own session and wait until its read asks. */
    async function askingSession(service: RestrictedService) {
      const options = restrictedOptions(service);

      service.script(readCall("a.txt"));

      const session = await submitted(options, service.route);

      await awaitRequests(service, session, 1, 1);

      return session;
    }

    /** Give a second session the metadata of the own one. */
    async function prepareTwin(service: RestrictedService): Promise<CancelTargets> {
      const session = await askingSession(service);

      const stranger = await twinSession(service, session);

      /** Return the session of the saved operation. */
      async function own() {
        return session;
      }

      return {
        foreign: stranger,
        own,
      };
    }

    /** Create the own session and leave its prompt unsent. */
    async function prepareUnsubmitted(service: RestrictedService): Promise<CancelTargets> {
      const options = restrictedOptions(service);

      const session = await database().runPromise(adapterCalls(options, service.route).create);

      /** Send the prompt and wait until its read asks. */
      async function own() {
        service.script(readCall("a.txt"));

        await database().runPromise(workCalls(options, session).submit);

        await awaitRequests(service, session, 1, 1);

        return session;
      }

      return {
        foreign: session,
        own,
      };
    }

    /** Create a foreign session, then change the settings of the running service. */
    async function prepareUnproven(service: RestrictedService): Promise<CancelTargets> {
      const session = await askingSession(service);

      const stranger = await foreignSession(service);

      changeSettings(service, addPlugin);

      /** Return the session of the saved operation, while the settings still differ. */
      async function own() {
        return session;
      }

      return {
        foreign: stranger.id,
        own,
      };
    }

    test.each([
      {
        other: "a twin of the saved session",
        prepare: prepareTwin,
      },
      {
        other: "a session without a submission",
        prepare: prepareUnsubmitted,
      },
      {
        other: "a foreign session after a new plugin",
        prepare: prepareUnproven,
      },
    ])(
      "change nothing for $other",
      /** E-13:AC-08: the saved operation names the only session that a stop can reach. */
      async function requireSavedSession({ prepare }) {
        await scenario(
          /** Cancel the other session, then the own one. */
          async function cancelBoth(service) {
            const options = restrictedOptions(service);

            const { foreign, own } = await prepare(service);

            const earlier = service.requests().length;

            const refused = await database().runPromise(ending(workCalls(options, foreign).cancel));

            const sent = requestsSince(service, earlier);

            expectNoChange(refused, sent);

            expectValue(opensProject(sent), false);

            const { cancel } = workCalls(options, await own());

            expectValue(await database().runPromise(cancel), "requested");
          },
        );
      },
      90000,
    );

    /** Require a stage that has given its result, which a later cancel finds as a saved end. */
    function expectFinishedStage(state: string) {
      expectValue(state, "completed");
    }

    /** Require that the only request which changes state stops this session. */
    function expectOwnStopOnly(sent: readonly string[], session: string) {
      expectValue(stateChanges(sent), [`POST /api/session/${session}/interrupt`]);
    }

    test(
      "send no stop to a foreign session after the own stage completed and the settings changed",
      /** E-13:AC-08: a saved end sends its stop at once, so only the session check comes before. */
      async function protectForeignSession() {
        await scenario(
          /** Complete the own stage, let both sessions work, add a plugin and cancel each session. */
          async function cancelAfterEnd(service) {
            const options = restrictedOptions(service);

            const session = await submitted(options, service.route);

            const { observe, cancel } = workCalls(options, session);

            const result = await database().runPromise(settled(observe));

            expectFinishedStage(result.state);

            const stranger = await foreignSession(service);

            // Only a session that works gets a stop request, so each one waits for its next read.
            for (const [turn, sessionID] of [stranger.id, session].entries()) {
              service.script(readCall("a.txt"));

              await service.client.session.prompt({
                sessionID,
                text: "Foreign work",
              });

              // The completed stage made the first model call, so the calls here follow it.
              const modelCalls = turn + 2;

              await awaitRequests(service, sessionID, modelCalls, 1);
            }

            changeSettings(service, addPlugin);

            const earlier = service.requests().length;

            const refused = await database().runPromise(
              ending(workCalls(options, stranger.id).cancel),
            );

            expectNoChange(refused, requestsSince(service, earlier));

            const later = service.requests().length;

            // The stage stays completed, so the call confirms no cancellation.
            await database().runPromise(ending(cancel));

            // The own session gets its stop, so the changed settings alone hold none back.
            expectOwnStopOnly(requestsSince(service, later), session);
          },
        );
      },
      60000,
    );

    test(
      "cancel a running stage after a foreign prompt",
      /** E-13:AC-10: work from another client does not take the stop away. */
      async function stopWithForeignPrompt() {
        await scenario(
          /** Let a prompt from outside join the running work, then cancel behind a waiting read. */
          async function cancelBesideForeignPrompt(service) {
            const options = restrictedOptions(service);

            service.script(readCall("a.txt"), readCall("a.txt"));

            const session = await submitted(options, service.route);

            const { observe, cancel } = workCalls(options, session);

            await awaitRequests(service, session, 1, 1);

            await service.client.session.prompt({
              sessionID: session,
              text: "Foreign work",
            });

            // The prompt from outside enters the history only with the next call of the model.
            await database().runPromise(observe);

            await awaitRequests(service, session, 2, 1);

            // The stage still runs, but nobody can tell its work from the foreign one.
            expectUnknown(await database().runPromise(stateName(observe)));

            const earlier = service.requests().length;

            await database().runPromise(ending(cancel));

            expectValue(interrupts(requestsSince(service, earlier)), true);

            expectValue(permissionReplies(service).length, 1);
          },
        );
      },
      60000,
    );

    test(
      "cancel a stage after its nested instructions changed",
      /** E-13:AC-10: a call that is no longer permitted must not keep the stage from stopping. */
      async function stopWithChangedInstructions() {
        await scenario(
          /** Change the instructions behind an answered read, then cancel. */
          async function cancelAfterChange(service) {
            const options = restrictedOptions(service);

            const instructions = join(service.first, "sub", "AGENTS.md");

            service.script(readCall("sub/b.txt"), readCall("a.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            const { observe, cancel } = workCalls(options, session);

            await database().runPromise(observe);

            await awaitRequests(service, session, 2, 1);

            writeFileSync(instructions, "Changed nested instructions.\n");

            const unheard = withheldStopOptions(service);

            const refused = await database().runPromise(
              ending(workCalls(unheard.options, session).cancel),
            );

            expectValue(refused.reason, "UnknownOutcome");

            expectChange(unheard.withheld, []);

            writeFileSync(instructions, nestedInstructions);

            // The saved cancellation holds, so the waiting read gets no answer.
            await database().runPromise(stateName(observe));

            expectValue(permissionReplies(service).length, 1);

            expectValue(await database().runPromise(cancel), "requested");
          },
          {
            prepare: writeProtectedFiles,
            approve: approveNested,
          },
        );
      },
      60000,
    );

    test(
      "cancel a stage whose instructions changed while its read was answered",
      /** E-13:AC-10: a history that nobody approves must not keep the stage from stopping. */
      async function stopAfterChangedLoad() {
        await scenario(
          /** Change the instructions as the reply leaves, then cancel. */
          async function cancelAfterLoad(service) {
            const options = restrictedOptions(service);

            const instructions = join(service.first, "sub", "AGENTS.md");

            service.script(readCall("sub/b.txt"), readCall("a.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            /** Change the file first, so that the service loads the changed text. */
            function relay(_request: Request, send: () => Promise<Response>) {
              writeFileSync(instructions, "Changed nested instructions.\n");

              return send();
            }

            const { observe } = workCalls(replyOptions(service, relay), session);

            await database().runPromise(ending(observe));

            await awaitRequests(service, session, 2, 1);

            expectText(allInputs(service), "Changed nested instructions.", true);

            const earlier = service.requests().length;

            const { cancel } = workCalls(options, session);

            expectValue(await database().runPromise(cancel), "requested");

            expectValue(interrupts(requestsSince(service, earlier)), true);
          },
          {
            prepare: writeProtectedFiles,
            approve: approveNested,
          },
        );
      },
      60000,
    );

    /** Create the session with an adapter that is built directly. */
    function createDirectly(options: Options, route: RestrictedRoute) {
      return adapterCalls(options, route).create;
    }

    /** Create the session through the executor that a host registers. */
    function createRegistered(options: Options) {
      const { implementation } = openCodeExecutor(options);

      const place = {
        directory: options.directory,
        workspace: options.workspace,
      };

      return Sessions.use(
        /** Create the only session of the operation. */
        function createSession(sessions) {
          return sessions.create(target);
        },
      ).pipe(Effect.provide(implementation.bind(place, Effect.succeed(true))));
    }

    test.each([
      {
        gaps: "no gap",
        variation: {},
        create: createDirectly,
        expected: [],
      },
      {
        gaps: "an excused rule",
        variation: {
          compile: enableWarming,
          approve: excuseStartup,
        },
        create: createDirectly,
        expected: [
          expect.objectContaining({
            control: "warming",
          }),
        ],
      },
      {
        gaps: "an excused rule through a registered executor",
        variation: {
          compile: enableWarming,
          approve: excuseStartup,
        },
        create: createRegistered,
        expected: [
          expect.objectContaining({
            control: "warming",
          }),
        ],
      },
    ])(
      "receive the passed gate of a creation with $gaps",
      /** E-13:AC-07: the caller learns what a passed gate did not prove, also when that is nothing. */
      async function discloseCreation({ variation, create, expected }) {
        await scenario(
          /** Create with a receiver. */
          async function createWithReceiver(service) {
            const { disclose, received } = gapReceiver();

            const options: Options = {
              ...restrictedOptions(service),
              disclose,
            };

            await database().runPromise(create(options, service.route));

            // Asking again which process answers is no gate of its own.
            expectValue(received, [["activation", expected]]);
          },
          variation,
        );
      },
      60000,
    );

    test(
      "receive the gates of a submission in their order",
      /** E-13:AC-07: both looks before the prompt report their gaps. */
      async function discloseSubmission() {
        await scenario(
          /** Submit with a receiver. */
          async function submitWithReceiver(service) {
            const { disclose, received } = gapReceiver();

            const session = await database().runPromise(
              adapterCalls(restrictedOptions(service), service.route).create,
            );

            const options: Options = {
              ...restrictedOptions(service),
              disclose,
            };

            await database().runPromise(workCalls(options, session).submit);

            expectValue(received, [
              ["activation", []],
              ["submission", []],
              ["activation", []],
              ["submission", []],
            ]);
          },
        );
      },
      60000,
    );

    test(
      "end a creation with an excused gap and no receiver as unknown",
      /** E-13:AC-07: without a receiver nobody would learn of the gap. */
      async function requireReceiverForGaps() {
        await scenario(
          /** Create without a receiver, then with one. */
          async function refuseThenCreate(service) {
            const silent = adapterCalls(restrictedOptions(service), service.route);

            expectValue(
              (await database().runPromise(ending(silent.create))).reason,
              "UnknownOutcome",
            );

            const options: Options = {
              ...restrictedOptions(service),
              disclose: silentReceiver,
            };

            await database().runPromise(adapterCalls(options, service.route).create);
          },
          {
            compile: enableWarming,
            approve: excuseStartup,
          },
        );
      },
      60000,
    );

    test.each([
      {
        receiver: "throws",
        disclose: failingReceiver,
        reason: "UnknownOutcome",
      },
      {
        receiver: "returns",
        disclose: silentReceiver,
        reason: "Released",
      },
    ])(
      "end a creation as $reason when the gap receiver $receiver",
      /** E-13:AC-07: a gap that nobody has taken must not be lost in silence. */
      async function judgeReceiver({ disclose, reason }) {
        await scenario(
          /** Create with the receiver of the row. */
          async function createWithReceiver(service) {
            const options: Options = {
              ...restrictedOptions(service),
              disclose,
            };

            const { create } = adapterCalls(options, service.route);

            expectValue((await database().runPromise(ending(create))).reason, reason);
          },
        );
      },
      60000,
    );

    test(
      "create the session with the approved variant",
      /** E-13:AC-07: the service runs the variant that the route approves. */
      async function createWithVariant() {
        await scenario(
          /** Read the created session directly. */
          async function readVariant(service) {
            const { create } = adapterCalls(restrictedOptions(service), service.route);

            const sessionID = await database().runPromise(create);

            const native = await service.client.session.get({
              sessionID,
            });

            expectValue(native.model?.variant, "high");
          },
          {
            approve: approveHighVariant,
          },
        );
      },
      60000,
    );

    /** Require a refusal because the session runs another variant of the model. */
    function expectOtherVariant(observed: Ending) {
      expectBlocked(observed, {
        control: "model",
        source: "session",
        rule: "Differs",
      });
    }

    test.each([
      {
        outcome: "send no prompt",
        answered: "high",
        approval: "no variant",
        approve: keepRoute,
        expectEnd: expectOtherVariant,
        prompts: 0,
      },
      {
        outcome: "send the prompt",
        answered: "default",
        approval: "no variant",
        approve: keepRoute,
        expectEnd: expectReleased,
        prompts: 1,
      },
      {
        outcome: "send no prompt",
        answered: "low",
        approval: "variant high",
        approve: approveHighVariant,
        expectEnd: expectOtherVariant,
        prompts: 0,
      },
      {
        outcome: "send the prompt",
        answered: "high",
        approval: "variant high",
        approve: approveHighVariant,
        expectEnd: expectReleased,
        prompts: 1,
      },
    ])(
      "$outcome to variant $answered under $approval",
      /** E-13:AC-07: a session with another variant is not the approved one. */
      async function judgeVariant({ answered, approve, expectEnd, prompts }) {
        await scenario(
          /** Submit while each read of the session names the variant. */
          async function submitToVariant(service) {
            const session = await database().runPromise(
              adapterCalls(restrictedOptions(service), service.route).create,
            );

            const options = variantOptions(service, service.route, answered);

            expectEnd(await database().runPromise(ending(workCalls(options, session).submit)));

            expectValue(promptRequests(service).length, prompts);
          },
          {
            approve,
          },
        );
      },
      60000,
    );

    /** Build the adapter of these options and contact no service. */
    function buildAdapter(options: Options) {
      return database().runPromise(Effect.void.pipe(Effect.provide(openCode(options))));
    }

    test.each(proxySettings)(
      "$outcome a restricted adapter with $setting",
      /** E-13:AC-05: a proxy would receive the password of the service. */
      async function judgeProxy({ variables, judge }) {
        const restricted = approving({});

        const options = offlineOptions(fetch);

        stubProxies(variables);

        try {
          await judge(
            buildAdapter({
              ...options,
              restricted,
            }),
          );

          // Without a route there is no restricted password to protect.
          await expectBuilt(buildAdapter(options));
        } finally {
          vi.unstubAllEnvs();
        }
      },
      60000,
    );

    /** Create a session, then submit its prompt through the judged options. */
    async function submitAcross(service: RestrictedService, judged: Options): Promise<AcrossLooks> {
      const session = await database().runPromise(
        adapterCalls(unhostedOptions(service), service.route).create,
      );

      const observed = await database().runPromise(ending(workCalls(judged, session).submit));

      return {
        observed,
        sent: promptRequests(service).length,
      };
    }

    /** Create a session through the judged options. */
    async function createAcross(service: RestrictedService, judged: Options): Promise<AcrossLooks> {
      const { create } = adapterCalls(judged, service.route);

      const observed = await database().runPromise(ending(create));

      return {
        observed,
        sent: creationRequests(service).length,
      };
    }

    /** Submit a prompt whose read asks, then observe once through the judged options. */
    async function observeAcross(
      service: RestrictedService,
      judged: Options,
    ): Promise<AcrossLooks> {
      service.script(readCall("a.txt"));

      const session = await submitted(unhostedOptions(service), service.route);

      await awaitRequests(service, session, 1, 1);

      const observed = await database().runPromise(ending(workCalls(judged, session).observe));

      return {
        observed,
        sent: permissionReplies(service).length,
      };
    }

    test.each([
      {
        outcome: "send no prompt",
        answering: "another process",
        act: submitAcross,
        change: nextProcess,
        judge: expectLostProcess,
      },
      {
        outcome: "send the prompt",
        answering: "the same process",
        act: submitAcross,
        change: keepInformation,
        judge: expectSentOnce,
      },
      {
        outcome: "create no session",
        answering: "another process",
        act: createAcross,
        change: nextProcess,
        judge: expectLostProcess,
      },
      {
        outcome: "create the session",
        answering: "the same process",
        act: createAcross,
        change: keepInformation,
        judge: expectSentOnce,
      },
      {
        outcome: "create no session",
        answering: "another version",
        act: createAcross,
        change: otherVersion,
        judge: expectUnsent,
      },
      {
        outcome: "send no reply",
        answering: "another process",
        act: observeAcross,
        change: nextProcess,
        judge: expectLostProcess,
      },
      {
        outcome: "send no reply",
        answering: "another version",
        act: observeAcross,
        change: otherVersion,
        judge: expectUnsent,
      },
      {
        outcome: "send the reply",
        answering: "the same process",
        act: observeAcross,
        change: keepInformation,
        judge: expectSentOnce,
      },
    ])(
      "$outcome when $answering answers the second look",
      /** E-13:AC-04: a route without a service still keeps to the process that passed. */
      async function keepPassedProcess({ act, change, judge }) {
        await scenario(
          /** Change the answer to the second look of one call. */
          async function lookTwice(service) {
            const { options, looks } = secondLookOptions(unhostedOptions(service), change);

            const across = await act(service, options);

            judge({
              ...across,
              looks: looks(),
            });
          },
        );
      },
      60000,
    );

    /** Keep the state of an observation, or the reason and the blockers of its failure. */
    function stateEnding<A extends { /** Give the state. */ readonly state: string }, R>(
      observation: Effect.Effect<A, RuntimeFailure, R>,
    ) {
      return observation.pipe(
        Effect.match({
          /** Keep the public fields of a failure. */
          onFailure: function describeFailure({ reason, blockers = [] }): Ending {
            return {
              reason,
              blockers,
            };
          },

          /** Give the state in place of the reason. */
          onSuccess: function describeState({ state }): Ending {
            return {
              reason: state,
              blockers: [],
            };
          },
        }),
      );
    }

    /** Require a denial of the process that answers at the end. */
    function expectOtherAnswering(observed: Ending) {
      expectBlocked(observed, {
        source: "service",
        rule: "Unprovable",
      });
    }

    /** Require an outcome that stays unknown at the end. */
    function expectNoResult(observed: Ending) {
      expectValue(observed.reason, "UnknownOutcome");
    }

    /** Require the result of the stage. */
    function expectCompleted(observed: Ending) {
      expectValue(observed.reason, "completed");
    }

    test.each([
      {
        outcome: "give no result",
        answering: "another process",
        change: nextProcess,
        judge: expectOtherAnswering,
      },
      {
        outcome: "give no result",
        answering: "another version",
        change: otherVersion,
        judge: expectNoResult,
      },
      {
        outcome: "give the result",
        answering: "the same process",
        change: keepInformation,
        judge: expectCompleted,
      },
    ])(
      "$outcome when $answering answers the second look of a finished stage",
      /** E-13:AC-04: the process is asked again after a finished stage has been judged. */
      async function judgeProcessAtEnd({ change, judge }) {
        await scenario(
          /** Finish a stage without a read, then observe through the changed answer. */
          async function observeFinished(service) {
            const options = unhostedOptions(service);

            const session = await submitted(options, service.route);

            await service.client.experimental.session.wait({
              sessionID: session,
            });

            const changed = secondLookOptions(options, change);

            const { observe } = workCalls(changed.options, session);

            judge(await database().runPromise(stateEnding(observe)));

            // Without a second look no changed answer would reach the adapter.
            expectSecondLook(changed.looks());
          },
        );
      },
      60000,
    );

    /** Tell whether the operation has its saved row, which its reservation writes. */
    async function isReserved() {
      const rows = await database().runPromise(savedOperations);

      return rows.length > 0;
    }

    /** Change the service information of the first look after the operation is reserved. */
    function reservedLookOptions(options: Options, change: InformationChange) {
      let changed = 0;

      /** Accept only the first look that finds the reservation, and count it. */
      async function isFirstReservedLook() {
        const isDue = changed === 0 && (await isReserved());

        if (isDue) {
          changed++;
        }

        return isDue;
      }

      return {
        options: informationOptions(options, isFirstReservedLook, change),

        /** Count the looks that were changed. */
        changed: () => changed,
      };
    }

    test.each([
      {
        outcome: "create no session",
        answering: "another process",
        change: nextProcess,
        judge: expectLostProcess,
      },
      {
        outcome: "create the session",
        answering: "the same process",
        change: keepInformation,
        judge: expectSentOnce,
      },
    ])(
      "$outcome when $answering answers the look after the reservation",
      /** E-13:AC-04: the reservation can wait so long that another service takes the address. */
      async function keepProcessAfterReservation({ change, judge }) {
        await scenario(
          /** Create while the first look behind the saved row changes. */
          async function lookAfterReservation(service) {
            const reserved = reservedLookOptions(unhostedOptions(service), change);

            const across = await createAcross(service, reserved.options);

            judge(across);

            // Without this look no changed answer would reach the adapter.
            expectValue(reserved.changed(), 1);
          },
        );
      },
      60000,
    );

    /** Submit one prompt and wait until the model holds its reply. */
    async function runningStage(service: RestrictedService, options: Options) {
      service.hold();

      const session = await submitted(options, service.route);

      /** The model has received the prompt. */
      async function isHeld() {
        return service.modelInputs().length === 1;
      }

      await waitUntil(isHeld);

      return session;
    }

    test.each([
      {
        outcome: "send one interrupt",
        answering: "the same process",
        change: keepInformation,
        judge: expectOneStop,
      },
      {
        outcome: "change nothing",
        answering: "another process",
        change: nextProcess,
        judge: expectNoChange,
      },
    ])(
      "$outcome when $answering answers the second look of a cancel",
      /** E-13:AC-10: a route without a service can still stop its own session. */
      async function cancelUnhosted({ change, judge }) {
        await scenario(
          /** Cancel the running stage through the changed answer. */
          async function cancelAcross(service) {
            const options = unhostedOptions(service);

            const session = await runningStage(service, options);

            const changed = secondLookOptions(options, change);

            const earlier = service.requests().length;

            const { cancel } = workCalls(changed.options, session);

            const observed = await database().runPromise(ending(cancel));

            judge(observed, requestsSince(service, earlier));

            // Without a second look no changed answer would reach the adapter.
            expectSecondLook(changed.looks());
          },
        );
      },
      60000,
    );

    /** Count the anonymous requests that the adapter sends through these options. */
    function countingAnonymous(options: Options) {
      let asked = 0;

      /** Count a request without credentials and send every request on. */
      async function countRequest(request: Request, send: () => Promise<Response>) {
        if (isAnonymous(request)) {
          asked++;
        }

        return send();
      }

      return {
        options: interceptedOptions(options, countRequest),

        /** Count the anonymous requests so far. */
        asked: () => asked,
      };
    }

    /** Give a cancel a receiver that has shown to get the gaps of this stage. */
    async function provenReceiver(service: RestrictedService, session: string) {
      const { disclose, received } = gapReceiver();

      const options: Options = {
        ...unhostedOptions(service),
        disclose,
      };

      await database().runPromise(workCalls(options, session).observe);

      expectValue(received.length > 0, true);

      // Only what the cancel discloses counts from here on.
      received.length = 0;

      return {
        options,
        received,
      };
    }

    /** Give a cancel the same route and no receiver at all. */
    async function absentReceiver(service: RestrictedService) {
      const received: [string, readonly unknown[]][] = [];

      return {
        options: restrictedOptions(service, unhostedRoute(service.route)),
        received,
      };
    }

    test.each([
      {
        outcome: "tell the receiver nothing",
        receiver: "a receiver",
        listen: provenReceiver,
      },
      {
        outcome: "send one interrupt",
        receiver: "no receiver",
        listen: absentReceiver,
      },
    ])(
      "$outcome when a cancel without a service has $receiver",
      /** E-13:AC-10: a stop judges no control, so it has no gap to disclose. */
      async function cancelWithoutDisclosure({ listen }) {
        await scenario(
          /** Submit a running stage, then stop it with the receiver of the row. */
          async function stopRunning(service) {
            const submitting = countingAnonymous(unhostedOptions(service));

            const session = await runningStage(service, submitting.options);

            const listening = await listen(service, session);

            const cancelling = countingAnonymous(listening.options);

            const earlier = service.requests().length;

            const { cancel } = workCalls(cancelling.options, session);

            const observed = await database().runPromise(ending(cancel));

            expectOneStop(observed, requestsSince(service, earlier));

            expectValue(listening.received, []);

            // The calls before the stop show that the counter sees an anonymous request.
            expectValue(submitting.asked() > 0, true);

            expectValue(cancelling.asked(), 0);
          },
        );
      },
      60000,
    );

    test(
      "send no stop request when another version answers the second look",
      /** E-13:AC-10: a stop reaches only the service that the adapter supports. */
      async function keepSupportedVersion() {
        await scenario(
          /** Cancel through the changed answer, then through the real one. */
          async function cancelTwice(service) {
            const options = restrictedOptions(service);

            const session = await runningStage(service, options);

            const changed = secondLookOptions(options, otherVersion);

            const earlier = service.requests().length;

            const refused = await database().runPromise(
              ending(workCalls(changed.options, session).cancel),
            );

            expectNoChange(refused, requestsSince(service, earlier));

            const { cancel } = workCalls(options, session);

            expectValue(await database().runPromise(cancel), "requested");
          },
        );
      },
      60000,
    );

    /** Take one lock on the saved answers and hold it until the returned function runs. */
    async function holdAnswerLock<A, E>(sql: SqlClient.SqlClient, takeLock: Effect.Effect<A, E>) {
      const releasing = Promise.withResolvers<void>();

      let locked = false;

      /** Wait until the test releases the lock. */
      function awaitRelease() {
        return releasing.promise;
      }

      const holdLock = Effect.gen(
        /** Take the lock and keep its transaction open. */
        function* lockTable() {
          yield* takeLock;

          locked = true;

          yield* Effect.promise(awaitRelease);
        },
      );

      const holding = database().runPromise(sql.withTransaction(holdLock));

      /** The lock has been taken. */
      async function isLocked() {
        return locked;
      }

      await waitUntil(isLocked);

      /** End the transaction that holds the lock. */
      return async function release() {
        releasing.resolve();

        await holding;
      };
    }

    /** Keep every write of an answer waiting until the returned function runs. */
    async function lockAnswerWrites() {
      const sql = await database().runPromise(loadSql);

      return holdAnswerLock(sql, sql`lock table tessera_opencode_answers in share mode`);
    }

    /** Keep every read and write of an answer waiting until the returned function runs. */
    async function lockAnswerReads() {
      const sql = await database().runPromise(loadSql);

      // Only `access exclusive` also holds up a read.
      return holdAnswerLock(sql, sql`lock table tessera_opencode_answers in access exclusive mode`);
    }

    /** One request on the saved answers waits for the lock. */
    async function isAnswerRequestBlocked() {
      const blocked = await database().runPromise(loadBlockedAnswerRequests);

      return blocked.length === 1;
    }

    /** Read the answers that the database holds now. */
    function readAnswers() {
      return database().runPromise(loadAnswers);
    }

    /** Require no result without access, and this state once access holds again. */
    function expectResultOnlyWithAccess(refused: Ending, restored: string, expected: string) {
      expectValue(refused.reason, "Denied");

      expectValue(restored, expected);
    }

    /** Observe, and end access while a request on the answers waits for this lock. */
    async function observeAcrossLock(
      { observe }: ReturnType<typeof workCalls>,
      { withdraw }: ReturnType<typeof withdrawableAccess>,
      takeLock: typeof lockAnswerReads,
    ) {
      const release = await takeLock();

      const observing = database().runPromise(ending(observe));

      try {
        await waitUntil(isAnswerRequestBlocked);

        withdraw();
      } finally {
        await release();
      }

      return observing;
    }

    test.each([
      {
        client: "the adapter",
        permit: observeRead,
        expected: "completed",
      },
      {
        client: "another client",
        permit: answerOnce,
        expected: "UnknownOutcome",
      },
    ])(
      "give no result when access ends while the answers are read after $client permitted a read",
      /** E-13:AC-09: a wait for the database outlasts the access that the earlier requests had. */
      async function requireAccessAfterAnswers({ permit, expected }) {
        await scenario(
          /** End access while the observation waits for the answers, then restore it. */
          async function endAccessAtAnswers(service) {
            const access = withdrawableAccess();

            const options: Options = {
              ...restrictedOptions(service),
              allow: access.allow,
            };

            service.script(readCall("a.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            await permit(service, session);

            await service.client.experimental.session.wait({
              sessionID: session,
            });

            const calls = workCalls(options, session);

            const refused = await observeAcrossLock(calls, access, lockAnswerReads);

            access.restore();

            const restored = await database().runPromise(stateName(calls.observe));

            expectResultOnlyWithAccess(refused, restored, expected);
          },
        );
      },
      60000,
    );

    test(
      "give no state of a running stage when access ends while its answer is saved",
      /** E-13:AC-09: no request to the service follows the record, so nothing else asks again. */
      async function requireAccessAfterRecord() {
        await scenario(
          /** End access while the record of the only answer waits, then restore it. */
          async function endAccessAtRecord(service) {
            const access = withdrawableAccess();

            const options: Options = {
              ...restrictedOptions(service),
              allow: access.allow,
            };

            service.script(readCall("a.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            const calls = workCalls(options, session);

            const refused = await observeAcrossLock(calls, access, lockAnswerWrites);

            access.restore();

            const restored = await database().runPromise(stateName(settled(calls.observe)));

            expectResultOnlyWithAccess(refused, restored, "completed");
          },
        );
      },
      60000,
    );

    test(
      "keep the record of a sent answer when the observation is interrupted",
      /** E-13:AC-09: the service has taken the permission, so its record must follow. */
      async function recordDespiteInterruption() {
        await scenario(
          /** Interrupt the observation while the write of its answer waits. */
          async function interruptRecording(service) {
            const options = restrictedOptions(service);

            service.script(readCall("a.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            const release = await lockAnswerWrites();

            const interruption = new AbortController();

            const observing = database().runPromise(workCalls(options, session).observe, {
              signal: interruption.signal,
            });

            const recorded = observing.then(readAnswers, readAnswers);

            try {
              await waitUntil(isAnswerRequestBlocked);

              interruption.abort();

              // An interruption that does not wait for the record ends while the lock holds.
              await Promise.race([recorded, delay(1000)]);
            } finally {
              await release();
            }

            expectValue((await recorded).length, 1);
          },
        );
      },
      60000,
    );

    test(
      "keep the record of an answer whose reply arrives after an interruption",
      /** E-13:AC-09: the service takes the permission before the adapter reads its reply. */
      async function recordBeforeInterruption() {
        await scenario(
          /** Interrupt the observation while the reply to its answer is held. */
          async function interruptReply(service) {
            const interruption = new AbortController();

            /** Send the answer, interrupt the observation and only then hand the reply on. */
            async function interruptBeforeReply(_request: Request, send: () => Promise<Response>) {
              const reply = await send();

              interruption.abort();

              // An observation that does not wait for the reply ends during this pause.
              await delay(100);

              return reply;
            }

            const options = replyOptions(service, interruptBeforeReply);

            service.script(readCall("a.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            const observing = database().runPromise(workCalls(options, session).observe, {
              signal: interruption.signal,
            });

            const recorded = await observing.then(readAnswers, readAnswers);

            expectValue(recorded.length, 1);
          },
        );
      },
      60000,
    );

    /** Hold the deadlines that the adapter asks for, so that only the test ends them. */
    function heldDeadlines() {
      const signals: AbortController[] = [];

      const limits: number[] = [];

      /** Give the adapter a deadline that only the test ends. */
      function holdDeadline(milliseconds: number) {
        const deadline = new AbortController();

        signals.push(deadline);

        limits.push(milliseconds);

        return deadline.signal;
      }

      /** End one held deadline. */
      function endDeadline(deadline: AbortController) {
        deadline.abort();
      }

      return {
        /** Replace the timeouts of the process until the returned function runs. */
        replaceTimeouts: function replaceTimeouts() {
          const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation(holdDeadline);

          return (
            /** Give the process its real timeouts back. */
            function restoreTimeouts() {
              spy.mockRestore();
            }
          );
        },

        /** End every deadline that is held so far. */
        end: function endHeldDeadlines() {
          signals.forEach(endDeadline);
        },

        /** List the limits that the adapter has asked for. */
        limits: () => new Set(limits),
      };
    }

    /** Require no record of a reply that is late, and the result once the reply is in time. */
    function expectAnswerOnlyInTime(
      late: {
        /** Give the reason of the observation. */
        readonly reason: string;

        /** List the answers that were recorded. */
        readonly recorded: readonly unknown[];

        /** List the deadlines that the adapter asked for. */
        readonly limits: ReadonlySet<number>;
      },
      state: string,
    ) {
      expectValue(late.reason, "UnknownOutcome");

      expectValue(late.recorded, []);

      expectValue(late.limits, new Set([15000]));

      expectValue(state, "completed");
    }

    test(
      "give up an answer whose reply misses its deadline",
      /** E-13:AC-09: the reply cannot be interrupted, so only its deadline can end it. */
      async function endReplyAtDeadline() {
        await scenario(
          /** Leave the first answer unsent and end its deadline, then answer in time. */
          async function missDeadline(service) {
            const deadlines = heldDeadlines();

            let holding = true;

            /** While holding, send nothing and reject as `fetch` does once its signal aborts. */
            async function withholdReply(request: Request, send: () => Promise<Response>) {
              if (!holding) {
                return send();
              }

              const abandoned = once(request.signal, "abort");

              deadlines.end();

              await abandoned;

              throw request.signal.reason;
            }

            const options = replyOptions(service, withholdReply);

            service.script(readCall("a.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            const { observe } = workCalls(options, session);

            const restoreTimeouts = deadlines.replaceTimeouts();

            const observed = await database().runPromise(ending(observe)).finally(restoreTimeouts);

            const late = {
              reason: observed.reason,
              recorded: await readAnswers(),
              limits: deadlines.limits(),
            };

            holding = false;

            await database().runPromise(observe);

            await service.client.experimental.session.wait({
              sessionID: session,
            });

            expectAnswerOnlyInTime(late, await database().runPromise(stateName(observe)));
          },
        );
      },
      60000,
    );

    test.each([
      {
        request: "names no message",
        withheld: {
          messageID: undefined,
        },
        decision: '"reject"',
        recorded: 0,
      },
      {
        request: "names no call",
        withheld: {
          id: undefined,
        },
        decision: '"reject"',
        recorded: 0,
      },
      {
        request: "is unchanged",
        withheld: {},
        decision: '"once"',
        recorded: 1,
      },
    ])(
      "answer $decision for a waiting request that $request",
      /** E-13:AC-06: without both names no record could prove the answer later. */
      async function requireNamedCall({ withheld, decision, recorded }) {
        await scenario(
          /** Rewrite the list of waiting requests, then observe. */
          async function answerRewritten(service) {
            const replies: string[] = [];

            /** Keep the body of the reply and send it on. */
            async function keepReply(request: Request, send: () => Promise<Response>) {
              replies.push(await request.clone().text());

              return send();
            }

            /** Leave the names of the row out of the source of each request. */
            function withoutNames(key: string, value: unknown) {
              const isSource = key === "source" && Predicate.isObject(value);

              return isSource
                ? {
                    ...value,
                    ...withheld,
                  }
                : value;
            }

            const options = interceptedOptions(
              replyOptions(service, keepReply),
              rewritingReplies(listsWaiting, withoutNames),
            );

            service.script(readCall("a.txt"));

            const session = await submitted(options, service.route);

            await awaitRequests(service, session, 1, 1);

            await database().runPromise(ending(workCalls(options, session).observe));

            expectValue(replies, [expect.stringContaining(decision)]);

            expectValue((await database().runPromise(loadAnswers)).length, recorded);
          },
        );
      },
      60000,
    );

    /** Require a refusal behind the claim, which also leaves a sound stage without a prompt. */
    function expectNoPromptBehindClaim(behind: {
      /** Give the reason of the submission with the failing receiver. */
      readonly failed: string;

      /** Give the reason of the sound submission that follows. */
      readonly sound: string;

      /** List the gates that the failing receiver passed. */
      readonly gates: readonly string[];

      /** List the prompts that reached the service. */
      readonly prompts: readonly unknown[];
    }) {
      expectValue(behind.failed, "UnknownOutcome");

      expectValue(behind.gates, ["activation", "submission", "activation"]);

      // The claim is spent, so a sound stage sends no prompt either.
      expectValue(behind.sound, "UnknownOutcome");

      expectValue(behind.prompts, []);
    }

    test(
      "send no prompt when the gap receiver throws behind the claim",
      /** E-13:AC-07: a gap that nobody has taken stops the prompt also after the claim. */
      async function requireReceiverBehindClaim() {
        await scenario(
          /** Submit with a receiver that fails at the first gate behind the claim. */
          async function failBehindClaim(service) {
            const { create } = adapterCalls(restrictedOptions(service), service.route);

            const session = await database().runPromise(create);

            const gates: string[] = [];

            /** Fail at the third gate of the submission, which follows the claim. */
            function disclose(gate: string) {
              gates.push(gate);

              if (gates.length === 3) {
                failingReceiver();
              }
            }

            const options: Options = {
              ...restrictedOptions(service),
              disclose,
            };

            const failing = workCalls(options, session).submit;

            const failed = await database().runPromise(ending(failing));

            const { submit } = workCalls(restrictedOptions(service), session);

            const sound = await database().runPromise(ending(submit));

            expectNoPromptBehindClaim({
              failed: failed.reason,
              sound: sound.reason,
              gates,
              prompts: promptRequests(service),
            });
          },
        );
      },
      60000,
    );

    /** Require no stop without access, and the stop once access holds again. */
    function expectStopOnlyWithAccess(
      refused: {
        /** Give the reason of the refused cancel. */
        readonly reason: string;

        /** Tell whether an interrupt reached the service. */
        readonly stopped: boolean;

        /** Tell whether the access has ended behind the read of the session. */
        readonly withdrawn: boolean;
      },
      restored: {
        /** Give the answer of the cancel with access. */
        readonly state: string;

        /** Tell whether an interrupt reached the service. */
        readonly stopped: boolean;
      },
    ) {
      expectValue(refused.reason, "Denied");

      expectValue(refused.stopped, false);

      // Without this moment the access would never have ended.
      expectValue(refused.withdrawn, true);

      expectValue(restored.state, "requested");

      expectValue(restored.stopped, true);
    }

    test(
      "send no stop request when access ends after the session was read",
      /** E-13:AC-08: the access that permitted the read of the session can end before the stop. */
      async function requireAccessBeforeStop() {
        await scenario(
          /** End access behind the read of the session, then restore it. */
          async function endAccessBeforeStop(service) {
            const access = withdrawableAccess();

            const options: Options = {
              ...restrictedOptions(service),
              allow: access.allow,
            };

            const session = await runningStage(service, options);

            let withdrawn = false;

            /** End access and note that it has happened. */
            function withdrawAccess() {
              withdrawn = true;

              access.withdraw();
            }

            const behindRead = onceBehindOptions(options, readsSession, withdrawAccess);

            const { cancel } = workCalls(behindRead, session);

            const earlier = service.requests().length;

            const observed = await database().runPromise(ending(cancel));

            const refused = {
              reason: observed.reason,
              stopped: interrupts(requestsSince(service, earlier)),
              withdrawn,
            };

            access.restore();

            const state = await database().runPromise(cancel);

            expectStopOnlyWithAccess(refused, {
              state,
              stopped: interrupts(requestsSince(service, earlier)),
            });
          },
        );
      },
      60000,
    );

    test(
      "name no missing submission when access ends while a cancel reads the saved operation",
      /** E-13:AC-08: an unknown outcome would tell what the saved operation says about the session. */
      async function withholdSavedOperation() {
        await scenario(
          /** Hold the lookup of a session without a prompt until access has ended, then restore it. */
          async function endAccessDuringLookup(service) {
            const access = withdrawableAccess();

            const options: Options = {
              ...restrictedOptions(service),
              allow: access.allow,
            };

            const session = await database().runPromise(
              adapterCalls(options, service.route).create,
            );

            const { cancel } = workCalls(options, session);

            const earlier = service.requests().length;

            const locked = Promise.withResolvers<void>();

            const holder = database().runPromise(
              changeWhileQueued(locked.resolve, Effect.sync(access.withdraw)),
            );

            await locked.promise;

            const [refused] = await Promise.all([database().runPromise(ending(cancel)), holder]);

            expectValue(refused.reason, "Denied");

            access.restore();

            // With access the same session gives the outcome that the denial has withheld.
            const answered = await database().runPromise(ending(cancel));

            expectNoChange(answered, requestsSince(service, earlier));
          },
        );
      },
      60000,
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
