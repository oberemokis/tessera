import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { OpenCode } from "@opencode/client";
import { Deferred, Effect, Fiber, Schedule, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import { migrate } from "../state/migrations.ts";
import { postgresSuite } from "../state/postgres-fixture.ts";
import { startExecution } from "../state/postgres.ts";
import { allowTestStart } from "../state/start-fixture.ts";
import {
  actAfterReply,
  type Boundary,
  controlledAccess,
  expectCrossing,
  nameOutcome,
  type Operation,
  replaceReply,
  savedOperations,
} from "./access-fixture.ts";
import type { ChildLimits } from "./child-limits.ts";
import { configureModel, type ProviderSettings, withLoopbackService } from "./loopback-fixture.ts";
import { openCode, type Options } from "./opencode.ts";
import { migrateOperations } from "./operations.ts";
import { Cancellation, Dispatch, Observation, Sessions, Target } from "./runtime.ts";
import {
  awaitingSessionOutcome,
  complete,
  type ModelCall,
  type ModelUsage,
  serviceOptions,
  stdioService,
  textReply,
  toolReply,
} from "./service-fixture.ts";
import {
  childEntry,
  childPage,
  inventedSession,
  type ListQuery,
  shownTree,
} from "./transport-fixture.ts";
import { lockAttempt } from "./work-fixture.ts";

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

// A command also ends when its workspace goes away, so a failed test leaves no process behind.
const untilReleased = "while [ -f opencode.jsonc ] && [ ! -f go ]; do sleep 0.1; done";

// This command ignores the request to end, so its process outlives an interrupt for a while.
const stubbornCommand = `trap "" TERM; echo $$ > pid; ${untilReleased}`;

// OpenCode puts this line into every model request of a child session.
const childMarker = "You are a subagent spawned by another session.";

// The adapter gives up a request of its own after this time, in milliseconds.
const requestTimeLimit = 15_000;

// Only the history of the session of another client holds this prompt.
const strayPrompt = "Run the command of the stray session.";

const Messages = S.Array(
  S.Struct({
    /** Identify the message. */
    id: S.String,

    /** Tell a rest, called idle, from other messages. */
    type: S.String,

    /** Say how the turn before a rest ended. */
    outcome: S.optional(S.String),
  }),
);

const ListAnswer = S.Union([
  S.Array(S.Unknown),
  S.Struct({
    /** The entries of a wrapped answer. */
    data: S.Array(S.Unknown),
  }),
]);

/** A model reply that stays open until the test sends it. */
type HeldReply = {
  /** Take over the open response. */
  readonly keep: (response: ServerResponse) => void;

  /** Tell whether the model request for this reply arrived. */
  readonly arrived: () => boolean;

  /** Finish the open response with text. Without a usage the reply counts no tokens. */
  readonly send: (usage?: ModelUsage) => void;

  /** Finish the open response with a tool call under an ID that no other call of the service has. */
  readonly call: (tool: ModelCall, id: string) => void;
};

/** One reply of the model to one request of a session. */
type Step =
  /** Call a tool. */
  | ModelCall
  /** Keep the request open. */
  | HeldReply;

/** The replies of the model. A session with no step left gets a text reply. */
type Script = {
  /** Replies to the prompted session, in order. */
  readonly parent: readonly Step[];

  /** Replies to the child session, in order. */
  readonly child?: readonly Step[];

  /** Replies to the session that another client created below the prompted one, in order. */
  readonly stray?: readonly Step[];

  /** Take the body of every model request. */
  readonly heard?: (body: string) => void;
};

/** The services of the adapter that the tests call. */
type Adapter =
  /** Create the session. */
  | Sessions
  /** Send the prompt. */
  | Dispatch
  /** Read the state of the work. */
  | Observation
  /** Request a stop. */
  | Cancellation;

/** What one test can use of its own service. */
type Scene = {
  /** Run one call of the adapter on the database of the test. */
  readonly run: <A, E>(effect: Effect.Effect<A, E, Adapter>) => Promise<A>;

  /** Run one call of an adapter with other options on the same database. */
  readonly runWith: <A, E>(options: Options, effect: Effect.Effect<A, E, Adapter>) => Promise<A>;

  /** Kill the service, start it again on the same data and give its new address. */
  readonly restart: () => Promise<string>;

  /** Read the requests of the adapter. */
  readonly access: ReturnType<typeof controlledAccess>;

  /** Read the service apart from the adapter. */
  readonly view: ReturnType<typeof serviceView>;

  /** Name the workspace of the commands. */
  readonly directory: string;

  /** Count the model requests. */
  readonly calls: () => number;
};

/** What one poll saw of a command that is being stopped. */
type StopRecord = {
  /** The state that the adapter reported. */
  readonly state: string;

  /** Whether the process lived right after that report. */
  readonly alive: boolean;
};

/** The replies of one observation after which access can end. */
const observationBoundaries: readonly Boundary[] = [
  {
    on: "read command",
  },
  {
    on: "list jobs",
  },
  {
    on: "list activity",
    after: "list jobs",
  },
  {
    on: "list children",
  },
];

/** The replies of one stop after which access can end. */
const stopBoundaries: readonly Boundary[] = [
  {
    on: "cancel job",
  },
  {
    on: "interrupt session",
  },
  // This reply would complete a quiet pass, so a lost grant must not end as a confirmed request.
  {
    on: "list activity",
    after: "interrupt session",
  },
];

/** A reply about a command, of which only the data is changed. */
const DataAnswer = S.Struct({
  /** Hold the fields of the command. */
  data: S.Record(S.String, S.Unknown),
});

/** Answer each read of a command with its real data, changed by the given fields. */
function changeCommand(fields: Readonly<Record<string, unknown>>) {
  /** Send every request, then change only the reply about a command. */
  const transport: typeof fetch = async (...args) => {
    const response = await fetch(...args);

    if (!new URL(response.url).pathname.startsWith("/api/shell/")) {
      return response;
    }

    const { data } = S.decodeUnknownSync(DataAnswer)(await response.json());

    return Response.json({
      data: {
        ...data,
        ...fields,
      },
    });
  };

  return transport;
}

/** Answer each job list with one image job of the listed session. */
const listImageJob: typeof fetch = async (...args) => {
  const response = await fetch(...args);

  const { pathname, searchParams } = new URL(response.url);

  if (pathname !== "/api/experimental/job") {
    return response;
  }

  return Response.json({
    data: [
      {
        id: "job-image",
        sessionID: searchParams.get("sessionID"),
        kind: "image",
        status: "running",
      },
    ],
  });
};

/** Answer each job list with its real jobs behind one entry that has no ID. */
async function listJobWithoutId(...args: Parameters<typeof fetch>) {
  const response = await fetch(...args);

  const { pathname, searchParams } = new URL(response.url);

  if (pathname !== "/api/experimental/job") {
    return response;
  }

  const unnamed = {
    sessionID: searchParams.get("sessionID"),
    shellID: "sh_other",
  };

  return Response.json({
    data: [unnamed, ...listed(await response.json())],
  });
}

/** A changed reply from which nothing about the work follows. */
type UnprovingReply = {
  /** State the behavior that the case proves. */
  readonly title: string;

  /** Name the request whose reply is changed. */
  readonly operation: Operation;

  /** Send the requests and change that reply. */
  readonly send: typeof fetch;
};

/** The replies about a command or about the jobs that prove nothing. */
const unprovingReplies: readonly UnprovingReply[] = [
  {
    title: "fail an observation when the command reply names another shell",
    operation: "read command",
    send: changeCommand({
      id: "sh_other",
      status: "exited",
      exit: 0,
    }),
  },
  {
    title: "fail an observation when the command reply has an unknown status",
    operation: "read command",
    send: changeCommand({
      status: "paused",
    }),
  },
  {
    title: "fail an observation when the command reply has no status",
    operation: "read command",
    send: changeCommand({
      status: undefined,
    }),
  },
  {
    title: "fail an observation when a listed job has no ID",
    operation: "list jobs",
    send: replaceReply(fetch, "list jobs", [
      {
        sessionID: "ses_other",
        shellID: "sh_other",
      },
    ]),
  },
  {
    title: "fail an observation when a listed job has no session",
    operation: "list jobs",
    send: replaceReply(fetch, "list jobs", [
      {
        id: "job-other",
        shellID: "sh_other",
      },
    ]),
  },
  {
    title: "fail an observation when the job list is an object",
    operation: "list jobs",
    send: replaceReply(fetch, "list jobs", {}),
  },
];

/** The query of one requested page of a list of children. */
type ChildQuery = {
  /** Identify the session whose children are listed. */
  readonly parentID: string;

  /** Hold the page size, if the request names one. */
  readonly limit: string | null;

  /** Mark the list of archived children. The other list leaves it out. */
  readonly archived: string | null;

  /** Identify a later page. The first page has none. */
  readonly cursor: string | null;
};

/** Read the query of a list of children. */
function childQuery(search: URLSearchParams): ChildQuery {
  return {
    parentID: search.get("parentID") ?? "",
    limit: search.get("limit"),
    archived: search.get("archived"),
    cursor: search.get("cursor"),
  };
}

/** Tell whether a request lists the children of a session. */
function listsChildren(method: string, pathname: string) {
  return method === "GET" && pathname === "/api/session";
}

/** Answer every list of children from the given pages and send all other requests on. */
function answerChildLists(pageOf: (query: ChildQuery) => unknown) {
  /** Keep a list of children away from the service. */
  const transport: typeof fetch = async (...args) => {
    const request = new Request(...args);

    const { pathname, searchParams } = new URL(request.url);

    if (!listsChildren(request.method, pathname)) {
      return fetch(...args);
    }

    return Response.json(pageOf(childQuery(searchParams)));
  };

  return transport;
}

/** List an entry that has no ID. */
function entryWithoutId({ parentID }: ChildQuery, directory: string) {
  return childPage([
    {
      parentID,
      location: {
        directory,
      },
    },
  ]);
}

/** List a session that names another parent than the requested one. */
function entryOfOtherParent(_query: ChildQuery, directory: string) {
  return childPage([childEntry("ses_strange", "ses_other", directory)]);
}

/** List a child that lives in another directory. */
function entryOfOtherDirectory({ parentID }: ChildQuery, directory: string) {
  return childPage([childEntry("ses_child", parentID, `${directory}-other`)]);
}

/** Continue with a number in place of a cursor. */
function numberCursor() {
  return childPage([], 7);
}

/** Give an object in place of the entries. */
function objectData() {
  return childPage({});
}

/** List one child twice on the same page. */
function repeatedEntry({ parentID }: ChildQuery, directory: string) {
  const entry = childEntry("ses_child", parentID, directory);

  return childPage([entry, entry]);
}

/** List one valid child, whichever list of its parent is requested. */
function validChild({ parentID }: ChildQuery, directory: string) {
  return childPage([childEntry("ses_child", parentID, directory)]);
}

/** List a strange entry only among the archived children. */
function strangeArchivedEntry(query: ChildQuery, directory: string) {
  return query.archived === null ? childPage([]) : entryOfOtherParent(query, directory);
}

/** List one child, then a strange entry on the second page. */
function strangeSecondPage(query: ChildQuery, directory: string) {
  if (query.cursor === "page-2") {
    return entryOfOtherParent(query, directory);
  }

  return childPage([childEntry("ses_child", query.parentID, directory)], "page-2");
}

/** List one valid child, then a strange entry below it. */
function strangeGrandchild(query: ChildQuery, directory: string) {
  if (query.parentID === "ses_child") {
    return entryOfOtherParent(query, directory);
  }

  return query.archived === null ? validChild(query, directory) : childPage([]);
}

/** Write a page of sessions that no earlier page held, with a cursor to one more page. */
function newSessionsPage(
  { parentID, cursor }: ChildQuery,
  directory: string,
  size: number,
): unknown {
  const page = Number(cursor ?? "0");

  /** Name a session after its page and its place on it. */
  function newEntry(_: unknown, place: number) {
    return childEntry(`ses_${page}_${place}`, parentID, directory);
  }

  return childPage(
    Array.from(
      {
        length: size,
      },
      newEntry,
    ),
    String(page + 1),
  );
}

/** Bring a full page of new sessions every time. */
function hundredNewSessions(query: ChildQuery, directory: string) {
  return newSessionsPage(query, directory, 100);
}

/** Bring one new session every time. */
function oneNewSession(query: ChildQuery, directory: string) {
  return newSessionsPage(query, directory, 1);
}

/** Tell whether a query asks for the first list of the prompted session from its start. */
function startsPromptedList({ parentID, archived, cursor }: ChildQuery, child: string) {
  return parentID !== child && archived === null && cursor === null;
}

/** Spread one valid child over two pages and list nothing else. */
function pagedChild(query: ChildQuery, directory: string, child: string) {
  if (!startsPromptedList(query, child)) {
    return childPage([]);
  }

  return childPage([childEntry(child, query.parentID, directory)], "page-2");
}

/** Lists of children from which nothing about the sessions below follows. */
type UnprovingChildren = {
  /** State the behavior that the case proves. */
  readonly title: string;

  /** Answer each requested page. */
  readonly page: (query: ChildQuery, directory: string) => unknown;

  /** Count the pages that are requested before the observation fails. */
  readonly requests: number;
};

/** The pages that prove nothing, each with the number of requests up to the failure. */
const unprovingChildren: readonly UnprovingChildren[] = [
  {
    title: "fail an observation when a listed child has no ID",
    page: entryWithoutId,
    requests: 1,
  },
  {
    title: "fail an observation when a listed child names another parent",
    page: entryOfOtherParent,
    requests: 1,
  },
  {
    title: "fail an observation when a listed child is in another directory",
    page: entryOfOtherDirectory,
    requests: 1,
  },
  {
    title: "fail an observation when the cursor of a child list is a number",
    page: numberCursor,
    requests: 1,
  },
  {
    title: "fail an observation when a child list is an object",
    page: objectData,
    requests: 1,
  },
  {
    title: "fail an observation when one page lists a child twice",
    page: repeatedEntry,
    requests: 1,
  },
  {
    title: "fail an observation when a child is archived and not archived",
    page: validChild,
    requests: 2,
  },
  {
    title: "fail an observation when an archived child names another parent",
    page: strangeArchivedEntry,
    requests: 2,
  },
  {
    title: "fail an observation when a child on a second page names another parent",
    page: strangeSecondPage,
    requests: 2,
  },
  {
    title: "fail an observation when a child of a child names another parent",
    page: strangeGrandchild,
    requests: 3,
  },
  {
    title: "fail an observation when more than 256 sessions are listed below the parent",
    page: hundredNewSessions,
    requests: 3,
  },
  {
    title: "fail an observation before a 65th page of one session",
    page: oneNewSession,
    requests: 64,
  },
];

/** A read that fails and leaves the rest of the work readable. */
type IncompleteRead = {
  /** State the behavior that the case proves. */
  readonly title: string;

  /** Send the requests and change the reply that fails the read. */
  readonly send: typeof fetch;

  /** Name the confirmation of the cancellation or the reason of its failure. */
  readonly answer: string;

  /** Name what cannot be read. */
  readonly unread: string;

  /** Tell whether a turn without background work makes the changed request too. */
  readonly plainTurn: boolean;
};

/** The failed reads that must not hold back a cancellation. */
const incompleteReads: readonly IncompleteRead[] = [
  {
    title: "stop the work although the status of its command cannot be read",
    send: changeCommand({
      status: "paused",
    }),
    answer: "requested",
    unread: "the status of a command",
    plainTurn: false,
  },
  // The unnamed entry can hide work, so no pass is quiet, but the named job still gets its request.
  {
    title: "cancel the command although one listed job has no ID",
    send: listJobWithoutId,
    answer: "UnknownOutcome",
    unread: "one entry of the job list",
    plainTurn: true,
  },
  // Without the sessions below no pass is quiet, so the call cannot confirm the stop.
  {
    title: "cancel the command although the lists of children cannot be read",
    send: replaceReply(fetch, "list children", {}),
    answer: "UnknownOutcome",
    unread: "the lists of children",
    plainTurn: true,
  },
];

/** Tell whether the failing read is also made for a turn without background work. */
function fitsPlainTurn({ plainTurn }: IncompleteRead) {
  return plainTurn;
}

/** Send each request for the saved origin to the address at which the service now runs. */
function forwardTo(address: string) {
  /** Keep the path, the query and the settings of the request. */
  const transport: typeof fetch = async (input, init) => {
    // The client passes a URL and its settings apart, so no setting is lost here.
    assert(!(input instanceof Request), "Expected a URL");

    const { pathname, search } = new URL(input);

    return fetch(new URL(`${pathname}${search}`, address), init);
  };

  return transport;
}

/** A service that one test can end and start again on the same data. */
type RestartableService = {
  /** Start the first process and remember how it was started. */
  readonly start: typeof stdioService.start;

  /** Kill the first process, start a second one and give its address. */
  readonly restart: () => Promise<string>;

  /** Kill the second process, if there is one, and wait until it is gone. */
  readonly end: () => Promise<void>;
};

/** Read the address that a started service announces, and keep draining its output. */
function announcedAddress({ stdout, stderr }: ChildProcessWithoutNullStreams) {
  let log = "";

  /** Keep the output, because one write can hold only a part of the address. */
  function append(chunk: Buffer) {
    log += chunk;
  }

  // The listeners stay, so that a full pipe never stops the service.
  stdout.on("data", append);

  stderr.on("data", append);

  /** Find the address, or nothing before it is announced. */
  function readAddress() {
    return log.match(/http:\/\/127\.0\.0\.1:\d+/u)?.[0] ?? "";
  }

  return eventually(readAddress, Boolean);
}

/** Kill a process and wait for the close that was watched since its start. */
async function killProcess(child: ChildProcessWithoutNullStreams, closed: Promise<unknown>) {
  child.kill("SIGKILL");

  await closed;
}

/** Own the restart of one service. The driver of the fixture still owns its first start. */
function restartableService(): RestartableService {
  let launch:
    /** The first process runs. */
    | {
        /** The first process. */
        readonly child: ChildProcessWithoutNullStreams;
        /** The directory and the environment of its start. */
        readonly settings: Parameters<typeof stdioService.start>;
      }
    /** Nothing was started yet. */
    | undefined;

  let second:
    /** The service was started again. */
    | {
        /** The second process. */
        readonly child: ChildProcessWithoutNullStreams;
        /** Settles when the process and its streams are closed. */
        readonly closed: Promise<unknown>;
      }
    /** No restart happened. */
    | undefined;

  /** Start the first process as the fixture would. */
  function start(...settings: Parameters<typeof stdioService.start>) {
    const child = stdioService.start(...settings);

    launch = {
      child,
      settings,
    };

    return child;
  }

  /** Replace the first process by a second one on the same data. */
  async function restart() {
    assert(launch, "The service was never started");

    await killProcess(launch.child, once(launch.child, "close"));

    const child = stdioService.start(...launch.settings);

    second = {
      child,
      closed: once(child, "close"),
    };

    return announcedAddress(child);
  }

  /** Leave no second process behind. */
  async function end() {
    if (second) {
      await killProcess(second.child, second.closed);
    }
  }

  return {
    start,
    restart,
    end,
  };
}

/** Create a reply that the test sends at a time of its choosing. */
function heldReply(): HeldReply {
  let held:
    /** The model request waits for its reply. */
    | ServerResponse
    /** No request arrived yet. */
    | undefined;

  /** Take over the open response. */
  function keep(response: ServerResponse) {
    held = response;
  }

  /** Tell whether the request arrived. */
  function arrived() {
    return held !== undefined;
  }

  /** Finish the open response with text. */
  function send(usage?: ModelUsage) {
    assert(held, "No model request waits for a reply");

    complete(held, textReply(), usage);
  }

  /** Finish the open response with a tool call. */
  function call(tool: ModelCall, id: string) {
    assert(held, "No model request waits for a reply");

    complete(held, toolReplyWithId(tool, id));
  }

  return {
    keep,
    arrived,
    send,
    call,
  };
}

/** Ask for a shell command that runs in the background. */
function backgroundCommand(command: string): ModelCall {
  return {
    name: "shell",
    arguments: JSON.stringify({
      command,
      background: true,
    }),
  };
}

/** Ask for a shell command for whose end the call waits. */
function foregroundCommand(command: string): ModelCall {
  return {
    name: "shell",
    arguments: JSON.stringify({
      command,
    }),
  };
}

/** Ask for a child session that runs in the background. */
function backgroundChild(): ModelCall {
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

/** Copy the tool reply of the fixture under another call ID. */
function toolReplyWithId(tool: ModelCall, id: string) {
  const reply = toolReply(tool);

  /** Replace the ID of one call. */
  function rename(call: (typeof reply.delta.tool_calls)[number]) {
    return {
      ...call,
      id,
    };
  }

  return {
    ...reply,
    delta: {
      ...reply.delta,
      tool_calls: reply.delta.tool_calls.map(rename),
    },
  };
}

/** Read the whole body of a model request. */
async function requestBody(request: IncomingMessage) {
  let body = "";

  for await (const chunk of request) {
    body += chunk;
  }

  return body;
}

/** Answer the prompted session and its child from their own lists of steps. */
function scriptedModel({ parent, child = [], stray = [], heard }: Script) {
  const parentSteps = [...parent];

  const childSteps = [...child];

  const straySteps = [...stray];

  let toolCalls = 0;

  /** Find the steps of the session that sent a request. */
  function stepsOf(body: string) {
    // The session of another client has a parent too, so its prompt decides first.
    if (body.includes(strayPrompt)) {
      return straySteps;
    }

    return body.includes(childMarker) ? childSteps : parentSteps;
  }

  /** Call a tool under an ID that is new in this service. */
  function callTool(response: ServerResponse, tool: ModelCall) {
    toolCalls += 1;

    complete(response, toolReplyWithId(tool, `call_${toolCalls}`));
  }

  /** Give the next reply to the session that sent the request. */
  return async function respond(request: IncomingMessage, response: ServerResponse) {
    const body = await requestBody(request);

    heard?.(body);

    const step = stepsOf(body).shift();

    if (!step) {
      complete(response, textReply());

      return;
    }

    if ("keep" in step) {
      step.keep(response);

      return;
    }

    callTool(response, step);
  };
}

/** Configure the fixture model and let the agent use every tool. */
function allowEveryTool(home: string, directory: string, model: ProviderSettings) {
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

/** Configure the model with a price in US dollars per million tokens. */
function allowEveryToolAtPrice(home: string, directory: string, model: ProviderSettings) {
  const { probe } = model.providers;

  const priced = {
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
  };

  return allowEveryTool(home, directory, priced);
}

/** How the scene of one case is set up. */
type SceneSettings = {
  /** Bound the children of the stage. An absent key leaves the stage without children. */
  readonly children?: ChildLimits;

  /** Configure the service and its model. An absent key leaves the model without a price. */
  readonly setup?: typeof allowEveryTool;
};

// No case comes near these limits by accident: one hour and a million tokens.
const generousLimits: ChildLimits = {
  elapsedMs: 3_600_000,
  cost: {
    unit: "tokens",
    atMost: 1_000_000,
  },
};

/** The scene of every case that does not choose its own. */
const commonScene: SceneSettings = {
  children: generousLimits,
};

/** Bound the tokens of the children and leave them enough time. */
function tokenLimit(atMost: number): ChildLimits {
  return {
    ...generousLimits,
    cost: {
      unit: "tokens",
      atMost,
    },
  };
}

/** Bound the cost of the children in dollars and leave them enough time. */
function dollarLimit(atMost: number): ChildLimits {
  return {
    ...generousLimits,
    cost: {
      unit: "usd",
      atMost,
    },
  };
}

/** Name the limits of a scene as an option of the adapter, or leave the key out. */
function childrenOption({ children }: SceneSettings): Pick<Options, "children"> {
  return children
    ? {
        children,
      }
    : {};
}

/** Read the service through a client of the test, apart from the adapter under test. */
function serviceView(baseUrl: string, headers: Record<string, string>) {
  const client = OpenCode.make({
    baseUrl,
    headers,
  });

  /** List the messages of a session, newest first. */
  async function messages(session: string) {
    const page = await client.message.list({
      sessionID: session,
      order: "desc",
    });

    return S.decodeUnknownSync(Messages)(page.data);
  }

  /** Read the IDs of all active sessions. */
  async function activeSessions() {
    return Object.keys(await client.session.active());
  }

  /** List the running jobs of a session and of the sessions below it. */
  async function runningJobs(session: string) {
    const answer: unknown = await client.experimental.job.list({
      sessionID: session,
      status: "running",
      descendants: true,
    });

    return listed(answer);
  }

  /** List what waits in the inbox of a session. */
  async function inbox(session: string) {
    const answer: unknown = await client.session.inbox.list({
      sessionID: session,
    });

    return listed(answer);
  }

  /** Tell whether a session rests now, and how often it has rested. */
  async function rest(session: string) {
    const all = await messages(session);

    const active = await activeSessions();

    const [newest] = all;

    return {
      resting: newest?.type === "idle" && !active.includes(session),
      rests: all.filter(isRest).length,
      newest,
    };
  }

  return {
    client,
    messages,
    activeSessions,
    runningJobs,
    inbox,
    rest,
  };
}

/** Take the entries of a list answer, wrapped or not. */
function listed(answer: unknown) {
  const decoded = S.decodeUnknownSync(ListAnswer)(answer);

  return "data" in decoded ? decoded.data : decoded;
}

/** Tell whether a message records a rest. */
function isRest({
  type,
}: {
  /** Name the kind of the message. */
  readonly type: string;
}) {
  return type === "idle";
}

/** Create the only session of the target. */
function creation() {
  return Sessions.use(
    /** Ask the adapter for the session. */
    function createSession(sessions) {
      return sessions.create(target);
    },
  );
}

/** Send the one prompt of the target. */
function submission(session: string) {
  return Dispatch.use(
    /** Submit the probe prompt. */
    function submitPrompt(dispatch) {
      return dispatch.submit({
        target,
        session,
        payload: "probe",
        enabled: ["loadSession"],
        hard: {},
      });
    },
  );
}

/** Read the state of the work once. */
function observation(session: string) {
  return Observation.use(
    /** Ask the adapter for the state. */
    function observeSession(observer) {
      return observer.observe({
        target,
        session,
      });
    },
  );
}

/** Request a stop of the work. */
function cancellation(session: string) {
  return Cancellation.use(
    /** Ask the adapter to stop. */
    function cancelSession(canceller) {
      return canceller.cancel({
        target,
        session,
      });
    },
  );
}

/** Create the session and submit its prompt. */
async function startWork({ run }: Scene) {
  const session = await run(creation());

  await run(submission(session));

  return session;
}

/** Read until the value passes the check. Fail with the last value after 150 reads. */
async function eventually<A>(read: () => A | Promise<A>, passes: (value: A) => boolean) {
  let value = await read();

  for (let attempt = 1; attempt < 150; attempt++) {
    if (passes(value)) {
      return value;
    }

    await delay(100);

    value = await read();
  }

  expectPassed(passes(value), value);

  return value;
}

/** Fail an exhausted wait with the last thing it saw. */
function expectPassed(passed: boolean, last: unknown) {
  expect(passed, `Last seen: ${JSON.stringify(last)}`).toBe(true);
}

/** Compare what the adapter or the service reported. */
function expectReported(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Wait until the client of the test sees the session rest for the given time. */
function rested({ view }: Scene, session: string, rests = 1) {
  /** Read the current rest of the session. */
  function readRest() {
    return view.rest(session);
  }

  /** Require a current rest that is late enough. */
  function atRest(rest: Awaited<ReturnType<typeof readRest>>) {
    return rest.resting && rest.rests >= rests;
  }

  return eventually(readRest, atRest);
}

/** Tell whether a state no longer changes. */
function isFinal(observed: {
  /** Name the reported state. */
  readonly state: string;
}) {
  return !awaitingSessionOutcome(observed);
}

/** Poll the adapter until it reports a final state. */
function finalState({ run }: Scene, session: string) {
  /** Read the state once. */
  function readState() {
    return run(observation(session));
  }

  return eventually(readState, isFinal);
}

/** Wait until the model request of a held reply arrives. */
function requested(reply: HeldReply) {
  return eventually(reply.arrived, Boolean);
}

/** Let every waiting command of the workspace end. */
function releaseCommands({ directory }: Scene) {
  writeFileSync(join(directory, "go"), "");
}

/** Read the process ID that a command wrote, or 0 before it wrote one. */
function writtenPid({ directory }: Scene) {
  const file = join(directory, "pid");

  return existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;
}

/** Tell whether a process still exists. */
function isAlive(pid: number) {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
}

/** Tell whether the last record carries a final state. */
function endsFinal(records: readonly StopRecord[]) {
  return records.slice(-1).some(isFinal);
}

/** Record the state and the process at each poll until the state is final. */
function stopRecords({ run }: Scene, session: string, pid: number) {
  const records: StopRecord[] = [];

  /** Read the state first, then whether the process still lives. */
  async function readRecords() {
    const { state } = await run(observation(session));

    records.push({
      state,
      alive: isAlive(pid),
    });

    return records;
  }

  return eventually(readRecords, endsFinal);
}

/** Lose the reply of a request that the service already accepted. */
function loseReply(): Promise<never> {
  return Promise.reject(Error("The reply was lost"));
}

/** Tell whether a request stops work. */
function isStopRequest(operation: string) {
  return operation === "cancel job" || operation === "interrupt session";
}

/** Require that a request was sent at all. */
function expectSent(count: number) {
  expect(count).toBeGreaterThanOrEqual(1);
}

/** Request a stop and give its confirmation or the reason of its failure. */
function stopAnswer(session: string) {
  return cancellation(session).pipe(
    Effect.match({
      /** Name the failure by its stable reason. */
      onFailure: ({ reason }) => reason,

      /** Keep the confirmation. */
      onSuccess: (confirmation) => confirmation,
    }),
  );
}

/** A reply that one client receives only once the test lets it through. */
type ReplyGate = {
  /** Send every request and keep back the reply to the first list of active sessions. */
  readonly send: typeof fetch;

  /** Tell whether that reply waits. */
  readonly holds: () => boolean;

  /** Let the waiting reply through. */
  readonly release: () => void;
};

/**
 * Hold the first list of active sessions. It is the last request only of an observation that cannot
 * advance.
 */
function holdActivity(): ReplyGate {
  const gate = new EventEmitter();

  const opened = once(gate, "open");

  let holding = false;

  /** Keep back one reply and pass every other one at once. */
  async function send(...args: Parameters<typeof fetch>) {
    const { pathname } = new URL(new Request(...args).url);

    const response = await fetch(...args);

    const isFirstActivity = pathname === "/api/session/active" && !holding;

    if (isFirstActivity) {
      holding = true;

      await opened;
    }

    return response;
  }

  /** Tell whether the selected reply arrived. */
  function holds() {
    return holding;
  }

  /** Open the gate. A second call changes nothing. */
  function release() {
    gate.emit("open");
  }

  return {
    send,
    holds,
    release,
  };
}

/** Let a second client make a call, and act while its first list of active sessions waits. */
async function actOnStaleRead<Answer, Failure, Seen>(
  scene: Scene,
  call: Effect.Effect<Answer, Failure, Adapter>,
  meanwhile: () => Promise<Seen>,
) {
  const gate = holdActivity();

  const second = scene.access.connect(gate.send);

  const answering = scene.runWith(second, call);

  try {
    await eventually(gate.holds, Boolean);

    const heldSince = performance.now();

    const seen = await meanwhile();

    // A request that ran out of time fails by itself, so the case would prove nothing.
    assert(performance.now() - heldSince < requestTimeLimit, "The held request ran out of time");

    gate.release();

    return {
      second,
      seen,
      answer: await answering,
    };
  } finally {
    gate.release();

    await answering;
  }
}

/** Let a second client cancel, and act while it still holds its read of unfinished work. */
function cancelWithStaleRead<A>(scene: Scene, session: string, meanwhile: () => Promise<A>) {
  return actOnStaleRead(scene, stopAnswer(session), meanwhile);
}

/** Read the state once and give its name or the reason of the failure. */
function stateAnswer(session: string) {
  return observation(session).pipe(
    Effect.match({
      /** Name the failure by its stable reason. */
      onFailure: ({ reason }) => reason,

      /** Keep the reported state. */
      onSuccess: ({ state }) => state,
    }),
  );
}

/** Wait until the command of the workspace has written its process ID. */
function startedPid(scene: Scene) {
  /** Read the process ID of the command. */
  function readPid() {
    return writtenPid(scene);
  }

  return eventually(readPid, Boolean);
}

/** Wait for the end of the work and require that it completed with the newest message. */
async function completedState(scene: Scene, session: string) {
  const final = await finalState(scene, session);

  const [newest] = await scene.view.messages(session);

  expectReported(final, {
    state: "completed",
    reference: `${session}:${newest?.id}`,
  });

  return final;
}

/** Delete all enrolled work, because an attempt of an older version has none. */
function forgottenWork() {
  return Effect.gen(
    /** Empty the work table. */
    function* deleteWorkRows() {
      const sql = yield* SqlClient.SqlClient;

      yield* sql`delete from tessera_work`;
    },
  );
}

/** Damage the record of an attempt in the same write that saves its cancellation. */
function spoiledCancellation() {
  return Effect.gen(
    /** Install a database trigger, because no read follows this write before the stop begins. */
    function* installTrigger() {
      const sql = yield* SqlClient.SqlClient;

      yield* sql`create function spoil_record() returns trigger language plpgsql as $$
        begin new.native='{"session":1}'::jsonb; return new; end $$`;

      yield* sql`create trigger spoil_record before update on tessera_work
        for each row when (new.cancelled) execute function spoil_record()`;
    },
  );
}

/** Require the turn of the session among the saved work. */
function expectSavedTurn(rows: readonly unknown[], session: string) {
  expect(rows).toContainEqual({
    key: session,
    kind: "turn",
  });
}

/** Refuse one action and answer every other one as the given options do. */
function refusingOnly(options: Options, refused: string): Options {
  /** Judge one action under this policy. */
  function allow(...[subject, action]: Parameters<Options["allow"]>) {
    return action !== refused && options.allow(subject, action);
  }

  return {
    ...options,
    allow,
  };
}

/** Answer as the given options do, but refuse to cancel once that right has ended. */
function cancellingWhile(
  options: Options,
  right: {
    /** Tell whether the caller may still cancel. */
    held: boolean;
  },
): Options {
  /** Judge one action at the time of the question. */
  function allow(...[subject, action]: Parameters<Options["allow"]>) {
    const isWithdrawn = action === "requestCancellation" && !right.held;

    return !isWithdrawn && options.allow(subject, action);
  }

  return {
    ...options,
    allow,
  };
}

/** The writes of this database that wait for a lock of an attempt. */
type LockQueue = {
  /** Count them. */
  readonly waiting: number;
};

/** Wait until exactly this many writes queue for the lock of an attempt. */
function queuedWriters(writers: number) {
  return Effect.gen(
    /** Poll the locks of this database for a bounded time. */
    function* pollQueue() {
      const sql = yield* SqlClient.SqlClient;

      /** Tell whether the queue has not reached its length yet. */
      function isShort([queue]: readonly LockQueue[]) {
        return queue?.waiting !== writers;
      }

      const [queue] = yield* sql<LockQueue>`select count(*)::int as waiting from pg_locks
        where locktype='advisory' and not granted
        and database=(select oid from pg_database where datname=current_database())`.pipe(
        Effect.repeat({
          while: isShort,
          schedule: Schedule.spaced(50),
          times: 200,
        }),
      );

      expectReported(queue?.waiting, writers);
    },
  );
}

/**
 * Start a call that writes twice to the attempt, and act while its second write waits. A second
 * holder queues behind the first write, so it has the lock again before the second one.
 */
function actBeforeSecondWrite<Answer>(call: () => Promise<Answer>, act: () => void) {
  return Effect.gen(
    /** Hold the lock twice, with the first write of the call in between. */
    function* stepThroughWrites() {
      const sql = yield* SqlClient.SqlClient;

      const queueAgain = yield* Deferred.make<void>();

      const holdingAgain = Effect.gen(
        /** Act once the second write of the call waits. */
        function* holdSecondWrite() {
          yield* lockAttempt(sql, target);

          yield* queuedWriters(1);

          act();
        },
      );

      const secondHolder = yield* Deferred.await(queueAgain).pipe(
        Effect.andThen(sql.withTransaction(holdingAgain)),
        Effect.forkChild,
      );

      const holding = Effect.gen(
        /** Start the call, and queue the second holder behind its first write. */
        function* holdFirstWrite() {
          yield* lockAttempt(sql, target);

          const answering = call();

          // The first write queues before the second holder, which would otherwise get the lock
          // ahead of it.
          yield* queuedWriters(1);

          yield* Deferred.succeed(queueAgain, undefined);

          yield* queuedWriters(2);

          return {
            answering,
          };
        },
      );

      const { answering } = yield* sql.withTransaction(holding);

      yield* Fiber.join(secondHolder);

      /** Receive the answer of the call. */
      function receive() {
        return answering;
      }

      return yield* Effect.promise(receive);
    },
  );
}

/** Let another client create a session without a prompt, below another one if it names one. */
async function createStray(
  { access, directory, view }: Scene,
  placement: {
    /** Identify the session directly above the new one. */
    readonly parentID?: string;
  },
) {
  const { id } = await view.client.session.create({
    ...placement,
    title: "Stray",
    model: access.options.model,
    location: {
      directory,
    },
  });

  return id;
}

/** Prompt a session as another client can. */
async function promptAsStranger({ view }: Scene, session: string) {
  await view.client.session.prompt({
    sessionID: session,
    text: strayPrompt,
  });
}

/** Tell whether any session works. */
function isAtWork(sessions: readonly string[]) {
  return sessions.length > 0;
}

/** Prompt a resting session as another client can and wait until it works. */
async function workAsStranger(scene: Scene, session: string) {
  await promptAsStranger(scene, session);

  await eventually(scene.view.activeSessions, isAtWork);
}

/** The stop was requested, and the work ended as cancelled. */
function expectConfirmedCancellation(answer: unknown, final: unknown) {
  expectReported(answer, "requested");

  expectReported(final, {
    state: "cancelled",
  });
}

/** Cancel the work and wait until every end is saved. */
async function saveCancelledEnd(scene: Scene, session: string) {
  const answer = await scene.run(cancellation(session));

  const final = await finalState(scene, session);

  expectConfirmedCancellation(answer, final);
}

/** Let another client create a session below the attempt and prompt it once. */
async function startStray(scene: Scene, parentID: string) {
  const id = await createStray(scene, {
    parentID,
  });

  await promptAsStranger(scene, id);

  return id;
}

/** The running jobs, of which only the own identity is read. */
const ListedJobs = S.Array(
  S.Struct({
    /** Identify the job. */
    id: S.String,
  }),
);

/** Cancel the only running job below a session, as another client can. */
async function cancelOnlyJob({ view }: Scene, session: string) {
  const jobs = S.decodeUnknownSync(ListedJobs)(await view.runningJobs(session));

  const [job] = jobs;

  assert(job, "No job runs");

  expectReported(jobs.length, 1);

  await view.client.experimental.job.cancel({
    id: job.id,
  });
}

/** Read the saved reports about the commands. */
function savedCommandReports() {
  return Effect.gen(
    /** Query the work table for commands alone. */
    function* readReportRows() {
      const sql = yield* SqlClient.SqlClient;

      return yield* sql`select report->>'outcome' as outcome,report->>'process' as process
        from tessera_work where kind='command'`;
    },
  );
}

/** Read the keys of all units that carry the mark of a cancellation. */
function markedUnits() {
  return Effect.gen(
    /** Query the work table for marked rows. */
    function* readMarkedRows() {
      const sql = yield* SqlClient.SqlClient;

      return yield* sql`select key from tessera_work where cancelled order by key`;
    },
  );
}

/** Let another client start a session with a command, and wait for the process of the command. */
async function startStrayCommand(scene: Scene, session: string, reply: HeldReply) {
  await startStray(scene, session);

  // The session stays at this request, so its parent gets no result that no call explains.
  await requested(reply);

  return startedPid(scene);
}

/** Let the child and then the parent end their work, and save every end with one observation. */
async function completeWorkWithChild(scene: Scene, childReply: HeldReply) {
  const session = await startWork(scene);

  await requested(childReply);

  await rested(scene, session);

  childReply.send(childUsage);

  await rested(scene, session, 2);

  await completedState(scene, session);

  return session;
}

/** Require the result of the attempt, no mark and one cancelled job after the process ended. */
function expectKeptResult(observed: unknown) {
  expectReported(observed, {
    state: "completed",
    alive: false,
    marked: [],
    cancelledJobs: 1,
  });
}

/** Take no further step: the sessions stay as they are, whatever they are doing. */
function leaveAsIs() {
  return Promise.resolve();
}

/** An attempt at rest which another client prompts again before somebody cancels it. */
type LaterWork = {
  /** State the behavior that the case proves. */
  readonly title: string;

  /** Let the prompted session work before it rests. */
  readonly parent: Script["parent"];

  /** Bring the saved record into the state that the cancellation finds. */
  readonly settle: (scene: Scene, session: string) => Promise<unknown>;

  /** Name what the cancellation answers. */
  readonly answer: string;
};

/** The saved records that a cancellation can find when nobody can read the history. */
const laterWork: readonly LaterWork[] = [
  {
    title: "confirm no cancellation of a completed turn although later work was stopped",
    parent: [],
    settle: completedState,
    answer: "UnknownOutcome",
  },
  {
    title: "confirm no second cancellation of a cancelled turn although later work was stopped",
    parent: [backgroundCommand(`${untilReleased}; exit 0`)],
    settle: saveCancelledEnd,
    answer: "UnknownOutcome",
  },
  {
    title: "confirm a cancellation of a turn without a saved end when later work was stopped",
    parent: [],
    settle: leaveAsIs,
    answer: "requested",
  },
];

/** A session that waits for a command which an interrupt does not end at once. */
type ForegroundWait = {
  /** State the behavior that the case proves. */
  readonly title: string;

  /** Let a session call the command and wait for it. */
  readonly script: Script;

  /** Wait until the other sessions are ready for the cancellation. */
  readonly settle: (scene: Scene, session: string) => Promise<unknown>;
};

/** The sessions of one attempt that can wait for a command. */
const foregroundWaits: readonly ForegroundWait[] = [
  {
    title: "report an interrupted command of the parent as cancelled only after its process ends",
    script: {
      parent: [foregroundCommand(stubbornCommand)],
    },
    settle: leaveAsIs,
  },
  {
    title: "report an interrupted command of a child as cancelled only after its process ends",
    script: {
      parent: [backgroundChild()],
      child: [foregroundCommand(stubbornCommand)],
    },
    settle: rested,
  },
];

/** The listed sessions, of which only the identity is read. */
const ListedSessions = S.Array(
  S.Struct({
    /** Identify the session. */
    id: S.String,
  }),
);

/** List the sessions directly below a session, as another client sees them. */
async function listedChildren({ view }: Scene, parentID: string) {
  const answer: unknown = await view.client.session.list({
    parentID,
  });

  return S.decodeUnknownSync(ListedSessions)(listed(answer));
}

/** Name the only child of a session. */
async function onlyChild(scene: Scene, session: string) {
  const children = await listedChildren(scene, session);

  const [child] = children;

  assert(child, "No child session is listed");

  expectReported(children.length, 1);

  return child.id;
}

// 1500 tokens, which cost 0.006 dollars at the price of the priced model.
const childUsage: ModelUsage = {
  input: 1000,
  output: 500,
};

/** The held replies of a case whose child reports its usage while the parent still works. */
type SpendingReplies = {
  /** Answer the parent after it has started the child. */
  readonly parent: HeldReply;

  /** Answer the only turn of the child. */
  readonly child: HeldReply;
};

/** Create the held replies of one such case. */
function spendingReplies(): SpendingReplies {
  return {
    parent: heldReply(),
    child: heldReply(),
  };
}

/** Let the parent start one child and keep both sessions waiting for the model. */
function spendingScript({ parent, child }: SpendingReplies): Script {
  return {
    parent: [backgroundChild(), parent],
    child: [child],
  };
}

/** Let the child end its only turn with its usage while the parent still waits for the model. */
async function endChildWithUsage(
  scene: Scene,
  session: string,
  { parent, child }: SpendingReplies,
) {
  await requested(parent);

  await requested(child);

  const childSession = await onlyChild(scene, session);

  child.send(childUsage);

  await rested(scene, childSession);
}

/** One case about the use of a child. */
type SpendingCase = {
  /** State the behavior that the case proves. */
  readonly title: string;

  /** Bound the child and price the model. */
  readonly settings: SceneSettings;
};

/** The limits that the usage of the child reaches. */
const reachedCosts: readonly SpendingCase[] = [
  {
    title: "stop the work when the tokens of its children reach the limit",
    settings: {
      children: tokenLimit(1500),
    },
  },
  {
    title: "stop the work when the cost of its children reaches the limit in dollars",
    settings: {
      children: dollarLimit(0.005),
      setup: allowEveryToolAtPrice,
    },
  },
  {
    title: "stop the work when a model without a price leaves the cost unmeasured",
    settings: {
      children: dollarLimit(1000),
    },
  },
];

/** The closest limits that the same usage does not reach. */
const allowedCosts: readonly SpendingCase[] = [
  {
    title: "complete the work when its children stay one token below the limit",
    settings: {
      children: tokenLimit(1501),
    },
  },
  {
    title: "complete the work when its children stay below the limit in dollars",
    settings: {
      children: dollarLimit(0.007),
      setup: allowEveryToolAtPrice,
    },
  },
];

/** Lose every interrupt before it reaches the service, so that it has no effect. */
function dropInterrupts(send: typeof fetch) {
  /** Send every other request unchanged. */
  const transport: typeof fetch = async (...args) => {
    const { pathname } = new URL(new Request(...args).url);

    return pathname.endsWith("/interrupt") ? loseReply() : send(...args);
  };

  return transport;
}

/** Send every request and remember each session that is asked to be interrupted. */
function recordInterrupts(send: typeof fetch) {
  const sessions: string[] = [];

  /** Take the session from the path of an interrupt. */
  async function sendAndRecord(...args: Parameters<typeof fetch>) {
    const { pathname } = new URL(new Request(...args).url);

    const [, session] = pathname.match(/\/session\/([^/]+)\/interrupt$/u) ?? [];

    if (session !== undefined) {
      sessions.push(session);
    }

    return send(...args);
  }

  return {
    send: sendAndRecord,
    sessions,
  };
}

/** Keep every option of an adapter except the limits for children. */
function withoutChildren(options: Options): Options {
  const copy = {
    ...options,
  };

  Reflect.deleteProperty(copy, "children");

  return copy;
}

/** Read the key and the kind of all enrolled work. */
function savedWork() {
  return Effect.gen(
    /** Query the work table. */
    function* readWorkRows() {
      const sql = yield* SqlClient.SqlClient;

      return yield* sql`select key,kind from tessera_work order by key`;
    },
  );
}

/** Read the key and the kind of all enrolled work whose end is saved. */
function savedExits() {
  return Effect.gen(
    /** Query the work table for proven ends. */
    function* readExitRows() {
      const sql = yield* SqlClient.SqlClient;

      return yield* sql`select key,kind from tessera_work
        where report->>'process'='exited' order by key`;
    },
  );
}

/** Enroll the turn of this session for another stage attempt. */
function enrollmentByOtherAttempt(session: string) {
  return Effect.gen(
    /** Insert the row that a second enrollment collides with. */
    function* insertOtherAttempt() {
      const sql = yield* SqlClient.SqlClient;

      const native = JSON.stringify({
        session,
      });

      yield* sql`insert into tessera_work(
        key,project_id,run_id,execution_id,attempt_id,operation_id,kind,needs,native)
        values(${session},${target.projectId},${target.runId},${target.executionId},
        'ATTEMPT-other',${target.operationId},'turn','outcome',${native}::jsonb)`;
    },
  );
}

/** Ask for a further round of an existing child session in the background. */
function furtherRound(child: string): ModelCall {
  return {
    name: "subagent",
    arguments: JSON.stringify({
      agent: "general",
      description: "second",
      prompt: "more work",
      background: true,
      sessionID: child,
    }),
  };
}

/** The replies that a case with two rounds sends at times of its choosing. */
type RoundReplies = {
  /** Answer the parent after it has started the child and the command. */
  readonly started: HeldReply;

  /** Answer the parent after the result of the first round has woken it. */
  readonly woken: HeldReply;

  /** Answer the first round of the child. */
  readonly firstRound: HeldReply;

  /** Answer the second round of the child. */
  readonly secondRound: HeldReply;
};

/** Create the held replies of one case. */
function roundReplies(): RoundReplies {
  return {
    started: heldReply(),
    woken: heldReply(),
    firstRound: heldReply(),
    secondRound: heldReply(),
  };
}

/** The running jobs, of which only the native identities are read. */
const NativeJobs = S.Array(
  S.Struct({
    /** Identify the child session. The job of a command has none. */
    childSessionID: S.optional(S.String),

    /** Identify the shell. The job of a child has none. */
    shellID: S.optional(S.String),
  }),
);

/** Receive one checked job. */
type NativeJob = (typeof NativeJobs.Type)[number];

/** List the child session of a job, if it has one. */
function childSessionOf({ childSessionID }: NativeJob) {
  return childSessionID ?? [];
}

/** List the shell of a job, if it has one. */
function shellOf({ shellID }: NativeJob) {
  return shellID ?? [];
}

/** Read the child session and the shell behind the running jobs. */
async function runningNatives({ view }: Scene, session: string) {
  const jobs = S.decodeUnknownSync(NativeJobs)(await view.runningJobs(session));

  const [child] = jobs.flatMap(childSessionOf);

  const [shell] = jobs.flatMap(shellOf);

  assert(child, "No job of a child session runs");

  assert(shell, "No job of a command runs");

  return {
    child,
    shell,
  };
}

/** The native identities of the work that the parent started. */
type Natives = Awaited<ReturnType<typeof runningNatives>>;

/** Let the parent rest while the first round of its child and its command still run. */
async function restBesideFirstRound(
  scene: Scene,
  session: string,
  { started, firstRound }: RoundReplies,
) {
  await requested(firstRound);

  await requested(started);

  started.send();

  await rested(scene, session);

  expectReported(await scene.run(observation(session)), {
    state: "running",
  });

  return runningNatives(scene, session);
}

/** Answer the first round, let the woken parent start a second one and let it rest again. */
async function restBesideSecondRound(
  scene: Scene,
  session: string,
  { firstRound, woken, secondRound }: RoundReplies,
  { child }: Natives,
) {
  firstRound.send();

  await requested(woken);

  woken.call(furtherRound(child), "call_further_round");

  await requested(secondRound);

  await rested(scene, session, 2);

  // The idle report of the first round lies in the past while the second round goes on.
  expectReported((await scene.view.rest(child)).rests, 1);

  expectReported(await scene.run(observation(session)), {
    state: "running",
  });
}

/** Answer the second round and let the parent rest while only its command still runs. */
async function restBesideCommand(
  scene: Scene,
  session: string,
  { secondRound }: RoundReplies,
  { child }: Natives,
) {
  secondRound.send();

  await rested(scene, session, 3);

  expectReported((await scene.view.rest(child)).rests, 2);

  expectReported(await scene.run(observation(session)), {
    state: "running",
  });
}

/** End the command, follow the work to its end and wait until the parent has the result. */
async function endCommandLast(scene: Scene, session: string) {
  releaseCommands(scene);

  // Polling starts at once, so that an end reported before the last delivery shows up.
  const final = await finalState(scene, session);

  await rested(scene, session, 4);

  return final;
}

/** Require the expected end, which a further observation repeats without a model request. */
async function expectLastingEnd(scene: Scene, session: string, state: string, final: unknown) {
  const [newest] = await scene.view.messages(session);

  const expected =
    state === "completed"
      ? {
          state,
          reference: `${session}:${newest?.id}`,
        }
      : {
          state,
        };

  const calls = scene.calls();

  expectReported(final, expected);

  expectReported(await scene.run(observation(session)), expected);

  expectReported(scene.calls(), calls);
}

/** Read what each unit of work is and which attempt and operation account for it. */
function savedAssociations() {
  return Effect.gen(
    /** Query the work table in the order of enrollment. */
    function* readAssociationRows() {
      const sql = yield* SqlClient.SqlClient;

      return yield* sql`select project_id,run_id,execution_id,attempt_id,operation_id,kind,native
        from tessera_work order by position`;
    },
  );
}

/** Write the row of one unit that belongs to the attempt and the operation of the target. */
function associated(kind: string, native: Readonly<Record<string, string>>) {
  return {
    project_id: target.projectId,
    run_id: target.runId,
    execution_id: target.executionId,
    attempt_id: target.attemptId,
    operation_id: target.operationId,
    kind,
    native,
  };
}

/** Write the four units of a turn, two rounds of one child and one command. */
function roundsAndCommand(session: string, { child, shell }: Natives) {
  const round = associated("child", {
    session: child,
    parent: session,
  });

  // The command was enrolled between the rounds, because the second one started later.
  return [
    associated("turn", {
      session,
    }),
    round,
    associated("command", {
      shell,
      session,
    }),
    round,
  ];
}

// The answer names what it reports, so the error of a failed call cannot pass as an answer. The
// group keeps its name without any call in it, so the question counts the calls.
const automationQuestion =
  'return "automation:" + (Object.keys(tools.automation ?? {}).length > 0)';

/** Ask the code tool of OpenCode whether it offers automations. */
function automationCall(): ModelCall {
  return {
    name: "execute",
    arguments: JSON.stringify({
      code: automationQuestion,
    }),
  };
}

/** A model request, of which only the roles and the contents of its messages are read. */
const ModelRequest = S.Struct({
  /** Hold the history that the model is told. */
  messages: S.Array(
    S.Struct({
      /** Tell the result of a tool call, called tool, from other messages. */
      role: S.String,

      /** Hold what the message says. */
      content: S.optional(S.Unknown),
    }),
  ),
});

/** Receive one checked message of a model request. */
type ModelMessage = (typeof ModelRequest.Type)["messages"][number];

/** Find the answer about automations in one message, if it is the result of a tool call. */
function automationAnswerOf({ role, content }: ModelMessage) {
  if (role !== "tool") {
    return [];
  }

  return String(JSON.stringify(content)).match(/automation:(?:true|false)/u) ?? [];
}

/** Find the answers about automations in one model request. */
function automationAnswersIn(body: string) {
  const { messages } = S.decodeUnknownSync(ModelRequest)(JSON.parse(body));

  return messages.flatMap(automationAnswerOf);
}

/** Keep every model request of one scene. */
function requestLog() {
  const bodies: string[] = [];

  /** Add one request. */
  function hear(body: string) {
    bodies.push(body);
  }

  return {
    bodies,
    hear,
  };
}

/** Tell whether the model was told any answer. */
function holdsAnswer(answers: readonly string[]) {
  return answers.length > 0;
}

/** Wait until the model is told an answer about automations and give each different one. */
function toldAutomations(bodies: readonly string[]) {
  /** Read the answers once, because every later request repeats them. */
  function readAnswers() {
    return [...new Set(bodies.flatMap(automationAnswersIn))];
  }

  return eventually(readAnswers, holdsAnswer);
}

/** A change of a listed child that leaves its use unreadable. */
type UnreadableUse = {
  /** State the behavior that the case proves. */
  readonly title: string;

  /** Replace these fields of the complete entry. */
  readonly fields: Readonly<Record<string, unknown>>;
};

/** The entries from which the use of a child does not follow. */
const unreadableUses: readonly UnreadableUse[] = [
  {
    title: "leave the outcome unknown when a listed child has no tokens",
    fields: {
      tokens: undefined,
    },
  },
  {
    title: "leave the outcome unknown when a listed child has a negative cost",
    fields: {
      cost: -1,
    },
  },
  {
    title: "leave the outcome unknown when a listed child has no time of creation",
    fields: {
      time: {
        updated: 1,
        idle: 1,
      },
    },
  },
];

/** Connect an adapter that lists one existing session as the only child, with changed fields. */
function listingChild(
  { access, directory }: Scene,
  child: string,
  fields: UnreadableUse["fields"],
) {
  /** List the child below the prompted session and nothing anywhere else. */
  function answer(query: ChildQuery) {
    if (!startsPromptedList(query, child)) {
      return childPage([]);
    }

    return childPage([
      {
        ...childEntry(child, query.parentID, directory),
        ...fields,
      },
    ]);
  }

  return access.connect(answerChildLists(answer));
}

/** Receive the entry of one listed session. */
type ChildEntry = ReturnType<typeof childEntry>;

/** Write the given number of invented children of a session in one directory. */
function inventedChildren(count: number, parentID: string, directory: string) {
  /** Write the entry of one invented child. */
  function childAt(_: unknown, index: number) {
    return childEntry(inventedSession(index), parentID, directory);
  }

  return Array.from(
    {
      length: count,
    },
    childAt,
  );
}

/** Return the ID of a listed entry. */
function idOfEntry({ id }: ChildEntry) {
  return id;
}

/** List the IDs of listed entries. */
function idsOf(entries: readonly ChildEntry[]) {
  return entries.map(idOfEntry);
}

/** Sessions below the prompted one that only the transport of a test knows. */
type InventedTree = {
  /** Identify a resting session that exists. It answers for every invented one. */
  readonly standIn: string;

  /** Write the entries listed below the prompted session. Each works, whatever its parent. */
  readonly children: readonly ChildEntry[];

  /** Write an extra entry without an ID, which never works. It is listed first. */
  readonly unclearEntry?: unknown;
};

/** Connect an adapter that sees these entries below a session, and record every interrupt. */
function connectShownChildren(
  { access }: Scene,
  session: string,
  { standIn, children, unclearEntry }: InventedTree,
) {
  const entries = unclearEntry === undefined ? children : [unclearEntry, ...children];

  /** Answer one page of a list. Only the present list of the session has entries. */
  function answerList({ parentID, archived, cursor }: ListQuery) {
    const isOtherList = parentID !== session || archived;

    if (isOtherList) {
      return Response.json(childPage([]));
    }

    const first = Number(cursor ?? "0");

    const end = first + 100;

    const next = end < entries.length ? String(end) : null;

    return Response.json(childPage(entries.slice(first, end), next));
  }

  const plain = {
    ...access.options,
    fetch,
  };

  const shown = shownTree(plain, {
    standIn,
    answerList,
    working: idsOf(children),
  });

  return {
    // The tree sits behind the access trace, so the trace also holds the lists that it answers.
    options: access.connect(shown.options.fetch ?? fetch),
    interrupted: shown.interrupted,
  };
}

/** List the interrupted sessions apart from the prompted one, which a stop interrupts too. */
function targetsBelow(session: string, interrupted: readonly string[]) {
  /** Tell whether a target is another session than the prompted one. */
  function isBelow(target: string) {
    return target !== session;
  }

  return interrupted.filter(isBelow);
}

/** Cancel below a list that does not prove all sessions, and read what the stop did. */
async function stopBelowIncompleteList(scene: Scene, session: string, tree: InventedTree) {
  const { options, interrupted } = connectShownChildren(scene, session, tree);

  const answer = await scene.runWith(options, stopAnswer(session));

  return {
    answer,
    interrupted: targetsBelow(session, interrupted),
  };
}

/** The stop interrupted exactly these sessions below the prompted one and confirmed nothing. */
function expectIncompleteStop(
  observed: Awaited<ReturnType<typeof stopBelowIncompleteList>>,
  interrupted: readonly string[],
) {
  expectReported(observed, {
    answer: "UnknownOutcome",
    interrupted,
  });
}

/** One tree of invented children below the prompted session. */
type StoppedTree = {
  /** State the behavior that the case proves. */
  readonly title: string;

  /** Count the children of the prompted session. */
  readonly count: number;

  /**
   * Extend the project directory by this text, so that the children work elsewhere. Empty text
   * keeps them in the project's directory.
   */
  readonly suffix: string;
};

/** The trees beyond what an observation reads, each beside the closest one that it reads. */
const unreadTrees: readonly StoppedTree[] = [
  {
    title: "interrupt each of 257 children once when the work is cancelled",
    count: 257,
    suffix: "",
  },
  {
    title: "interrupt a child in another directory when the work is cancelled",
    count: 1,
    suffix: "-other",
  },
];

/** The trees that an observation reads as a whole. */
const readTrees: readonly StoppedTree[] = [
  {
    title: "interrupt each of 256 children once and then report cancelled work",
    count: 256,
    suffix: "",
  },
  {
    title: "interrupt a child in the project directory and then report cancelled work",
    count: 1,
    suffix: "",
  },
];

/** Cancel at rest while every invented child works, and observe before and after the stop. */
async function stopShownTree(scene: Scene, { count, suffix }: StoppedTree) {
  const session = await startWork(scene);

  await rested(scene, session);

  const children = inventedChildren(count, session, `${scene.directory}${suffix}`);

  const { options, interrupted } = connectShownChildren(scene, session, {
    standIn: await createStray(scene, {}),
    children,
  });

  const before = await scene.runWith(options, nameOutcome(observation(session)));

  const answer = await scene.runWith(options, stopAnswer(session));

  const targets = targetsBelow(session, interrupted).toSorted();

  const after = await scene.runWith(options, nameOutcome(observation(session)));

  return {
    session,
    children,
    options,
    stopped: {
      before,
      answer,
      interrupted: targets,
      after,
    },
  };
}

/** The stop interrupted every child once, and both observations ended as expected. */
function expectStoppedChildren(
  { children, stopped }: Awaited<ReturnType<typeof stopShownTree>>,
  expectedOutcome: string,
) {
  expectReported(stopped, {
    before: expectedOutcome,
    answer: "requested",
    interrupted: idsOf(children).toSorted(),
    after: expectedOutcome,
  });
}

/** Read through this connection until the state no longer changes. */
function finalStateThrough({ runWith }: Scene, options: Options, session: string) {
  /** Read the state once. */
  function readState() {
    return runWith(options, observation(session));
  }

  return eventually(readState, isFinal);
}

postgresSuite(
  "OpenCode background work",
  /** Every case has its own database and its own service. */
  function followBackgroundWork({ database }) {
    /** Prepare the database, then play one case against a scripted service. */
    async function withScene(
      script: Script,
      play: (scene: Scene) => Promise<void>,
      send: typeof fetch = fetch,
      settings: SceneSettings = commonScene,
    ) {
      await database().runPromise(migrate);

      await database().runPromise(
        startExecution(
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
        ),
      );

      await database().runPromise(migrateOperations);

      const service = restartableService();

      await withLoopbackService(
        {
          homePath: realpathSync,
          setup: settings.setup ?? allowEveryTool,
          respond: scriptedModel(script),
          start: service.start,
          stop: stdioService.stop,
        },
        /** Connect the adapter and the client of the test to this service. */
        async function openScene({ baseUrl, directory, headers, calls }) {
          const access = controlledAccess({
            ...serviceOptions(baseUrl, directory, headers, send),
            ...childrenOption(settings),
          });

          const layer = openCode(access.options);

          /** Run one call of the adapter on the database of the test. */
          function run<A, E>(effect: Effect.Effect<A, E, Adapter>) {
            return database().runPromise(effect.pipe(Effect.provide(layer)));
          }

          /** Run one call of an adapter with other options on that database. */
          function runWith<A, E>(options: Options, effect: Effect.Effect<A, E, Adapter>) {
            return database().runPromise(effect.pipe(Effect.provide(openCode(options))));
          }

          try {
            await play({
              run,
              runWith,
              restart: service.restart,
              access,
              view: serviceView(baseUrl, headers),
              directory,
              calls,
            });
          } finally {
            await service.end();
          }
        },
      );
    }

    for (const { title, exit, state } of [
      {
        title: "keep a resting parent running until its command succeeds",
        exit: 0,
        state: "completed",
      },
      {
        title: "keep a resting parent running until its command fails",
        exit: 4,
        state: "failed",
      },
    ]) {
      test(
        title,
        /** The exit code of the command decides the end of the work, not the first rest. */
        async function followCommand() {
          await withScene(
            {
              parent: [backgroundCommand(`${untilReleased}; exit ${exit}`)],
            },
            /** Observe at the first rest, then let the command end. */
            async function playCommand(scene) {
              const session = await startWork(scene);

              await rested(scene, session);

              expectReported(await scene.run(observation(session)), {
                state: "running",
              });

              releaseCommands(scene);

              const final = await finalState(scene, session);

              const [newest] = await scene.view.messages(session);

              const reference = `${session}:${newest?.id}`;

              expectReported(
                final,
                state === "completed"
                  ? {
                      state,
                      reference,
                    }
                  : {
                      state,
                    },
              );

              expectReported(scene.access.count("send prompt"), 1);
            },
          );
        },
        60000,
      );
    }

    test(
      "keep a resting parent running until its child session answers",
      /** A child that outlives the turn of its parent is still work of the attempt. */
      async function followChild() {
        const childReply = heldReply();

        await withScene(
          {
            parent: [backgroundChild()],
            child: [childReply],
          },
          /** Observe while the child waits for the model, then answer it. */
          async function playChild(scene) {
            const session = await startWork(scene);

            await requested(childReply);

            await rested(scene, session);

            expectReported(await scene.run(observation(session)), {
              state: "running",
            });

            childReply.send();

            const final = await finalState(scene, session);

            const [newest] = await scene.view.messages(session);

            expectReported(final, {
              state: "completed",
              reference: `${session}:${newest?.id}`,
            });
          },
        );
      },
      60000,
    );

    for (const { title, exit, state } of [
      {
        title: "follow a child through two rounds and a command that fails last",
        exit: 4,
        state: "failed",
      },
      {
        title: "follow a child through two rounds and a command that succeeds last",
        exit: 0,
        state: "completed",
      },
    ]) {
      test(
        title,
        /** Neither an idle report nor a reply of the parent ends the attempt early. */
        async function followTwoRounds() {
          const replies = roundReplies();

          await withScene(
            {
              parent: [
                backgroundChild(),
                backgroundCommand(`${untilReleased}; exit ${exit}`),
                replies.started,
                replies.woken,
              ],
              child: [replies.firstRound, replies.secondRound],
            },
            /** Observe at each rest of the parent, then end the command. */
            async function playTwoRounds(scene) {
              const session = await startWork(scene);

              const natives = await restBesideFirstRound(scene, session, replies);

              await restBesideSecondRound(scene, session, replies, natives);

              await restBesideCommand(scene, session, replies, natives);

              const final = await endCommandLast(scene, session);

              await expectLastingEnd(scene, session, state, final);

              expectReported(scene.access.count("send prompt"), 1);

              expectReported(
                await database().runPromise(savedAssociations()),
                roundsAndCommand(session, natives),
              );
            },
          );
        },
        60000,
      );
    }

    test(
      "report a cancelled command as cancelled only after its process ends",
      /** An accepted job cancellation does not prove the end of a process that ignores it. */
      async function stopStubbornCommand() {
        await withScene(
          {
            parent: [backgroundCommand(stubbornCommand)],
          },
          /** Cancel at rest and watch the state together with the process. */
          async function playStubbornCommand(scene) {
            const session = await startWork(scene);

            await rested(scene, session);

            const pid = await startedPid(scene);

            expectReported(await scene.run(cancellation(session)), "requested");

            const records = await stopRecords(scene, session, pid);

            // Only the last record may be final, and by then the process is gone.
            expectReported(records.filter(isFinal), [
              {
                state: "cancelled",
                alive: false,
              },
            ]);
          },
        );
      },
      60000,
    );

    test(
      "stop the command, the child and the parent when the work is cancelled",
      /** Jobs are cancelled before any session is interrupted. */
      async function stopAllWork() {
        const parentReply = heldReply();

        const childReply = heldReply();

        await withScene(
          {
            parent: [backgroundCommand(`${untilReleased}; exit 0`), backgroundChild(), parentReply],
            child: [childReply],
          },
          /** Cancel while both sessions wait for the model and the command runs. */
          async function playAllWork(scene) {
            const session = await startWork(scene);

            await requested(parentReply);

            await requested(childReply);

            expectReported((await scene.view.activeSessions()).length, 2);

            expectReported((await scene.view.runningJobs(session)).length, 2);

            expectReported(await scene.run(cancellation(session)), "requested");

            expectReported(await finalState(scene, session), {
              state: "cancelled",
            });

            expectReported(await scene.view.activeSessions(), []);

            expectReported(await scene.view.runningJobs(session), []);

            const trace = scene.access.trace();

            expectReported(trace.find(isStopRequest), "cancel job");

            expectReported(trace.includes("interrupt session"), true);
          },
        );
      },
      60000,
    );

    test(
      "leave a waiting result undelivered when the work is cancelled",
      /** A result in the inbox must not start a further turn after the cancellation. */
      async function stopBeforeDelivery() {
        const parentReply = heldReply();

        await withScene(
          {
            parent: [backgroundCommand(`${untilReleased}; exit 0`), parentReply],
          },
          /** End the command while the parent waits for the model, then cancel. */
          async function playWaitingResult(scene) {
            const session = await startWork(scene);

            await requested(parentReply);

            releaseCommands(scene);

            /** Read the inbox of the parent. */
            function readInbox() {
              return scene.view.inbox(session);
            }

            /** Require the result of the command. */
            function holdsResult(entries: readonly unknown[]) {
              return entries.length === 1;
            }

            await eventually(readInbox, holdsResult);

            expectReported(await scene.run(cancellation(session)), "requested");

            expectReported(await finalState(scene, session), {
              state: "cancelled",
            });

            // A late continuation would ask the model within this time.
            await delay(2000);

            expectReported(scene.calls(), 2);
          },
        );
      },
      60000,
    );

    test(
      "stop the woken parent although the reply to the job cancellation is lost",
      /** A lost answer does not hold back the other stop requests. */
      async function loseJobCancellation() {
        const restingReply = heldReply();

        const wokenReply = heldReply();

        /** Lose the reply only after the result of the command has woken the parent. */
        async function loseReplyAfterWaking() {
          await requested(wokenReply);

          return loseReply();
        }

        await withScene(
          {
            parent: [backgroundCommand(`${untilReleased}; exit 0`), restingReply, wokenReply],
          },
          /** Bring the parent to rest, then cancel. */
          async function playLostReply(scene) {
            const session = await startWork(scene);

            await requested(restingReply);

            restingReply.send();

            await rested(scene, session);

            expectReported(await scene.run(cancellation(session)), "requested");

            expectReported(scene.access.count("cancel job"), 1);

            expectSent(scene.access.count("interrupt session"));

            expectReported(await finalState(scene, session), {
              state: "cancelled",
            });
          },
          actAfterReply(fetch, "cancel job", loseReplyAfterWaking),
        );
      },
      60000,
    );

    test(
      "report cancelled work after every stop request has lost its reply",
      /** The cancellation is saved first, so it holds although nothing confirms the stop. */
      async function loseEveryStopReply() {
        await withScene(
          {
            parent: [backgroundCommand(`${untilReleased}; exit 0`)],
          },
          /** Cancel at rest, while OpenCode carries out each request. */
          async function playLostReplies(scene) {
            const session = await startWork(scene);

            await rested(scene, session);

            expectReported(await scene.run(nameOutcome(cancellation(session))), "UnknownOutcome");

            expectReported(scene.access.count("cancel job"), 1);

            expectSent(scene.access.count("interrupt session"));

            expectReported(await finalState(scene, session), {
              state: "cancelled",
            });
          },
          actAfterReply(
            actAfterReply(fetch, "cancel job", loseReply),
            "interrupt session",
            loseReply,
          ),
        );
      },
      60000,
    );

    for (const { title, send, answer } of incompleteReads) {
      test(
        title,
        /** A cancellation does not depend on a complete read of the work. */
        async function cancelDespiteIncompleteRead() {
          await withScene(
            {
              parent: [backgroundCommand(`${untilReleased}; exit 0`)],
            },
            /** Cancel through the failing read, then follow the work without it. */
            async function playIncompleteRead(scene) {
              const session = await startWork(scene);

              await rested(scene, session);

              const failing = scene.access.connect(send);

              expectReported(
                await scene.runWith(failing, nameOutcome(observation(session))),
                "UnknownOutcome",
              );

              expectReported(await scene.runWith(failing, stopAnswer(session)), answer);

              expectReported(scene.access.count("cancel job"), 1);

              expectReported(await finalState(scene, session), {
                state: "cancelled",
              });
            },
          );
        },
        60000,
      );
    }

    for (const { unread, send } of incompleteReads.filter(fitsPlainTurn)) {
      test(
        `keep a completed turn although a cancellation cannot read ${unread}`,
        /**
         * A proven end outlives a lost read. The control is the case of the same read with a
         * running command, which saves the cancellation.
         */
        async function keepProvenEnd() {
          await withScene(
            {
              parent: [],
            },
            /** Complete a plain turn, cancel through the failing read and observe again. */
            async function playProvenEnd(scene) {
              const session = await startWork(scene);

              const final = await completedState(scene, session);

              const failing = scene.access.connect(send);

              expectReported(await scene.runWith(failing, stopAnswer(session)), "UnknownOutcome");

              expectSent(scene.access.count("interrupt session"));

              expectReported(await scene.run(observation(session)), final);
            },
          );
        },
        60000,
      );
    }

    for (const { title, parent, settle, answer } of laterWork) {
      test(
        title,
        /** Nothing is cancelled for an ended attempt, so an accepted request confirms nothing. */
        async function stopLaterWork() {
          await withScene(
            {
              parent,
              stray: [foregroundCommand(untilReleased)],
            },
            /** Let another client prompt the resting session, then cancel without its history. */
            async function playLaterWork(scene) {
              const session = await startWork(scene);

              await rested(scene, session);

              await settle(scene, session);

              await workAsStranger(scene, session);

              const interruptsBefore = scene.access.count("interrupt session");

              const failing = scene.access.connect(replaceReply(fetch, "read history", {}));

              expectReported(await scene.runWith(failing, stopAnswer(session)), answer);

              expectSent(scene.access.count("interrupt session") - interruptsBefore);
            },
          );
        },
        60000,
      );
    }

    test(
      "save no cancellation when it stops a turn of a child that began after the end",
      /** No call explains the later turn, so the attempt no longer counts as completed either. */
      async function stopPlainLaterTurn() {
        const childReply = heldReply();

        const laterReply = heldReply();

        await withScene(
          {
            parent: [backgroundChild()],
            child: [childReply],
            stray: [laterReply],
          },
          /** Save every end, let another client prompt the child and cancel its turn. */
          async function playPlainLaterTurn(scene) {
            const session = await completeWorkWithChild(scene, childReply);

            const child = await onlyChild(scene, session);

            await promptAsStranger(scene, child);

            await requested(laterReply);

            const answer = await scene.run(stopAnswer(session));

            await rested(scene, child, 2);

            const { state } = await scene.run(observation(session));

            expectSent(scene.access.count("interrupt session"));

            expectReported(
              {
                answer,
                marked: await database().runPromise(markedUnits()),
                state,
              },
              {
                answer: "UnknownOutcome",
                marked: [],
                state: "unknown",
              },
            );
          },
        );
      },
      60000,
    );

    test(
      "keep a completed turn when access ends during its cancellation",
      /** A refusal saves nothing and sends nothing, also after the end was proven. */
      async function refuseProvenEnd() {
        await withScene(
          {
            parent: [],
          },
          /** Complete a plain turn and lose access while the cancellation reads. */
          async function playRefusedEnd(scene) {
            const session = await startWork(scene);

            const final = await completedState(scene, session);

            const boundary: Boundary = {
              on: "list children",
            };

            const crossing = await scene.run(scene.access.cross(boundary, cancellation(session)));

            expectCrossing(boundary, crossing);

            expectReported(scene.access.count("cancel job"), 0);

            expectReported(scene.access.count("interrupt session"), 0);

            expectReported(await scene.run(observation(session)), final);
          },
        );
      },
      60000,
    );

    test(
      "keep a completed attempt when another client cancels after its ends were saved",
      /** A cancellation that rests on an old read must not replace a saved end. */
      async function refuseLateCancellation() {
        const reply = heldReply();

        await withScene(
          {
            parent: [reply],
          },
          /** Let the work end and be saved while the second client holds its old read. */
          async function playLateCancellation(scene) {
            const session = await startWork(scene);

            await requested(reply);

            /** End the turn and let the first client save every end. */
            function endAndSave() {
              reply.send();

              return completedState(scene, session);
            }

            const {
              second,
              seen: completed,
              answer,
            } = await cancelWithStaleRead(scene, session, endAndSave);

            expectReported(answer, "UnknownOutcome");

            expectReported(await scene.run(observation(session)), completed);

            expectReported(await scene.runWith(second, observation(session)), completed);
          },
        );
      },
      60000,
    );

    test(
      "keep a completed command when another client cancels after its end was saved",
      /** The old read shows a running command, whose end is saved in the meantime. */
      async function refuseCancellationAfterCommand() {
        await withScene(
          {
            parent: [backgroundCommand(`${untilReleased}; exit 0`)],
          },
          /** Let the command end and be saved while the second client holds its old read. */
          async function playLateCommandCancellation(scene) {
            const session = await startWork(scene);

            await rested(scene, session);

            /** End the command and let the first client save every end. */
            function releaseAndSave() {
              releaseCommands(scene);

              return completedState(scene, session);
            }

            const {
              second,
              seen: completed,
              answer,
            } = await cancelWithStaleRead(scene, session, releaseAndSave);

            expectReported(answer, "UnknownOutcome");

            expectReported(await scene.run(observation(session)), completed);

            expectReported(await scene.runWith(second, observation(session)), completed);
          },
        );
      },
      60000,
    );

    test(
      "confirm no late cancellation although its request stopped later work",
      /** The saved ends decide, because the accepted request reached other work. */
      async function refuseLateConfirmation() {
        const reply = heldReply();

        await withScene(
          {
            parent: [reply],
            stray: [foregroundCommand(untilReleased)],
          },
          /** Save every end and prompt the session again while the second client holds its read. */
          async function playLateConfirmation(scene) {
            const session = await startWork(scene);

            await requested(reply);

            /** Let the first client save the end before another client goes on. */
            async function saveAndGoOn() {
              reply.send();

              await completedState(scene, session);

              await workAsStranger(scene, session);
            }

            const { answer } = await cancelWithStaleRead(scene, session, saveAndGoOn);

            expectReported(answer, "UnknownOutcome");

            expectSent(scene.access.count("interrupt session"));
          },
        );
      },
      60000,
    );

    test(
      "report no completion when another client prompts the session during an observation",
      /** The history was read before the new turn, and the activity before it began. */
      async function missPromptedTurn() {
        const laterReply = heldReply();

        await withScene(
          {
            parent: [],
            stray: [laterReply],
          },
          /** Save the end, then prompt and interrupt the session while a second client reads. */
          async function playPromptedTurn(scene) {
            const session = await startWork(scene);

            await completedState(scene, session);

            /** Let the session work for another client and end that turn without a reply. */
            async function promptAndInterrupt() {
              await promptAsStranger(scene, session);

              await requested(laterReply);

              await scene.view.client.session.interrupt({
                sessionID: session,
              });

              await rested(scene, session, 2);
            }

            const { answer } = await actOnStaleRead(
              scene,
              stateAnswer(session),
              promptAndInterrupt,
            );

            // The history of the session holds a second prompt now, which proves nothing.
            expectReported(answer, "UnknownOutcome");
          },
        );
      },
      60000,
    );

    test(
      "report no completion when another client prompts a child during an observation",
      /** The child answers and rests again before the activity is known to the observation. */
      async function missPromptedChild() {
        const childReply = heldReply();

        await withScene(
          {
            parent: [backgroundChild()],
            child: [childReply],
          },
          /** Save every end, then prompt the child while a second client reads. */
          async function playPromptedChild(scene) {
            const session = await completeWorkWithChild(scene, childReply);

            const child = await onlyChild(scene, session);

            /** Let the child work for another client until it rests. */
            async function promptChild() {
              await promptAsStranger(scene, child);

              await rested(scene, child, 2);
            }

            const { answer } = await actOnStaleRead(scene, stateAnswer(session), promptChild);

            expectReported(answer, "unknown");
          },
        );
      },
      60000,
    );

    test(
      "report no completion when another client adds a working session during an observation",
      /** The tree was read before the session existed, and the activity before it worked. */
      async function missNewSession() {
        const laterReply = heldReply();

        await withScene(
          {
            parent: [],
            stray: [laterReply],
          },
          /** Save the end, then start a session below the attempt while a second client reads. */
          async function playNewSession(scene) {
            const session = await startWork(scene);

            await completedState(scene, session);

            /** Let another client create a session below the attempt and keep it at work. */
            async function startSession() {
              await startStray(scene, session);

              await requested(laterReply);
            }

            const { answer } = await actOnStaleRead(scene, stateAnswer(session), startSession);

            expectReported(answer, "unknown");
          },
        );
      },
      60000,
    );

    test(
      "stop the work although its record cannot be read after the cancellation was saved",
      /** OpenCode still places the work, so the stop goes on without the recorded sessions. */
      async function stopWithoutRecord() {
        await withScene(
          {
            parent: [backgroundCommand(`${untilReleased}; exit 0`)],
          },
          /** Cancel while the database damages the record. */
          async function playSpoiledRecord(scene) {
            const session = await startWork(scene);

            await rested(scene, session);

            expectReported(await scene.run(observation(session)), {
              state: "running",
            });

            await database().runPromise(spoiledCancellation());

            expectReported(await scene.run(stopAnswer(session)), "requested");

            expectReported(scene.access.count("cancel job"), 1);

            // The damage is real: nothing can read the record any more.
            expectReported(await scene.run(nameOutcome(observation(session))), "UnknownOutcome");
          },
        );
      },
      60000,
    );

    test(
      "interrupt a recorded child although every list of children is lost",
      /** The saved record places the child, which the cancelling client cannot find itself. */
      async function stopRecordedChild() {
        const childReply = heldReply();

        await withScene(
          {
            parent: [backgroundChild()],
            child: [childReply],
          },
          /** Record the working child, then cancel through a client that lists no children. */
          async function playRecordedChild(scene) {
            const session = await startWork(scene);

            await requested(childReply);

            await rested(scene, session);

            // This observation saves the child that the attempt started.
            expectReported(await scene.run(observation(session)), {
              state: "running",
            });

            const child = await onlyChild(scene, session);

            const recorder = recordInterrupts(replaceReply(fetch, "list children", {}));

            const answer = await scene.runWith(
              scene.access.connect(recorder.send),
              stopAnswer(session),
            );

            expectReported(
              {
                answer,
                below: [...new Set(targetsBelow(session, recorder.sessions))],
              },
              {
                answer: "UnknownOutcome",
                below: [child],
              },
            );

            await rested(scene, child);
          },
        );
      },
      60000,
    );

    test(
      "confirm a repeated cancellation that stops a later session of another client",
      /** The cancellation is saved with every end, and the stop of later work is confirmed. */
      async function confirmRepeatedCancellation() {
        const strayReply = heldReply();

        await withScene(
          {
            parent: [backgroundCommand(`${untilReleased}; exit 0`)],
            stray: [strayReply],
          },
          /** Save every end, let another client work below the attempt and cancel again. */
          async function playRepeatedCancellation(scene) {
            const session = await startWork(scene);

            await rested(scene, session);

            await saveCancelledEnd(scene, session);

            const stray = await startStray(scene, session);

            await requested(strayReply);

            expectReported(await scene.view.activeSessions(), [stray]);

            expectReported(await scene.run(stopAnswer(session)), "requested");

            expectReported(await scene.view.activeSessions(), []);
          },
        );
      },
      60000,
    );

    test(
      "cancel the running attempt when a late cancellation finds no saved end",
      /** The same held read without a saved end still cancels the work. */
      async function cancelAfterHeldRead() {
        const reply = heldReply();

        await withScene(
          {
            parent: [reply],
          },
          /** Release the second client while the turn still works. */
          async function playHeldCancellation(scene) {
            const session = await startWork(scene);

            await requested(reply);

            const { second, answer } = await cancelWithStaleRead(scene, session, leaveAsIs);

            expectReported(answer, "requested");

            const cancelled = {
              state: "cancelled",
            };

            expectReported(await finalState(scene, session), cancelled);

            expectReported(await scene.runWith(second, observation(session)), cancelled);
          },
        );
      },
      60000,
    );

    for (const { title, send } of [
      {
        title: "cancel a stage without a saved turn although a read fails",
        send: changeCommand({
          status: "paused",
        }),
      },
      {
        title: "cancel a stage without a saved turn through complete reads",
        send: fetch,
      },
    ]) {
      test(
        title,
        /** An attempt that an older version sent has no saved turn and must still be stoppable. */
        async function cancelWithoutTurn() {
          await withScene(
            {
              parent: [backgroundCommand(`${untilReleased}; exit 0`)],
            },
            /** Forget the saved work at rest, then cancel. */
            async function playForgottenWork(scene) {
              const session = await startWork(scene);

              await rested(scene, session);

              await database().runPromise(forgottenWork());

              expectReported(await database().runPromise(savedWork()), []);

              const connected = scene.access.connect(send);

              expectReported(await scene.runWith(connected, stopAnswer(session)), "requested");

              expectSavedTurn(await database().runPromise(savedWork()), session);

              expectReported(await finalState(scene, session), {
                state: "cancelled",
              });
            },
          );
        },
        60000,
      );
    }

    for (const refused of ["observe", "requestCancellation"]) {
      test(
        `save and send nothing when the policy refuses only ${refused}`,
        /**
         * Reading and stopping are separate rights, and a cancellation needs both. The control is
         * "report a cancelled command as cancelled only after its process ends".
         */
        async function refuseOneRight() {
          await withScene(
            {
              parent: [backgroundCommand(`${untilReleased}; exit 0`)],
            },
            /** Cancel without one right, then let the command succeed with full rights. */
            async function playOneRight(scene) {
              const session = await startWork(scene);

              await rested(scene, session);

              const limited = refusingOnly(scene.access.connect(fetch), refused);

              expectReported(
                await scene.runWith(limited, nameOutcome(cancellation(session))),
                "Denied",
              );

              expectReported(scene.access.count("cancel job"), 0);

              expectReported(scene.access.count("interrupt session"), 0);

              expectReported(await scene.run(observation(session)), {
                state: "running",
              });

              releaseCommands(scene);

              // A saved cancellation would turn this success into cancelled work.
              await completedState(scene, session);
            },
          );
        },
        60000,
      );
    }

    test(
      "save and send nothing when the right to cancel ends while the cancellation waits",
      /** The right is judged again under the lock of the attempt, which another writer held. */
      async function endRightUnderLock() {
        await withScene(
          {
            parent: [backgroundCommand(`${untilReleased}; exit 0`)],
          },
          /** Withdraw the right while the write that would mark the attempt waits. */
          async function playEndedRight(scene) {
            const session = await startWork(scene);

            await rested(scene, session);

            const right = {
              held: true,
            };

            // Without a history nothing is observed, so only the turn and the mark are written.
            const failing = scene.access.connect(replaceReply(fetch, "read history", {}));

            const limited = cancellingWhile(failing, right);

            /** Send the cancellation under the right that can end. */
            function cancel() {
              return scene.runWith(limited, stopAnswer(session));
            }

            /** End the right to cancel and nothing else. */
            function endRight() {
              right.held = false;
            }

            const answer = await database().runPromise(actBeforeSecondWrite(cancel, endRight));

            expectReported(
              {
                answer,
                marked: await database().runPromise(markedUnits()),
                interrupts: scene.access.count("interrupt session"),
              },
              {
                answer: "Denied",
                marked: [],
                interrupts: 0,
              },
            );
          },
        );
      },
      60000,
    );

    test(
      "follow the command of a session of another client and keep the attempt blocked",
      /**
       * A cancelled job leaves the list at once, but its process does not end with it. OpenCode
       * also gives the parent the result of the other session, which no call of it explains.
       */
      async function followStrayCommand() {
        await withScene(
          {
            parent: [],
            stray: [backgroundCommand(stubbornCommand)],
          },
          /** Cancel the job of the other session and watch its command until the process ends. */
          async function playStrayCommand(scene) {
            try {
              const session = await startWork(scene);

              await rested(scene, session);

              const stray = await startStray(scene, session);

              const pid = await startedPid(scene);

              await rested(scene, stray);

              expectReported(await scene.run(observation(session)), {
                state: "unknown",
              });

              /** Observe once, then read the saved reports and whether the process still lives. */
              async function readCommand() {
                const { state } = await scene.run(observation(session));

                const reports = await database().runPromise(savedCommandReports());

                return {
                  state,
                  reports,
                  alive: isAlive(pid),
                };
              }

              await cancelOnlyJob(scene, session);

              expectReported(await readCommand(), {
                state: "unknown",
                reports: [
                  {
                    outcome: "pending",
                    process: "running",
                  },
                ],
                alive: true,
              });

              /** Tell whether the saved report proves the end of the command. */
              function hasEnded({ reports }: Awaited<ReturnType<typeof readCommand>>) {
                return reports[0]?.process === "exited";
              }

              expectReported(await eventually(readCommand, hasEnded), {
                state: "unknown",
                reports: [
                  {
                    outcome: "cancelled",
                    process: "exited",
                  },
                ],
                alive: false,
              });
            } finally {
              // A failed test must not leave the command behind.
              releaseCommands(scene);
            }
          },
        );
      },
      60000,
    );

    for (const { title, script, settle } of foregroundWaits) {
      test(
        title,
        /** A call that an interrupt ends does not prove the end of its process. */
        async function stopForegroundCommand() {
          await withScene(
            script,
            /** Cancel while the command runs and watch the state together with the process. */
            async function playForegroundCommand(scene) {
              try {
                const session = await startWork(scene);

                const pid = await startedPid(scene);

                await settle(scene, session);

                // The process can outlive all passes, so the answer may be a confirmed request or
                // an unknown outcome. The saved cancellation holds either way.
                await scene.run(nameOutcome(cancellation(session)));

                const records = await stopRecords(scene, session, pid);

                expectReported(records.filter(isFinal), [
                  {
                    state: "cancelled",
                    alive: false,
                  },
                ]);
              } finally {
                // A failed test must not leave the command behind.
                releaseCommands(scene);
              }
            },
          );
        },
        60000,
      );
    }

    test(
      "refuse to cancel a completed turn without background work",
      /** Finished work gets no stop request. */
      async function refuseFinishedWork() {
        await withScene(
          {
            parent: [],
          },
          /** Complete a plain turn, then try to cancel it. */
          async function playPlainTurn(scene) {
            const session = await startWork(scene);

            const final = await finalState(scene, session);

            const [newest] = await scene.view.messages(session);

            expectReported(final, {
              state: "completed",
              reference: `${session}:${newest?.id}`,
            });

            expectReported(await scene.run(nameOutcome(cancellation(session))), "UnknownOutcome");

            expectReported(scene.access.count("cancel job"), 0);

            expectReported(scene.access.count("interrupt session"), 0);
          },
        );
      },
      60000,
    );

    test(
      "enroll the turn before the prompt reply can be lost",
      /** A claimed session always has its turn in the work table. */
      async function enrollBeforePrompt() {
        await withScene(
          {
            parent: [],
          },
          /** Submit with a lost reply and read what was saved. */
          async function playLostPrompt(scene) {
            const session = await scene.run(creation());

            expectReported(await scene.run(nameOutcome(submission(session))), "UnknownOutcome");

            expectReported(await database().runPromise(savedWork()), [
              {
                key: session,
                kind: "turn",
              },
            ]);

            expectReported(await database().runPromise(savedOperations), [
              {
                operation_id: "OP-one",
                session_id: session,
                submitted: true,
                read_grant: null,
              },
            ]);
          },
          actAfterReply(fetch, "send prompt", loseReply),
        );
      },
      60000,
    );

    test(
      "send no prompt when another attempt has enrolled the session",
      /** A refused enrollment leaves the session unclaimed. */
      async function refuseEnrollment() {
        await withScene(
          {
            parent: [],
          },
          /** Enroll the session elsewhere, then try to submit. */
          async function playTakenSession(scene) {
            const session = await scene.run(creation());

            await database().runPromise(enrollmentByOtherAttempt(session));

            expectReported(await scene.run(nameOutcome(submission(session))), "UnknownOutcome");

            expectReported(scene.access.count("send prompt"), 0);

            expectReported(await database().runPromise(savedOperations), [
              {
                operation_id: "OP-one",
                session_id: session,
                submitted: false,
                read_grant: null,
              },
            ]);
          },
        );
      },
      60000,
    );

    for (const boundary of observationBoundaries) {
      test(
        `deny an observation when access ends with the reply to ${boundary.on}`,
        /** Nothing is released or requested once access has ended in the middle of a read. */
        async function loseAccessWhileObserving() {
          await withScene(
            {
              parent: [backgroundCommand(`${untilReleased}; exit 0`)],
            },
            /** Cross the boundary at rest, then observe again with access. */
            async function playLostAccess(scene) {
              const session = await startWork(scene);

              await rested(scene, session);

              const crossing = await scene.run(scene.access.cross(boundary, observation(session)));

              expectCrossing(boundary, crossing);

              expectReported(await scene.run(observation(session)), {
                state: "running",
              });
            },
          );
        },
        60000,
      );
    }

    for (const boundary of stopBoundaries) {
      test(
        `keep a saved cancellation when access ends with the reply to ${boundary.on}`,
        /** The intent is saved before the first request, so it outlives the refused call. */
        async function loseAccessWhileCancelling() {
          await withScene(
            {
              parent: [backgroundCommand(`${untilReleased}; exit 0`)],
            },
            /** Lose access during the cancellation, then follow the work with access. */
            async function playLostStopAccess(scene) {
              const session = await startWork(scene);

              await rested(scene, session);

              const crossing = await scene.run(scene.access.cross(boundary, cancellation(session)));

              expectCrossing(boundary, crossing);

              expectReported(await finalState(scene, session), {
                state: "cancelled",
              });

              expectReported(scene.access.count("cancel job"), 1);
            },
          );
        },
        60000,
      );
    }

    test(
      "send no stop request when access ends while the stop places the sessions",
      /** The cancellation is saved already, so a repeated call with access finishes it. */
      async function loseAccessWhilePlacing() {
        await withScene(
          {
            parent: [backgroundCommand(`${untilReleased}; exit 0`)],
          },
          /** Lose access with the first list of the stop, then cancel again with access. */
          async function playLostPlacing(scene) {
            const session = await startWork(scene);

            await rested(scene, session);

            // This observation cannot advance, so its read ends with the activity and the next list
            // belongs to the stop.
            const boundary: Boundary = {
              on: "list children",
              after: "list activity",
            };

            const crossing = await scene.run(scene.access.cross(boundary, cancellation(session)));

            expectCrossing(boundary, crossing);

            expectReported(scene.access.count("cancel job"), 0);

            expectReported(scene.access.count("interrupt session"), 0);

            const answer = await scene.run(cancellation(session));

            const final = await finalState(scene, session);

            expectConfirmedCancellation(answer, final);
          },
        );
      },
      60000,
    );

    test(
      "save and send nothing when access ends before the stop",
      /** A refusal during the read before a cancellation leaves the work as it was. */
      async function loseAccessBeforeStop() {
        await withScene(
          {
            parent: [backgroundCommand(`${untilReleased}; exit 0`)],
          },
          /** Lose access while the cancellation reads, then let the command succeed. */
          async function playEarlyLostAccess(scene) {
            const session = await startWork(scene);

            await rested(scene, session);

            const boundary: Boundary = {
              on: "list children",
            };

            const crossing = await scene.run(scene.access.cross(boundary, cancellation(session)));

            expectCrossing(boundary, crossing);

            expectReported(scene.access.count("cancel job"), 0);

            expectReported(scene.access.count("interrupt session"), 0);

            expectReported(await scene.run(observation(session)), {
              state: "running",
            });

            releaseCommands(scene);

            // A saved cancellation would turn this success into cancelled work.
            const final = await finalState(scene, session);

            const [newest] = await scene.view.messages(session);

            expectReported(final, {
              state: "completed",
              reference: `${session}:${newest?.id}`,
            });
          },
        );
      },
      60000,
    );

    // The control is "keep a resting parent running until its command succeeds": the same scene
    // with unchanged replies reports a state.
    for (const { title, operation, send } of unprovingReplies) {
      test(
        title,
        /** A reply that cannot be read as proof leaves the outcome unknown. */
        async function refuseUnprovingReply() {
          await withScene(
            {
              parent: [backgroundCommand(`${untilReleased}; exit 0`)],
            },
            /** Observe a resting parent through the changed reply. */
            async function playUnprovingReply(scene) {
              const session = await startWork(scene);

              await rested(scene, session);

              expectReported(await scene.run(nameOutcome(observation(session))), "UnknownOutcome");

              expectReported(scene.access.count(operation), 1);
            },
            send,
          );
        },
        60000,
      );
    }

    for (const { title, page, requests } of unprovingChildren) {
      test(
        title,
        /** A list that cannot prove which sessions are below leaves the outcome unknown. */
        async function refuseUnprovingChildren() {
          await withScene(
            {
              parent: [backgroundCommand(`${untilReleased}; exit 0`)],
            },
            /** Observe a resting parent through the changed lists. */
            async function playUnprovingChildren(scene) {
              const session = await startWork(scene);

              await rested(scene, session);

              /** Answer a page for the directory of this service. */
              function answer(query: ChildQuery) {
                return page(query, scene.directory);
              }

              const changed = scene.access.connect(answerChildLists(answer));

              expectReported(
                await scene.runWith(changed, nameOutcome(observation(session))),
                "UnknownOutcome",
              );

              expectReported(scene.access.count("list children"), requests);
            },
          );
        },
        60000,
      );
    }

    test(
      "follow every page of the children lists and the lists below each child",
      /** This is the control for the lists that prove nothing. */
      async function followChildLists() {
        await withScene(
          {
            parent: [backgroundCommand(`${untilReleased}; exit 0`)],
          },
          /** Observe a resting parent with one listed child. */
          async function playChildLists(scene) {
            const session = await startWork(scene);

            await rested(scene, session);

            // The history of a listed session is read, so the session has to exist.
            const child = await createStray(scene, {});

            const queries: ChildQuery[] = [];

            /** Remember each query and answer its page. */
            function answer(query: ChildQuery) {
              queries.push(query);

              return pagedChild(query, scene.directory, child);
            }

            const changed = scene.access.connect(answerChildLists(answer));

            expectReported(await scene.runWith(changed, observation(session)), {
              state: "running",
            });

            const first = {
              parentID: session,
              limit: "100",
              archived: null,
              cursor: null,
            };

            const firstOfChild = {
              ...first,
              parentID: child,
            };

            expectReported(queries, [
              first,
              {
                ...first,
                cursor: "page-2",
              },
              {
                ...first,
                archived: "true",
              },
              firstOfChild,
              {
                ...firstOfChild,
                archived: "true",
              },
            ]);

            expectReported(scene.access.count("list children"), 5);
          },
          fetch,
          // Without limits for children the case counts the requests of the walk alone.
          {},
        );
      },
      60000,
    );

    test(
      "report unknown while a resting session lists a job without a shell or a child session",
      /** A running job that no call explains is unenrolled work, so it blocks the attempt. */
      async function blockOnImageJob() {
        await withScene(
          {
            parent: [backgroundCommand(`${untilReleased}; exit 0`)],
          },
          /** End the command, then observe with the extra job and without it. */
          async function playImageJob(scene) {
            const session = await startWork(scene);

            await rested(scene, session);

            releaseCommands(scene);

            await rested(scene, session, 2);

            expectReported(await scene.run(observation(session)), {
              state: "unknown",
            });

            const [newest] = await scene.view.messages(session);

            const unchanged = scene.access.connect(fetch);

            // The same work is complete once the list no longer holds that job.
            expectReported(await scene.runWith(unchanged, observation(session)), {
              state: "completed",
              reference: `${session}:${newest?.id}`,
            });
          },
          listImageJob,
        );
      },
      60000,
    );

    test(
      "report unknown after a restart of the service has lost a running command",
      /** A forgotten command proves no end, and no prompt or stop request replaces the proof. */
      async function loseCommandByRestart() {
        await withScene(
          {
            parent: [backgroundCommand(`${untilReleased}; exit 0`)],
          },
          /** Restart at rest, then observe and cancel through a new adapter. */
          async function playRestart(scene) {
            try {
              const session = await startWork(scene);

              await rested(scene, session);

              expectReported(await scene.run(observation(session)), {
                state: "running",
              });

              const address = await scene.restart();

              await expectRefusedOrigin(scene, session, address);

              await expectLostWork(scene, session, scene.access.connect(forwardTo(address)));
            } finally {
              // The command can outlive the service that started it.
              releaseCommands(scene);
            }
          },
        );
      },
      60000,
    );

    // The control is "keep a resting parent running until its child session answers": the same
    // call starts a child when the stage has limits.
    test(
      "start no child session for a stage without limits for children",
      /** The call of the missing tool gets an error, and all other work goes on. */
      async function refuseChild() {
        await withScene(
          {
            parent: [backgroundChild(), backgroundCommand(`${untilReleased}; exit 0`)],
          },
          /** Let the command run at rest, then let it end. */
          async function playWithoutChildren(scene) {
            const session = await startWork(scene);

            await rested(scene, session);

            expectReported(await listedChildren(scene, session), []);

            expectReported((await scene.view.runningJobs(session)).length, 1);

            expectReported(await scene.run(observation(session)), {
              state: "running",
            });

            releaseCommands(scene);

            await completedState(scene, session);
          },
          fetch,
          {},
        );
      },
      60000,
    );

    for (const { title, settings } of reachedCosts) {
      test(
        title,
        /** The use of an ended child counts while the parent still works. */
        async function stopSpentWork() {
          const replies = spendingReplies();

          await withScene(
            spendingScript(replies),
            /** End the child with its usage, then follow the work. */
            async function playSpentWork(scene) {
              const session = await startWork(scene);

              await endChildWithUsage(scene, session, replies);

              expectReported(await finalState(scene, session), {
                state: "cancelled",
              });

              expectSent(scene.access.count("interrupt session"));

              expectReported(await scene.view.activeSessions(), []);
            },
            fetch,
            settings,
          );
        },
        60000,
      );
    }

    for (const { title, settings } of allowedCosts) {
      test(
        title,
        /** The tokens of the parent do not count, so they cannot fill the rest of the limit. */
        async function completeAllowedWork() {
          const replies = spendingReplies();

          await withScene(
            spendingScript(replies),
            /** End the child with its usage, observe, then answer the parent. */
            async function playAllowedWork(scene) {
              const session = await startWork(scene);

              await endChildWithUsage(scene, session, replies);

              expectReported(await scene.run(observation(session)), {
                state: "running",
              });

              replies.parent.send(childUsage);

              await completedState(scene, session);

              expectReported(scene.access.count("cancel job"), 0);

              expectReported(scene.access.count("interrupt session"), 0);
            },
            fetch,
            settings,
          );
        },
        60000,
      );
    }

    test(
      "report work over its longest time as cancelled only after its command ends",
      /** Child and parent are stopped, and the command that ignores the request is killed. */
      async function stopSlowWork() {
        const childReply = heldReply();

        const parentReply = heldReply();

        await withScene(
          {
            parent: [backgroundChild(), backgroundCommand(stubbornCommand), parentReply],
            child: [childReply],
          },
          /** Observe while everything works and watch the state together with the process. */
          async function playSlowWork(scene) {
            try {
              const session = await startWork(scene);

              await requested(childReply);

              await requested(parentReply);

              const pid = await startedPid(scene);

              const records = await stopRecords(scene, session, pid);

              expectReported(records.filter(isFinal), [
                {
                  state: "cancelled",
                  alive: false,
                },
              ]);

              expectSent(scene.access.count("cancel job"));

              expectSent(scene.access.count("interrupt session"));

              expectReported(await scene.view.activeSessions(), []);

              expectReported(await scene.view.runningJobs(session), []);
            } finally {
              // A failed test must not leave the command behind.
              releaseCommands(scene);
            }
          },
          fetch,
          {
            children: {
              ...generousLimits,
              elapsedMs: 1,
            },
          },
        );
      },
      60000,
    );

    test(
      "stop the work when a session appears below a child",
      /** The depth is reached by the place of a session, also if it never works. */
      async function stopDeepWork() {
        const childReply = heldReply();

        await withScene(
          {
            parent: [backgroundChild()],
            child: [childReply],
          },
          /** Observe with a direct child, then add a session below it. */
          async function playDeepWork(scene) {
            const session = await startWork(scene);

            await requested(childReply);

            await rested(scene, session);

            expectReported(await scene.run(observation(session)), {
              state: "running",
            });

            expectReported(scene.access.count("interrupt session"), 0);

            await createStray(scene, {
              parentID: await onlyChild(scene, session),
            });

            expectReported(await finalState(scene, session), {
              state: "cancelled",
            });

            expectReported(await scene.view.activeSessions(), []);
          },
        );
      },
      60000,
    );

    test(
      "complete work that has ended before anybody sees its reached limit",
      /**
       * A limit cannot cancel work whose every end is proven. The control with the same usage is
       * "stop the work when the tokens of its children reach the limit".
       */
      async function keepProvenEnd() {
        const childReply = heldReply();

        await withScene(
          {
            parent: [backgroundChild()],
            child: [childReply],
          },
          /** Let child and parent end without an observation, then observe. */
          async function playProvenEnd(scene) {
            const session = await startWork(scene);

            await requested(childReply);

            await rested(scene, session);

            childReply.send(childUsage);

            await rested(scene, session, 2);

            await completedState(scene, session);

            expectReported(scene.access.count("cancel job"), 0);

            expectReported(scene.access.count("interrupt session"), 0);
          },
          fetch,
          {
            children: tokenLimit(1500),
          },
        );
      },
      60000,
    );

    test(
      "keep the saved result when a reached limit stops only a session of another client",
      /**
       * Every end is saved before the other session works, so the limit has nothing to cancel. The
       * session must rest all the same. The control is "stop the work when the tokens of its
       * children reach the limit".
       */
      async function stopOnlyStray() {
        const childReply = heldReply();

        const strayReply = heldReply();

        await withScene(
          {
            parent: [backgroundChild()],
            child: [childReply],
            stray: [strayReply],
          },
          /** Save every end, then let another client start a session below the attempt. */
          async function playLateStray(scene) {
            const session = await completeWorkWithChild(scene, childReply);

            const stray = await startStray(scene, session);

            await requested(strayReply);

            expectReported(await scene.view.activeSessions(), [stray]);

            const { state } = await finalState(scene, session);

            // OpenCode notes the interruption in the parent too, so the reference names a later end.
            expectReported(state, "completed");

            expectSent(scene.access.count("interrupt session"));

            expectReported(await scene.view.activeSessions(), []);
          },
          fetch,
          {
            children: tokenLimit(1500),
          },
        );
      },
      60000,
    );

    /** Follow the work to its end and read what the later command has changed. */
    async function readAfterLaterCommand(scene: Scene, session: string, pid: number) {
      const { state } = await finalState(scene, session);

      return {
        state,
        alive: isAlive(pid),
        marked: await database().runPromise(markedUnits()),
        cancelledJobs: scene.access.count("cancel job"),
      };
    }

    test(
      "keep the saved result when a session of another client starts a command after the end",
      /**
       * A command of another client holds the attempt back and gets its stop request, but it
       * cannot turn a saved end into a cancellation. The control is "cancel the running attempt
       * when a late cancellation finds no saved end".
       */
      async function keepResultBesideLaterCommand() {
        const strayReply = heldReply();

        await withScene(
          {
            parent: [],
            stray: [backgroundCommand(stubbornCommand), strayReply],
          },
          /** Save every end, start the other command, then cancel through a second connection. */
          async function playLaterCommand(scene) {
            try {
              const session = await startWork(scene);

              await completedState(scene, session);

              const pid = await startStrayCommand(scene, session, strayReply);

              const second = scene.access.connect(fetch);

              expectReported(await scene.runWith(second, stopAnswer(session)), "UnknownOutcome");

              expectKeptResult(await readAfterLaterCommand(scene, session, pid));
            } finally {
              // A failed test must not leave the command behind.
              releaseCommands(scene);
            }
          },
        );
      },
      60000,
    );

    test(
      "keep the saved result when a reached limit meets a later command of another client",
      /** The limit sends the stop requests, and the saved ends still decide the result. */
      async function stopLaterCommand() {
        const childReply = heldReply();

        const strayReply = heldReply();

        await withScene(
          {
            parent: [backgroundChild()],
            child: [childReply],
            stray: [backgroundCommand(stubbornCommand), strayReply],
          },
          /** Save every end of work with a child, then start the other command. */
          async function playLaterCommandAtLimit(scene) {
            try {
              const session = await completeWorkWithChild(scene, childReply);

              const pid = await startStrayCommand(scene, session, strayReply);

              expectKeptResult(await readAfterLaterCommand(scene, session, pid));

              expectSent(scene.access.count("interrupt session"));
            } finally {
              // A failed test must not leave the command behind.
              releaseCommands(scene);
            }
          },
          fetch,
          {
            children: tokenLimit(1500),
          },
        );
      },
      60000,
    );

    test(
      "send a lost stop request of a reached limit again with the next observation",
      /** The first request never reaches the service, so the parent still works after it. */
      async function repeatLostStop() {
        const replies = spendingReplies();

        await withScene(
          spendingScript(replies),
          /** Observe while every interrupt is lost, then observe with all requests. */
          async function playLostStop(scene) {
            const session = await startWork(scene);

            await endChildWithUsage(scene, session, replies);

            const lossy = scene.access.connect(dropInterrupts(fetch));

            // The design leaves open whether this observation reports a state or fails.
            await scene.runWith(lossy, nameOutcome(observation(session)));

            const lost = scene.access.count("interrupt session");

            expectSent(lost);

            expectReported(await scene.view.activeSessions(), [session]);

            expectReported(await finalState(scene, session), {
              state: "cancelled",
            });

            expectSent(scene.access.count("interrupt session") - lost);

            expectReported(await scene.view.activeSessions(), []);
          },
          fetch,
          {
            children: tokenLimit(1500),
          },
        );
      },
      60000,
    );

    test(
      "deny an observation that has to stop work without the right to cancel it",
      /** Reading does not grant stopping. The same scene stops with the right. */
      async function refuseLimitStop() {
        const replies = spendingReplies();

        await withScene(
          spendingScript(replies),
          /** Observe the reached limit without one right, then with all of them. */
          async function playRefusedStop(scene) {
            const session = await startWork(scene);

            await endChildWithUsage(scene, session, replies);

            const limited = refusingOnly(scene.access.connect(fetch), "requestCancellation");

            expectReported(
              await scene.runWith(limited, nameOutcome(observation(session))),
              "Denied",
            );

            expectReported(scene.access.count("cancel job"), 0);

            expectReported(scene.access.count("interrupt session"), 0);

            expectReported(await scene.view.activeSessions(), [session]);

            expectReported(await finalState(scene, session), {
              state: "cancelled",
            });
          },
          fetch,
          {
            children: tokenLimit(1500),
          },
        );
      },
      60000,
    );

    test(
      "report cancelled through an adapter without limits after a limit was reached",
      /** The cancellation is saved, so it does not depend on the limits of a later reader. */
      async function keepLimitCancellation() {
        const replies = spendingReplies();

        await withScene(
          spendingScript(replies),
          /** Reach the limit, then observe through an adapter that has none. */
          async function playLaterReader(scene) {
            const session = await startWork(scene);

            await endChildWithUsage(scene, session, replies);

            expectReported(await finalState(scene, session), {
              state: "cancelled",
            });

            const unlimited = withoutChildren(scene.access.connect(fetch));

            expectReported(await scene.runWith(unlimited, observation(session)), {
              state: "cancelled",
            });
          },
          fetch,
          {
            children: tokenLimit(1500),
          },
        );
      },
      60000,
    );

    // The control is "offer automations to a session that has no rules".
    for (const { title, settings } of [
      {
        title: "offer no automation to a stage without limits for children",
        settings: {},
      },
      {
        title: "offer no automation to a stage with limits for children",
        settings: commonScene,
      },
    ]) {
      test(
        title,
        /** An automation could work after the stage, where no walk below it finds the work. */
        async function hideAutomations() {
          const log = requestLog();

          await withScene(
            {
              parent: [automationCall()],
              heard: log.hear,
            },
            /** Let the session of the stage ask for the tool. */
            async function playStageQuestion(scene) {
              await startWork(scene);

              expectReported(await toldAutomations(log.bodies), ["automation:false"]);
            },
            fetch,
            settings,
          );
        },
        60000,
      );
    }

    test(
      "offer no automation to a child session",
      /** A child has a copy of the rules of the session above it. */
      async function hideAutomationsFromChild() {
        const log = requestLog();

        await withScene(
          {
            parent: [backgroundChild()],
            child: [automationCall()],
            heard: log.hear,
          },
          /** Let only the child ask for the tool. */
          async function playChildQuestion(scene) {
            await startWork(scene);

            expectReported(await toldAutomations(log.bodies), ["automation:false"]);
          },
        );
      },
      60000,
    );

    test(
      "offer automations to a session that has no rules",
      /** The same call in the same directory answers yes, so the rules make the difference. */
      async function offerAutomations() {
        const log = requestLog();

        await withScene(
          {
            parent: [],
            stray: [automationCall()],
            heard: log.hear,
          },
          /** Let another client create a session and ask for the tool there. */
          async function playControlQuestion(scene) {
            await promptAsStranger(scene, await createStray(scene, {}));

            expectReported(await toldAutomations(log.bodies), ["automation:true"]);
          },
        );
      },
      60000,
    );

    for (const { title, fields } of unreadableUses) {
      test(
        title,
        /** A use that nobody can read bounds nothing, and it is no reached limit either. */
        async function refuseUnreadableUse() {
          await withScene(
            {
              parent: [backgroundCommand(`${untilReleased}; exit 0`)],
            },
            /** Observe a complete entry of the child, then the changed one. */
            async function playUnreadableUse(scene) {
              const session = await startWork(scene);

              await rested(scene, session);

              // The history of a listed session is read, so the session has to exist.
              const child = await createStray(scene, {});

              const complete = listingChild(scene, child, {});

              expectReported(await scene.runWith(complete, observation(session)), {
                state: "running",
              });

              const changed = listingChild(scene, child, fields);

              expectReported(
                await scene.runWith(changed, nameOutcome(observation(session))),
                "UnknownOutcome",
              );

              expectReported(scene.access.count("cancel job"), 0);

              expectReported(scene.access.count("interrupt session"), 0);
            },
          );
        },
        60000,
      );
    }

    test(
      "ignore the use of a listed child for a stage without limits for children",
      /** Nothing is judged there, so missing tokens are no obstacle. */
      async function ignoreUnreadUse() {
        await withScene(
          {
            parent: [backgroundCommand(`${untilReleased}; exit 0`)],
          },
          /** Observe the child that has no tokens. */
          async function playIgnoredUse(scene) {
            const session = await startWork(scene);

            await rested(scene, session);

            const child = await createStray(scene, {});

            const changed = listingChild(scene, child, {
              tokens: undefined,
            });

            expectReported(await scene.runWith(changed, observation(session)), {
              state: "running",
            });
          },
          fetch,
          {},
        );
      },
      60000,
    );

    for (const tree of unreadTrees) {
      test(
        tree.title,
        /** A stop reaches every placed session, also where an observation cannot read the tree. */
        async function stopUnreadTree() {
          await withScene(
            {
              parent: [backgroundCommand(`${untilReleased}; exit 0`)],
            },
            /** Cancel the tree, then let a reader of the whole tree save its end. */
            async function playUnreadTree(scene) {
              const shown = await stopShownTree(scene, tree);

              expectStoppedChildren(shown, "UnknownOutcome");

              // The lease returns only with every saved end, so an unread tree must save none.
              expectSavedTurn(await database().runPromise(savedWork()), shown.session);

              expectReported(await database().runPromise(savedExits()), []);

              // The service lists no invented session, so a plain reader sees the tree at rest.
              const reader = scene.access.connect(fetch);

              expectReported(await finalStateThrough(scene, reader, shown.session), {
                state: "cancelled",
              });

              // The control of the empty answer above: a reader of the whole tree saves the end.
              expectSavedTurn(await database().runPromise(savedExits()), shown.session);
            },
            fetch,
            // Without limits for children nothing but the stop asks for these requests.
            {},
          );
        },
        120000,
      );
    }

    for (const tree of readTrees) {
      test(
        tree.title,
        /** The closest tree that an observation reads as a whole ends as cancelled through it. */
        async function stopReadTree() {
          await withScene(
            {
              parent: [backgroundCommand(`${untilReleased}; exit 0`)],
            },
            /** Cancel the tree, then follow it through the same reader. */
            async function playReadTree(scene) {
              const shown = await stopShownTree(scene, tree);

              expectStoppedChildren(shown, "Released");

              expectReported(await finalStateThrough(scene, shown.options, shown.session), {
                state: "cancelled",
              });
            },
            fetch,
            // Without limits for children nothing but the stop asks for these requests.
            {},
          );
        },
        120000,
      );
    }

    test(
      "give no interrupt to an entry of another parent and leave the stop unconfirmed",
      /** The control is the single child in the project directory. */
      async function skipStrangeEntry() {
        await withScene(
          {
            parent: [backgroundCommand(`${untilReleased}; exit 0`)],
          },
          /** Cancel while the list holds one child and one session of another parent. */
          async function playStrangeEntry(scene) {
            const session = await startWork(scene);

            await rested(scene, session);

            const stopped = await stopBelowIncompleteList(scene, session, {
              standIn: await createStray(scene, {}),
              children: [
                childEntry("ses_strange", "ses_other", scene.directory),
                ...inventedChildren(1, session, scene.directory),
              ],
            });

            expectIncompleteStop(stopped, [inventedSession(0)]);
          },
          fetch,
          {},
        );
      },
      60000,
    );

    test(
      "interrupt the child beside an entry without an ID and leave the stop unconfirmed",
      /** The unclear entry can hide work, but it must not hold back the stop of the others. */
      async function skipUnclearEntry() {
        await withScene(
          {
            parent: [backgroundCommand(`${untilReleased}; exit 0`)],
          },
          /** Cancel while the list holds one child behind an entry that names no session. */
          async function playUnclearEntry(scene) {
            const session = await startWork(scene);

            await rested(scene, session);

            const stopped = await stopBelowIncompleteList(scene, session, {
              standIn: await createStray(scene, {}),
              children: inventedChildren(1, session, scene.directory),
              unclearEntry: {
                parentID: session,
              },
            });

            expectIncompleteStop(stopped, [inventedSession(0)]);
          },
          fetch,
          {},
        );
      },
      60000,
    );
  },
);

/** Require that a saved operation does not move to another origin by itself. */
async function expectRefusedOrigin(scene: Scene, session: string, address: string) {
  const moved = {
    ...scene.access.connect(fetch),
    baseUrl: address,
  };

  expect(await scene.runWith(moved, nameOutcome(observation(session)))).toBe("UnknownOutcome");
}

/** Require that lost work stays unknown, also after a cancellation, and gets no new request. */
async function expectLostWork(scene: Scene, session: string, reconnected: Options) {
  const calls = scene.calls();

  /** Read the state through the new adapter. */
  function observeAgain() {
    return scene.runWith(reconnected, observation(session));
  }

  const lost = {
    state: "unknown",
  };

  expect(await observeAgain()).toEqual(lost);

  expect(await observeAgain()).toEqual(lost);

  expect(scene.calls()).toBe(calls);

  // The service lists the lost command as running for good, so its answers prove no end.
  expect(await scene.runWith(reconnected, nameOutcome(cancellation(session)))).toBe(
    "UnknownOutcome",
  );

  expect(await observeAgain()).toEqual(lost);

  expect(scene.access.count("send prompt")).toBe(1);
}
