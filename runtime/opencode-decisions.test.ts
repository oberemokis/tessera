import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once as nextEvent } from "node:events";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { OpenCode, type OpenCodeClient } from "@opencode/client";
import { Effect, Schedule, Schema as S, Struct } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import type { NativeRequest, Reply } from "../core/decision.ts";
import { sha256 } from "../digest.ts";
import { migrate } from "../state/migrations.ts";
import { postgresSuite, type DatabaseFixture } from "../state/postgres-fixture.ts";
import { startExecution } from "../state/postgres.ts";
import { allowTestStart } from "../state/start-fixture.ts";
import type { DecisionAdapter } from "./decisions.ts";
import { configureModel, withLoopbackService } from "./loopback-fixture.ts";
import { openCode, openCodeExecutor, type Options } from "./opencode.ts";
import { migrateOperations } from "./operations.ts";
import { Dispatch, Sessions, Target } from "./runtime.ts";
import {
  complete,
  recoveryFixture,
  serviceOptions,
  stdioService,
  textReply,
  toolReply,
  type ModelCall,
  type Scenario,
} from "./service-fixture.ts";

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

/** One message of a model request. */
type ModelMessage = (typeof modelRequest.Type)["messages"][number];

/** A tool result is a message of the tool. */
function isToolMessage({ role }: ModelMessage) {
  return role === "tool";
}

/** Read the tool results that a model request carries, as one text. */
function toolResults(body: string | undefined) {
  assert(body);

  const { messages } = S.decodeUnknownSync(modelRequest)(JSON.parse(body));

  return JSON.stringify(messages.filter(isToolMessage));
}

const offered = "crimson";

const alternative = "emerald";

/** Ask the user one question with two options. */
const questionCall: ModelCall = {
  name: "question",
  arguments: JSON.stringify({
    questions: [
      {
        header: "Colour",
        question: "Which colour?",
        options: [
          {
            label: offered,
            description: "Warm",
          },
          {
            label: alternative,
            description: "Cool",
          },
        ],
      },
    ],
  }),
};

const effectFile = "effect.txt";

const shellInput = {
  command: `printf 'line\\n' >> ${effectFile}`,
};

/** Write one line to a file. */
const shellCall: ModelCall = {
  name: "shell",
  arguments: JSON.stringify(shellInput),
};

/** Make every shell command wait for a permission. */
function askForShell(home: string, directory: string, model: object) {
  return configureModel(home, directory, {
    ...model,
    permissions: [
      {
        action: "shell",
        resource: "*",
        effect: "ask",
      },
    ],
  });
}

/** Call the tool until the request holds its result, and keep every request body. */
function scriptedModel(call: ModelCall, setup: Scenario["setup"]) {
  const bodies: string[] = [];

  /** Answer a request that already has a tool result with plain text. */
  function respond(body: string) {
    bodies.push(body);

    return toolResults(body) === "[]" ? call : undefined;
  }

  const scenario: Scenario = {
    setup,
    respond,
  };

  /** Copy the bodies that have arrived so far. */
  function received() {
    return [...bodies];
  }

  return {
    scenario,
    received,
  };
}

/** Lose the answer of every accepted reply to a form or a permission. */
function losingReplies(send: typeof fetch) {
  let lost = 0;

  /** Let the service accept the reply, then fail the exchange. */
  async function transport(...args: Parameters<typeof fetch>) {
    const request = new Request(...args);

    const isReply =
      request.method === "POST" &&
      /\/(form|permission)\/[^/]+\/(reply|cancel)$/u.test(new URL(request.url).pathname);

    const response = await send(request);

    const isAcceptedReply = isReply && response.ok;

    if (!isAcceptedReply) {
      return response;
    }

    await response.arrayBuffer();

    lost++;

    throw Error("lost reply");
  }

  /** Count the replies whose answer was withheld. */
  function losses() {
    return lost;
  }

  return {
    transport,
    losses,
  };
}

/** Bind the decisions of the operation as a host does. */
function bindDecisions(options: Options) {
  const { directory, workspace, ...service } = options;

  const { implementation } = openCodeExecutor({
    ...service,
    decisions: true,
  });

  assert(implementation.decisions, "The executor offers no decisions");

  return implementation.decisions(
    {
      directory,
      workspace,
    },
    target,
  );
}

/** Create the session of one operation and send it one prompt. */
function promptOperation(operation: Target) {
  return Effect.gen(
    /** The prompt makes the scripted model call its tool. */
    function* createAndPrompt() {
      const sessions = yield* Sessions;

      const session = yield* sessions.create(operation);

      const dispatch = yield* Dispatch;

      yield* dispatch.submit({
        target: operation,
        session,
        payload: "probe",
        enabled: ["loadSession"],
        hard: {},
      });

      return session;
    },
  );
}

/** The session holds nothing open yet. */
function hasNoRequest({ requests }: Effect.Success<DecisionAdapter["list"]>) {
  return requests.length === 0;
}

/** Wait about ten seconds at most for the model to call its tool. */
function awaitRequest(adapter: DecisionAdapter) {
  return adapter.list.pipe(
    Effect.repeat({
      while: hasNoRequest,
      times: 100,
      schedule: Schedule.spaced(100),
    }),
  );
}

/** Hold one session that waits for a decision, with a second client beside the adapter. */
type Scene = {
  /** Reach the decisions through the code under test. */
  readonly adapter: DecisionAdapter;

  /** Act as another client of the same service. */
  readonly client: OpenCodeClient;

  /** Identify the native session. */
  readonly session: string;

  /** Name the only open request. */
  readonly request: NativeRequest;

  /** Keep the list that held the request. */
  readonly listed: Effect.Success<DecisionAdapter["list"]>;

  /** Locate the workspace of the session. */
  readonly directory: string;

  /** Copy the model request bodies that have arrived. */
  readonly received: () => readonly string[];

  /** Reach the service as the host does, to bind another executor to it. */
  readonly options: Options;
};

/** Say which tool the model calls and how the adapter reaches the service. */
type Plan = {
  /** Choose the only tool call of the model. */
  readonly call: ModelCall;

  /** Configure the workspace of the service. */
  readonly setup: Scenario["setup"];

  /** Replace the transport of the adapter alone. */
  readonly transport?: typeof fetch;

  /** Run the scene on another service than the usual one. */
  readonly serve?: Serve;
};

/** Start one scripted service, use it and release it. */
type Serve = (
  use: (service: {
    /** Reach the isolated service. */
    readonly options: Options;
  }) => Promise<void>,
  scenario: Scenario,
) => Promise<void>;

const askQuestion: Plan = {
  call: questionCall,
  setup: configureModel,
};

const askPermission: Plan = {
  call: shellCall,
  setup: askForShell,
};

/** Give one test its tables and a real service whose session waits for a decision. */
async function withScene(
  database: DatabaseFixture["database"],
  { call, setup, transport, serve = recoveryFixture }: Plan,
  run: (scene: Scene) => Promise<void>,
) {
  await database().runPromise(migrate);

  await database().runPromise(start);

  await database().runPromise(migrateOperations);

  const model = scriptedModel(call, setup);

  /** Prompt the session, then wait until its request is listed. */
  async function reachRequest({
    options,
  }: {
    /** Reach the isolated service. */
    readonly options: Options;
  }) {
    const session = await database().runPromise(
      promptOperation(target).pipe(Effect.provide(openCode(options))),
    );

    const adapter = await database().runPromise(
      bindDecisions(
        transport
          ? {
              ...options,
              fetch: transport,
            }
          : options,
      ),
    );

    const listed = await database().runPromise(awaitRequest(adapter));

    const [request] = listed.requests;

    assert(request, "No request is listed");

    const client = OpenCode.make({
      baseUrl: options.baseUrl,
      headers: options.headers,
    });

    await run({
      adapter,
      client,
      session,
      request,
      listed,
      directory: options.directory,
      received: model.received,
      options,
    });
  }

  await serve(reachRequest, model.scenario);
}

/** Answer each model request as the scenario of the test chooses. */
function respondFrom(scenario: Scenario) {
  /** Read the whole request before choosing the reply. */
  async function answerRequest(request: IncomingMessage, response: ServerResponse) {
    const tool = scenario.respond(await text(request));

    complete(response, tool ? toolReply(tool) : textReply());
  }

  return answerRequest;
}

/** Wait until a service process has ended and closed its streams. */
async function awaitClose(child: ChildProcessWithoutNullStreams) {
  await nextEvent(child, "close");
}

/** Keep one service process together with what starts its successor. */
type Running = {
  /** Hold the process. */
  readonly child: ChildProcessWithoutNullStreams;

  /** Settle once the process has closed its streams. */
  readonly closed: Promise<void>;

  /** Name the working directory of the service. */
  readonly directory: string;

  /** Hold the isolated environment with the password of the service. */
  readonly env: NodeJS.ProcessEnv;
};

/** Watch a new service process from its start. */
function watchService(
  child: ChildProcessWithoutNullStreams,
  directory: string,
  env: NodeJS.ProcessEnv,
): Running {
  return {
    child,
    closed: awaitClose(child),
    directory,
    env,
  };
}

/** Start the successor of a service on the port that its clients already know. */
function startSuccessor({ directory, env }: Running, port: string) {
  const child = spawn("opencode", ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", port], {
    env,
    cwd: directory,
    stdio: "pipe",
  });

  // Nobody reads the log, and a full pipe would stall the service.
  child.stdout.resume();

  child.stderr.resume();

  return watchService(child, directory, env);
}

/** Wait about ten seconds at most until the service answers. */
async function awaitService({ baseUrl, headers }: Options) {
  const client = OpenCode.make({
    baseUrl,
    headers,
  });

  /** Ask which process answers. */
  function requestInfo() {
    return client.server.info();
  }

  await Effect.runPromise(
    Effect.tryPromise(requestInfo).pipe(
      Effect.retry({
        times: 100,
        schedule: Schedule.spaced(100),
      }),
    ),
  );
}

/** Keep one scripted service that a test can kill and start again at the same address. */
function restartableService() {
  let current: Running | undefined;

  let reached: Options | undefined;

  /** Start the first process and remember how to repeat it. */
  function start(directory: string, env: NodeJS.ProcessEnv) {
    const child = stdioService.start(directory, env);

    current = watchService(child, directory, env);

    return child;
  }

  /** Run the scene and release the process that serves at its end. */
  async function serve(use: Parameters<Serve>[0], scenario: Scenario) {
    await withLoopbackService(
      {
        homePath: realpathSync,
        setup: scenario.setup,
        respond: respondFrom(scenario),
        start,
        stop: stdioService.stop,
      },
      /** Hand the address to the scene. The fixture itself releases only the first process. */
      async function useService({ baseUrl, directory, headers }) {
        reached = serviceOptions(baseUrl, directory, headers, fetch);

        try {
          await use({
            options: reached,
          });
        } finally {
          assert(current);

          await stdioService.stop(current.child, current.closed);
        }
      },
    );
  }

  /** Kill the service without warning, then start it again. */
  async function restart() {
    assert(current && reached, "The service has not started");

    current.child.kill("SIGKILL");

    await current.closed;

    current = startSuccessor(current, new URL(reached.baseUrl).port);

    await awaitService(reached);
  }

  return {
    serve,
    restart,
  };
}

/** Claim one reply for the listed request, as a caller does before sending it. */
function claim({ request }: Scene, reply: Reply) {
  return {
    request,
    reply,
    retry: randomUUID(),
  };
}

/** Answer the only field of the question. */
function answerWith(value: string): Reply {
  return {
    kind: "answer",
    values: {
      q0: value,
    },
  };
}

const dismissal: Reply = {
  kind: "dismiss",
};

const once: Reply = {
  kind: "permission",
  decision: "once",
};

const reject: Reply = {
  kind: "permission",
  decision: "reject",
};

/** Wait until the turn of the session has ended. */
async function awaitIdle({ client, session }: Scene) {
  await client.experimental.session.wait({
    sessionID: session,
  });
}

/** Read what the native side reports, by its name alone. */
async function findOutcome(
  database: DatabaseFixture["database"],
  { adapter }: Scene,
  sent: Parameters<DecisionAdapter["find"]>[0],
) {
  const { found } = await database().runPromise(adapter.find(sent));

  return found;
}

/** Count the lines that the shell command has written. */
function writtenLines({ directory }: Scene) {
  const path = join(directory, effectFile);

  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).length : 0;
}

/** Read the grants that the project of the session has saved. */
async function savedGrants({ client, session }: Scene) {
  const { projectID } = await client.session.get({
    sessionID: session,
  });

  return client.permission.saved.list({
    projectID,
  });
}

/** Register the executor as a host does and bind its lifecycle to the place. */
function bindExecutor(
  options: Options & {
    /** Offer the pending decisions of the sessions. */
    readonly decisions?: true;
  },
) {
  const { directory, workspace, ...service } = options;

  return openCodeExecutor(service).implementation.bind(
    {
      directory,
      workspace,
    },
    Effect.succeed(true),
  );
}

/** Name a further operation of the same execution. */
function anotherOperation(name: string) {
  return S.decodeUnknownSync(Target)({
    ...target,
    attemptId: `ATTEMPT-${name}`,
    operationId: `OP-${name}`,
  });
}

/** Create the session of an operation and send nothing. */
function createSession(operation: Target) {
  return Effect.gen(
    /** Ask the bound executor for the session. */
    function* create() {
      const sessions = yield* Sessions;

      return yield* sessions.create(operation);
    },
  );
}

/** Read the rows that hold a session or a reservation for the operation. */
function reservations({ operationId }: Target) {
  return Effect.gen(
    /** A refusal before the reservation leaves no row. */
    function* readReservations() {
      const sql = yield* SqlClient.SqlClient;

      return yield* sql`select operation_id from tessera_opencode where operation_id=${operationId}`;
    },
  );
}

/** Record the path of every command that a transport sends. */
function recordingPosts() {
  const paths: string[] = [];

  /** Note a POST before it leaves. */
  async function transport(...args: Parameters<typeof fetch>) {
    const request = new Request(...args);

    if (request.method === "POST") {
      paths.push(new URL(request.url).pathname);
    }

    return fetch(request);
  }

  /** Copy the paths sent so far. */
  function posted() {
    return [...paths];
  }

  return {
    transport,
    posted,
  };
}

/** End the access as soon as a reply of the service carries the text of the request. */
function revocableAccess(secret: string) {
  const posts = recordingPosts();

  let watching = false;

  let revoked = false;

  /** Permit every action until the access has ended. */
  function allow() {
    return !revoked;
  }

  /** Start to watch the replies of the service. */
  function revokeOnSecret() {
    watching = true;
  }

  /** The grant ends while the reply with the text is on its way to the adapter. */
  async function transport(...args: Parameters<typeof fetch>) {
    const response = await posts.transport(...args);

    const body = await response.clone().text();

    const carriesSecret = watching && body.includes(secret);

    if (carriesSecret) {
      revoked = true;
    }

    return response;
  }

  return {
    allow,
    revokeOnSecret,
    transport,
    posted: posts.posted,
  };
}

/** Read one JSON object of a service reply without fixing its fields. */
const wireRecord = S.Record(S.String, S.Unknown);

/** Receive one JSON object of a service reply. */
type WireRecord = typeof wireRecord.Type;

/** Recognize a JSON object. */
const isWireRecord = S.is(wireRecord);

/** Apply a change to the value of a reply, whether or not the service wraps it in `data`. */
function changeValue(body: unknown, change: (value: unknown) => unknown) {
  if (!isWireRecord(body)) {
    return change(body);
  }

  if (!("data" in body)) {
    return change(body);
  }

  return {
    ...body,
    data: change(body.data),
  };
}

/** Hand the adapter a changed reply to one read, as if the service had reported it so. */
function rewritingReads(path: string, change: (value: unknown) => unknown) {
  let rewritten = 0;

  /** Change only successful reads of the path. */
  async function transport(...args: Parameters<typeof fetch>) {
    const request = new Request(...args);

    const response = await fetch(request);

    const isWatched = request.method === "GET" && new URL(request.url).pathname === path;

    const isChanged = isWatched && response.ok;

    if (!isChanged) {
      return response;
    }

    rewritten++;

    const headers = new Headers(response.headers);

    // The changed body has another length.
    headers.delete("content-length");

    return new Response(JSON.stringify(changeValue(await response.json(), change)), {
      status: response.status,
      headers,
    });
  }

  /** Count the changed replies, so a wrong path cannot pass for a refusal. */
  function rewrites() {
    return rewritten;
  }

  return {
    transport,
    rewrites,
  };
}

/** Report the session with some of its fields changed. */
function amendSession(changes: WireRecord) {
  /** Keep every other field as the service sent it. */
  function amend(session: unknown) {
    return {
      ...S.decodeUnknownSync(wireRecord)(session),
      ...changes,
    };
  }

  return amend;
}

/** List one more form beside the real one, made from it. */
function addForm(derive: (form: WireRecord) => WireRecord) {
  /** Keep the real forms in front. */
  function add(forms: unknown) {
    const [first, ...rest] = S.decodeUnknownSync(S.NonEmptyArray(wireRecord))(forms);

    return [first, ...rest, derive(first)];
  }

  return add;
}

/** Replace every text of an object with the marker, except the fields that give it its shape. */
function markTexts(source: WireRecord, marker: string, kept: readonly string[]) {
  /** Leave numbers, flags and the kept fields as they are. */
  function markEntry([key, value]: [string, unknown]) {
    const isMarked = typeof value === "string" && !kept.includes(key);

    return [key, isMarked ? marker : value];
  }

  return Object.fromEntries(Object.entries(source).map(markEntry));
}

/** Copy a form under another ID, with the marker in place of each of its texts. */
function markedForm(form: WireRecord, marker: string): WireRecord {
  const [field] = S.decodeUnknownSync(S.NonEmptyArray(wireRecord))(form.fields);

  const options = S.decodeUnknownSync(S.Array(wireRecord))(field.options);

  /** Keep the choices different from each other. */
  function markOption(option: WireRecord, index: number) {
    return markTexts(option, `${marker}-${index}`, []);
  }

  return {
    ...form,
    id: "frm_synthetic",
    title: marker,
    fields: [
      {
        ...markTexts(field, marker, ["key", "type"]),
        options: options.map(markOption),
      },
    ],
  };
}

/** Recognize the parts of a message. */
const isParts = S.is(S.Array(S.Unknown));

/** Show a part of a message as working if it is a tool call. Any other part stays. */
function unsettlePart(part: unknown) {
  if (!isWireRecord(part)) {
    return part;
  }

  if (part.type !== "tool") {
    return part;
  }

  return {
    ...part,
    state: {
      ...S.decodeUnknownSync(wireRecord)(part.state),
      status: "running",
      // JSON leaves an undefined key out, so the changed call has no error at all.
      error: undefined,
    },
  };
}

/** Change the tool calls of one message. A message without parts stays. */
function unsettleMessage(message: unknown) {
  if (!isWireRecord(message)) {
    return message;
  }

  if (!isParts(message.content)) {
    return message;
  }

  return {
    ...message,
    content: message.content.map(unsettlePart),
  };
}

/** Show a page of the history as it looks while the service has not written the end of a step. */
function unsettleCalls(messages: unknown) {
  return S.decodeUnknownSync(S.Array(S.Unknown))(messages).map(unsettleMessage);
}

/** Bind a second adapter whose history still shows every tool call of the session as working. */
async function bindLagging(database: DatabaseFixture["database"], scene: Scene) {
  const history = rewritingReads(`/api/session/${scene.session}/message`, unsettleCalls);

  const adapter = await database().runPromise(
    bindDecisions({
      ...scene.options,
      fetch: history.transport,
    }),
  );

  return {
    scene: {
      ...scene,
      adapter,
    },
    history,
  };
}

const marker = "smuggled";

/** Make a second question that Tessera can show. */
function soundForm(form: WireRecord) {
  return markedForm(form, marker);
}

/** Make a form of another kind than a question. */
function foreignKindForm(form: WireRecord) {
  return {
    ...soundForm(form),
    metadata: {
      ...S.decodeUnknownSync(wireRecord)(form.metadata),
      kind: "elicitation",
    },
  };
}

/** Make a question with two fields of one key, which `Shown` refuses. */
function repeatedKeyForm(form: WireRecord) {
  const sound = soundForm(form);

  const fields = S.decodeUnknownSync(S.Array(S.Unknown))(sound.fields);

  return {
    ...sound,
    fields: [...fields, ...fields],
  };
}

/** Make a question whose texts hold U+0000, which `Shown` refuses. */
function unstorableForm(form: WireRecord) {
  return markedForm(form, `${marker}\u0000`);
}

postgresSuite(
  "OpenCode decisions",
  /** The adapter reaches questions and permissions of a real OpenCode service. */
  function decideOverOpenCode({ database }) {
    test(
      "answer a listed question with an offered choice",
      /** The tool result holds the choice and the model is called once more. */
      async function answerQuestion() {
        await withScene(
          database,
          askQuestion,
          /** List the question, answer it and read what reached the model. */
          async function sendChoice(scene) {
            const sent = claim(scene, answerWith(offered));

            const info = await scene.client.server.info();

            await database().runPromise(scene.adapter.reply(sent));

            await awaitIdle(scene);

            expect([...scene.adapter.replies].sort()).toStrictEqual([
              "answer",
              "dismiss",
              "permission",
            ]);

            expect(scene.listed.hostOnly).toBe(0);

            expect(scene.listed.requests).toMatchObject([
              {
                source: "opencode",
                session: scene.session,
                shown: {
                  kind: "question",
                  fields: [
                    {
                      key: "q0",
                      choices: [offered, alternative],
                      freeText: true,
                      many: false,
                    },
                  ],
                },
              },
            ]);

            expect(scene.request.instance).toContain(String(info.pid));

            expect(scene.request.instance).toContain(info.version);

            expect(scene.received()).toHaveLength(2);

            expect(toolResults(scene.received().at(-1))).toContain(offered);

            expect(await findOutcome(database, scene, sent)).toBe("same");
          },
        );
      },
      60000,
    );

    test(
      "dismiss a listed question",
      /** A dismissal ends the turn, and only a sent dismissal counts as the same outcome. */
      async function dismissQuestion() {
        await withScene(
          database,
          askQuestion,
          /** Send the dismissal and compare it with each kind of claim. */
          async function sendDismissal(scene) {
            const sent = claim(scene, dismissal);

            await database().runPromise(scene.adapter.reply(sent));

            await awaitIdle(scene);

            const outcomes = [
              await findOutcome(database, scene, sent),
              await findOutcome(database, scene, claim(scene, answerWith(offered))),
              await findOutcome(database, scene, {
                request: scene.request,
              }),
            ];

            expect(outcomes).toStrictEqual(["same", "cancelled", "cancelled"]);

            expect(scene.received()).toHaveLength(1);
          },
        );
      },
      60000,
    );

    test.each([
      {
        reply: once,
        lines: 1,
      },
      {
        reply: reject,
        lines: 0,
      },
    ])(
      "decide a listed permission: $reply.decision",
      /** The decision alone says whether the command runs, and nothing is saved. */
      async function decidePermission({ reply, lines }) {
        await withScene(
          database,
          askPermission,
          /** List the permission, decide it and read its effect. */
          async function sendDecision(scene) {
            const sent = claim(scene, reply);

            const before = writtenLines(scene);

            await database().runPromise(scene.adapter.reply(sent));

            await awaitIdle(scene);

            expect(scene.listed.hostOnly).toBe(0);

            expect(scene.listed.requests).toMatchObject([
              {
                source: "opencode",
                session: scene.session,
                shown: {
                  kind: "permission",
                  action: "shell",
                  resources: [shellInput.command],
                  input: JSON.stringify(shellInput),
                },
              },
            ]);

            expect([before, writtenLines(scene)]).toStrictEqual([0, lines]);

            expect(await findOutcome(database, scene, sent)).toBe("same");

            expect(await savedGrants(scene)).toStrictEqual([]);
          },
        );
      },
      60000,
    );

    test(
      "leave a question that another client answered first",
      /** The first reply wins, so ours changes nothing. */
      async function loseToAnotherAnswer() {
        await withScene(
          database,
          askQuestion,
          /** Answer through the second client before the adapter replies. */
          async function answerNatively(scene) {
            await scene.client.session.form.reply({
              sessionID: scene.session,
              formID: scene.request.request,
              answer: {
                q0: alternative,
              },
            });

            await awaitIdle(scene);

            const sent = claim(scene, answerWith(offered));

            const before = await findOutcome(database, scene, sent);

            await database().runPromise(Effect.exit(scene.adapter.reply(sent)));

            expect([before, await findOutcome(database, scene, sent)]).toStrictEqual([
              "other",
              "other",
            ]);

            expect(scene.received()).toHaveLength(2);

            expect(toolResults(scene.received().at(-1))).toContain(alternative);

            expect(toolResults(scene.received().at(-1))).not.toContain(offered);
          },
        );
      },
      60000,
    );

    test(
      "leave a permission that another client decided first",
      /** A command that already ran stays run, whatever we send afterwards. */
      async function loseToAnotherDecision() {
        await withScene(
          database,
          askPermission,
          /** Permit through the second client before the adapter rejects. */
          async function permitNatively(scene) {
            await scene.client.permission.reply({
              sessionID: scene.session,
              requestID: scene.request.request,
              decision: "once",
            });

            await awaitIdle(scene);

            const sent = claim(scene, reject);

            const before = await findOutcome(database, scene, sent);

            await database().runPromise(Effect.exit(scene.adapter.reply(sent)));

            expect([before, await findOutcome(database, scene, sent)]).toStrictEqual([
              "other",
              "other",
            ]);

            expect(writtenLines(scene)).toBe(1);
          },
        );
      },
      60000,
    );

    test(
      "keep a question open after a follow-up prompt",
      /** Text in the session is not an answer, also when it names a choice. */
      async function queueFollowUp() {
        await withScene(
          database,
          askQuestion,
          /** Prompt the waiting session through the second client. */
          async function promptWhileWaiting(scene) {
            await scene.client.session.prompt({
              sessionID: scene.session,
              text: offered,
            });

            const listed = await database().runPromise(scene.adapter.list);

            const found = await findOutcome(database, scene, {
              request: scene.request,
            });

            expect(listed).toStrictEqual(scene.listed);

            expect(found).toBe("open");

            expect(scene.received()).toHaveLength(1);
          },
        );
      },
      60000,
    );

    test.each([
      {
        name: "question",
        plan: askQuestion,
        reply: answerWith(offered),
        lines: 0,
      },
      {
        name: "permission",
        plan: askPermission,
        reply: once,
        lines: 1,
      },
    ])(
      "prove a $name reply whose answer was lost",
      /** The failure says nothing about the effect. Only the lookup does. */
      async function proveLostReply({ plan, reply, lines }) {
        const lossy = losingReplies(fetch);

        await withScene(
          database,
          {
            ...plan,
            transport: lossy.transport,
          },
          /** Send the reply once over the losing transport, then look it up. */
          async function sendIntoLoss(scene) {
            const sent = claim(scene, reply);

            const result = await database().runPromise(Effect.result(scene.adapter.reply(sent)));

            await awaitIdle(scene);

            expect(result).toMatchObject({
              _tag: "Failure",
              failure: {
                _tag: "RuntimeFailure",
              },
            });

            expect(lossy.losses()).toBe(1);

            expect(await findOutcome(database, scene, sent)).toBe("same");

            expect(writtenLines(scene)).toBe(lines);

            expect(scene.received()).toHaveLength(2);
          },
        );
      },
      60000,
    );

    test(
      "prove nothing while the history does not show a refusal yet",
      /** A running call can be a refused one, so it never confirms a claimed permit. */
      async function hideRefusal() {
        await withScene(
          database,
          askPermission,
          /** Refuse through the second client, then look through both histories. */
          async function rejectNatively(scene) {
            await scene.client.permission.reply({
              sessionID: scene.session,
              requestID: scene.request.request,
              decision: "reject",
            });

            await awaitIdle(scene);

            const lagging = await bindLagging(database, scene);

            const sent = claim(scene, once);

            const outcomes = {
              lagging: await findOutcome(database, lagging.scene, sent),
              unclaimed: await findOutcome(database, lagging.scene, {
                request: scene.request,
              }),
              current: await findOutcome(database, scene, sent),
            };

            expect(lagging.history.rewrites()).toBeGreaterThan(0);

            expect(outcomes).toStrictEqual({
              lagging: "unknown",
              // Only a call that is still found and shown as running gives this.
              unclaimed: "other",
              current: "other",
            });

            expect(writtenLines(scene)).toBe(0);
          },
        );
      },
      60000,
    );

    test(
      "prove a taken permission reply while the history shows the call as working",
      /** OpenCode took this reply, which proves nothing about any other claim. */
      async function proveTakenReply() {
        await withScene(
          database,
          askPermission,
          /** Permit through an adapter whose history lags behind. */
          async function permitWithLag(scene) {
            const lagging = await bindLagging(database, scene);

            const sent = claim(scene, once);

            await database().runPromise(lagging.scene.adapter.reply(sent));

            await awaitIdle(scene);

            const outcomes = {
              sent: await findOutcome(database, lagging.scene, sent),
              another: await findOutcome(database, lagging.scene, claim(scene, once)),
              unclaimed: await findOutcome(database, lagging.scene, {
                request: scene.request,
              }),
            };

            expect(lagging.history.rewrites()).toBeGreaterThan(0);

            expect(outcomes).toStrictEqual({
              sent: "same",
              another: "unknown",
              unclaimed: "other",
            });

            expect(writtenLines(scene)).toBe(1);
          },
        );
      },
      60000,
    );

    test(
      "prove a refusal that carried a message",
      /** The turn goes on, and the error of the call names the refusal. */
      async function proveMessageRefusal() {
        await withScene(
          database,
          askPermission,
          /** Refuse with a message through the second client and compare both claims. */
          async function rejectWithMessage(scene) {
            await scene.client.permission.reply({
              sessionID: scene.session,
              requestID: scene.request.request,
              decision: "reject",
              message: "Use another command",
            });

            await awaitIdle(scene);

            const outcomes = [
              await findOutcome(database, scene, claim(scene, once)),
              await findOutcome(database, scene, claim(scene, reject)),
            ];

            expect(outcomes).toStrictEqual(["other", "same"]);

            expect(scene.received()).toHaveLength(2);

            expect(writtenLines(scene)).toBe(0);
          },
        );
      },
      60000,
    );

    test.each([
      {
        name: "question",
        plan: askQuestion,
        reply: answerWith(offered),
        claimedOutcomes: ["gone"],
      },
      {
        name: "permission",
        plan: askPermission,
        reply: once,
        // The killed tool call stays `running`, which proves nothing on a new instance.
        claimedOutcomes: ["gone", "unknown"],
      },
    ])(
      "report an open $name as gone after the service restarts",
      /** The wait lived in the memory of the killed process. */
      async function loseWaitAtRestart({ plan, reply, claimedOutcomes }) {
        const service = restartableService();

        await withScene(
          database,
          {
            ...plan,
            serve: service.serve,
          },
          /** Restart the service under the open request and ask about it. */
          async function restartWhileOpen(scene) {
            await service.restart();

            const listed = await database().runPromise(scene.adapter.list);

            const unanswered = await database().runPromise(
              scene.adapter.find({
                request: scene.request,
              }),
            );

            const claimed = await findOutcome(database, scene, claim(scene, reply));

            expect(listed).toStrictEqual({
              requests: [],
              hostOnly: 0,
            });

            expect(unanswered).toStrictEqual({
              found: "gone",
              sameInstance: false,
            });

            expect(claimedOutcomes).toContain(claimed);

            expect(writtenLines(scene)).toBe(0);

            expect(scene.received()).toHaveLength(1);
          },
        );
      },
      60000,
    );

    test(
      "refuse a new session while the project holds a saved grant",
      /** A saved grant would let a native tool run without asking. */
      async function refuseSavedGrant() {
        await withScene(
          database,
          askPermission,
          /** Create sessions before and after another client saves a grant. */
          async function saveGrantNatively(scene) {
            const posts = recordingPosts();

            const controlled = bindExecutor({
              ...scene.options,
              decisions: true,
              fetch: posts.transport,
            });

            const without = await database().runPromise(
              createSession(anotherOperation("two")).pipe(Effect.provide(controlled)),
            );

            await scene.client.permission.reply({
              sessionID: scene.session,
              requestID: scene.request.request,
              decision: "always",
            });

            await awaitIdle(scene);

            const grants = await savedGrants(scene);

            const postedBefore = posts.posted();

            const refused = await database().runPromise(
              Effect.result(
                promptOperation(anotherOperation("three")).pipe(Effect.provide(controlled)),
              ),
            );

            const postedByRefusal = posts.posted().slice(postedBefore.length);

            const reserved = await database().runPromise(reservations(anotherOperation("three")));

            const unchanged = await database().runPromise(
              createSession(anotherOperation("four")).pipe(
                Effect.provide(bindExecutor(scene.options)),
              ),
            );

            expect(without).toStrictEqual(expect.any(String));

            expect(grants.length).toBeGreaterThan(0);

            expect(refused).toMatchObject({
              _tag: "Failure",
              failure: {
                _tag: "RuntimeFailure",
              },
            });

            expect(postedByRefusal).toStrictEqual([]);

            expect(reserved).toStrictEqual([]);

            expect(scene.received()).toHaveLength(2);

            expect(unchanged).toStrictEqual(expect.any(String));
          },
        );
      },
      60000,
    );

    test.each([
      {
        name: "question",
        plan: askQuestion,
        reply: answerWith(offered),
        secret: offered,
      },
      {
        name: "permission",
        plan: askPermission,
        reply: once,
        secret: effectFile,
      },
    ])(
      "deny a $name once the access has ended",
      /** Nothing of the request leaves the adapter, and nothing reaches the service. */
      async function endAccess({ plan, reply, secret }) {
        await withScene(
          database,
          plan,
          /** End the access while the request is read, then reply without access. */
          async function revokeAccess(scene) {
            const access = revocableAccess(secret);

            const adapter = await database().runPromise(
              bindDecisions({
                ...scene.options,
                allow: access.allow,
                fetch: access.transport,
              }),
            );

            access.revokeOnSecret();

            const listed = await database().runPromise(Effect.result(adapter.list));

            const replied = await database().runPromise(
              Effect.result(adapter.reply(claim(scene, reply))),
            );

            const after = await findOutcome(database, scene, {
              request: scene.request,
            });

            const denial = {
              _tag: "Failure",
              failure: {
                _tag: "RuntimeFailure",
                reason: "Denied",
              },
            };

            expect(listed).toMatchObject(denial);

            expect(replied).toMatchObject(denial);

            expect(JSON.stringify([listed, replied])).not.toContain(secret);

            expect(access.posted()).toStrictEqual([]);

            expect(after).toBe("open");

            expect(writtenLines(scene)).toBe(0);

            expect(scene.received()).toHaveLength(1);
          },
        );
      },
      60000,
    );

    test.each([
      {
        name: "forked",
        changes: {
          fork: {
            sessionID: "ses_origin",
          },
        },
      },
      {
        name: "moved",
        changes: {
          location: {
            directory: "/moved",
          },
        },
      },
      {
        name: "reverted",
        changes: {
          revert: {
            messageID: "msg_reverted",
          },
        },
      },
    ])(
      "give no request of a $name session",
      /** The session is no longer the one that Tessera created. */
      async function refuseChangedSession({ changes }) {
        await withScene(
          database,
          askQuestion,
          /** Read the list over a service that reports the session as changed. */
          async function listChanged(scene) {
            const path = `/api/session/${scene.session}`;

            const harmless = rewritingReads(
              path,
              amendSession({
                title: "Renamed",
              }),
            );

            const changed = rewritingReads(path, amendSession(changes));

            const control = await database().runPromise(
              bindDecisions({
                ...scene.options,
                fetch: harmless.transport,
              }),
            );

            const adapter = await database().runPromise(
              bindDecisions({
                ...scene.options,
                fetch: changed.transport,
              }),
            );

            const unchanged = await database().runPromise(control.list);

            const listed = await database().runPromise(Effect.result(adapter.list));

            expect(harmless.rewrites()).toBeGreaterThan(0);

            expect(unchanged).toStrictEqual(scene.listed);

            expect(changed.rewrites()).toBeGreaterThan(0);

            expect(listed).toMatchObject({
              _tag: "Failure",
              failure: {
                _tag: "RuntimeFailure",
              },
            });
          },
        );
      },
      60000,
    );

    test.each([
      {
        name: "a form that is no question",
        derive: foreignKindForm,
      },
      {
        name: "a question with a repeated key",
        derive: repeatedKeyForm,
      },
      {
        name: "a question with U+0000",
        derive: unstorableForm,
      },
    ])(
      "count $name as host only and keep its text",
      /** The host shows it. Tessera only says that it is there. */
      async function leaveToHost({ derive }) {
        await withScene(
          database,
          askQuestion,
          /** List the real question beside a second form, first a sound one. */
          async function listBesideAnother(scene) {
            const path = `/api/session/${scene.session}/form`;

            const sound = rewritingReads(path, addForm(soundForm));

            const refused = rewritingReads(path, addForm(derive));

            const control = await database().runPromise(
              bindDecisions({
                ...scene.options,
                fetch: sound.transport,
              }),
            );

            const adapter = await database().runPromise(
              bindDecisions({
                ...scene.options,
                fetch: refused.transport,
              }),
            );

            const both = await database().runPromise(control.list);

            const listed = await database().runPromise(adapter.list);

            expect(both.requests).toHaveLength(2);

            expect(both.hostOnly).toBe(0);

            expect(JSON.stringify(both)).toContain(marker);

            expect(refused.rewrites()).toBeGreaterThan(0);

            expect(listed).toStrictEqual({
              requests: scene.listed.requests,
              hostOnly: 1,
            });

            expect(JSON.stringify(listed)).not.toContain(marker);
          },
        );
      },
      60000,
    );
  },
);

/** Settings of a service that registration never contacts. */
const registered = serviceOptions("http://127.0.0.1:4096", "/workspace", {}, fetch);

/** Register an executor as a host does, before any place is known. */
function register(
  extra: Pick<Options, "restricted"> & {
    /** Offer the pending decisions of the sessions. */
    readonly decisions?: true;
  } = {},
) {
  return openCodeExecutor({
    ...Struct.omit(registered, ["directory", "workspace"]),
    ...extra,
  });
}

test(
  "keep the identity of an executor without the decisions option",
  /** Saved bindings hold a digest of the identity, so only the option may change it. */
  function identifyWithoutOption() {
    const plain = register();

    const offering = register({
      decisions: true,
    });

    const { directory, workspace } = registered;

    expect(plain.identity()).toStrictEqual([registered.baseUrl, "probe", "fixture"]);

    expect(
      plain.identity({
        directory,
        workspace,
      }),
    ).toStrictEqual([registered.baseUrl, directory, workspace, "probe", "fixture"]);

    expect(plain.implementation.decisions).toBeUndefined();

    expect(offering.identity()).not.toStrictEqual(plain.identity());

    expect(offering.implementation.decisions).toStrictEqual(expect.any(Function));
  },
);

test(
  "offer no decisions for a restricted stage",
  /** Such a stage answers its own permission requests by policy. */
  function withholdFromRestrictedStage() {
    const open = register({
      decisions: true,
    });

    const restricted = register({
      decisions: true,
      restricted: {
        restriction: {
          stage: target.stageId,
          optional: [],
        },
        agent: "reviewer",
        tools: ["read"],
        skills: [],
        servers: [],
        instructions: [],
        warming: false,
        settingsDigest: sha256("compiled settings"),
      },
    });

    expect(open.implementation.decisions).toStrictEqual(expect.any(Function));

    expect(restricted.implementation.decisions).toBeUndefined();
  },
);
