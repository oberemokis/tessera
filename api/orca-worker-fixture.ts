import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Effect, Queue, Schema as S } from "effect";
import { type OrcaInstallation, OrcaWorker } from "../runtime/orca-work.ts";
import { WorkObservation } from "../runtime/work.ts";
import { stop } from "./local-fixture.ts";
import {
  openTerminal,
  orca,
  quote,
  replyLines,
  type Runtime,
  scriptCommand,
  temporary,
} from "./orca-fixture.ts";

/** A worker whose agent the test controls. */
export type ControlledWorker = {
  /** Supply the identities from the first answer of Orca about the dispatch. */
  readonly identities: OrcaWorker;

  /** Let the agent report the end of its task through the command line of Orca. */
  readonly report: (
    outcome: /** The task ended as intended. */
      | "succeeded"
      /** The task could not be done. */
      | "failed",
  ) => Effect.Effect<void>;

  /** Let the agent ask its coordinator with fixed choices, and return the ID of the question. */
  readonly ask: (question: string, choices: readonly string[]) => Effect.Effect<string>;

  /** Let the agent read the answer to its question. A question without an answer is a defect. */
  readonly receive: (questionId: string) => Effect.Effect<string>;

  /** Let the agent report to its coordinator that it is blocked, and return the ID of the message. */
  readonly escalate: (text: string) => Effect.Effect<string>;

  /** Tell whether the process of the agent still runs. */
  readonly isRunning: () => boolean;

  /** Wait until the process of the agent has ended. */
  readonly ended: Effect.Effect<void>;
};

/** An isolated Orca whose only agent belongs to the test. */
export type SupervisedOrca = {
  /** Supply what the command line needs to reach this Orca. */
  readonly installation: OrcaInstallation;

  /** Identify the terminal that starts the workers and answers their questions. */
  readonly coordinator: string;

  /** Create one task and start one worker for it in the repository. */
  readonly startWorker: (spec: string) => Effect.Effect<ControlledWorker>;

  /** Reply to a message of a worker from the terminal of the coordinator. */
  readonly reply: (messageId: string, text: string) => Effect.Effect<void>;

  /** Count how often Orca has started the agent. */
  readonly launches: () => number;

  /** List the dispatch IDs of all workers of the run. */
  readonly workers: () => Effect.Effect<readonly string[]>;

  /** List the handles of all open terminals. */
  readonly terminals: () => Effect.Effect<readonly string[]>;

  /** Observe a worker from a process in a further terminal, which starts no worker. */
  readonly attach: (worker: OrcaWorker) => Effect.Effect<WorkObservation>;
};

/** Receive how the agent says that its task ended. */
type Outcome = Parameters<ControlledWorker["report"]>[0];

/** Receive confirmation that a command of Orca succeeded. */
const done = S.Struct({
  /** Orca sets this to true only for a successful command. */
  ok: S.Literal(true),
});

/**
 * Build the schema of one successful answer. Further fields pass, because Orca adds some.
 * @param result Schema of the fields that this fixture uses.
 * @returns A schema that refuses the answer of a failed command.
 */
function answerWith<A>(result: S.Codec<A>) {
  return S.Struct({
    /** Orca must confirm that the command succeeded. */
    ...done.fields,

    /** Receive the used fields. */
    result,
  });
}

/** Receive the terminal of the coordinator. */
const terminalCreated = answerWith(
  S.Struct({
    /** Receive the new terminal. */
    terminal: S.Struct({
      /** Receive the handle that closes the terminal later. */
      handle: S.NonEmptyString,
    }),
  }),
);

/** Receive every open terminal. */
const terminalsListed = answerWith(
  S.Struct({
    /** Receive the terminals in the order of Orca. */
    terminals: S.Array(
      S.Struct({
        /** Receive the handle of one terminal. */
        handle: S.NonEmptyString,
      }),
    ),
  }),
);

/** Receive the run that holds the tasks of the test. */
const runCreated = answerWith(
  S.Struct({
    /** Identify the run. */
    runId: S.NonEmptyString,
  }),
);

/** Receive the task of one worker. */
const taskCreated = answerWith(
  S.Struct({
    /** Identify the task. */
    taskId: S.NonEmptyString,
  }),
);

/** Receive the dispatch of one started worker. */
const workerStarted = answerWith(
  S.Struct({
    /** Identify this one attempt at the task. */
    dispatchId: S.NonEmptyString,
  }),
);

/** Receive every identity of one dispatch. */
const workerShown = answerWith(OrcaWorker);

/** Receive every worker of the run. */
const workersListed = answerWith(
  S.Struct({
    /** Receive the workers in the order of Orca. */
    workers: S.Array(
      S.Struct({
        /** Identify the dispatch of one worker. */
        dispatchId: S.NonEmptyString,
      }),
    ),
  }),
);

/** Receive the answer of the agent about a command that ended well. */
const commandRun = S.decodeUnknownSync(
  S.fromJsonString(
    S.Struct({
      /** A failed command can still write a whole answer, so only 0 passes. */
      exitCode: S.Literal(0),

      /** Receive everything that the command wrote to its standard output. */
      stdout: S.String,
    }),
  ),
);

/** Receive the answer of Orca to the report of an agent. */
const reportSent = S.decodeUnknownSync(
  S.fromJsonString(
    answerWith(
      S.Struct({
        /** Receive what became of the task. */
        lifecycle: S.String,
      }),
    ),
  ),
);

/** Receive the new question of an agent. */
const questionAsked = S.fromJsonString(
  answerWith(
    S.Struct({
      /** Identify the question. */
      messageId: S.NonEmptyString,
    }),
  ),
);

/** Receive the answer to a question of an agent. */
const questionAnswered = S.fromJsonString(
  answerWith(
    S.Struct({
      /** Receive the text exactly as it was sent. An open question has null here and is refused. */
      answer: S.String,
    }),
  ),
);

/** Receive the message that Orca stored for the other side. */
const messageStored = answerWith(
  S.Struct({
    /** Describe the stored message. */
    message: S.Struct({
      /** Identify the message. */
      id: S.NonEmptyString,
    }),
  }),
);

/** Receive the observation of a client in another terminal. */
const observed = S.decodeUnknownSync(S.fromJsonString(WorkObservation));

/** Name what must become of a task after each report. */
const lifecycles = {
  /** Orca completes a task that ended as intended. */
  succeeded: "completed",

  /** Orca fails a task that could not be done. */
  failed: "failed",
};

/** Turn a failed command into a defect that names it. The original error could quote the answer. */
function requireAnswer<A, E>(answer: Effect.Effect<A, E>, name: string) {
  /** Name the command and nothing else. */
  function commandFailure() {
    return Error("Orca " + name + " failed");
  }

  return answer.pipe(Effect.mapError(commandFailure), Effect.orDie);
}

/** Run one orchestration command of the isolated Orca. */
function orchestrate<A>(
  runtime: Runtime,
  schema: S.ConstraintDecoder<A>,
  name: string,
  ...options: string[]
) {
  const local = ["--environment", "local"];

  return requireAnswer(runtime.command(schema, "orchestration", name, ...options, ...local), name);
}

/** Write the only agent that Orca can find and return the search path that leads to it. */
function writeAgent(directory: string, socketPath: string) {
  return Effect.sync(
    /** Write a stand-in for Copilot that ignores its arguments. */
    function writeStandIn() {
      const bin = join(directory, "bin");

      mkdirSync(bin, {
        mode: 0o700,
      });

      const script = "#!/bin/sh\nexec " + scriptCommand("orca-worker.ts", socketPath) + "\n";

      writeFileSync(join(bin, "copilot"), script, {
        mode: 0o700,
      });

      // The search path of the test could lead to a real agent.
      return [bin, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
    },
  );
}

/** Give the login shells of Orca the same search path, before the first terminal opens. */
function writeProfile(home: string, searchPath: string) {
  return Effect.sync(
    /** Write the file that a login shell reads after the settings of the system. */
    function writeLoginProfile() {
      // macOS puts its own directories first in a login shell. They could hold a real agent.
      const profile = "PATH=" + quote(searchPath) + "\nexport PATH\n";

      writeFileSync(join(home, ".profile"), profile, {
        mode: 0o600,
      });
    },
  );
}

/** Open the terminal that starts the workers, for the lifetime of the scope. */
const openCoordinator = Effect.fn(function* (runtime: Runtime, repository: string) {
  const { result } = yield* Effect.acquireRelease(
    requireAnswer(
      runtime.command(
        terminalCreated,
        "terminal",
        "create",
        "--worktree",
        "path:" + repository,
        "--command",
        "/bin/sh",
      ),
      "terminal create",
    ),

    /** Close the terminal by its handle. */
    function closeCoordinator({ result: { terminal } }) {
      return requireAnswer(
        runtime.command(done, "terminal", "close", "--terminal", terminal.handle),
        "terminal close",
      );
    },
  );

  return result.terminal.handle;
});

/** Follow one connected agent. Its connection closes when its process ends. */
function followAgent(socket: Socket) {
  const end = Promise.withResolvers<void>();

  let running = true;

  /** Survive the reset by a killed agent. The close event that follows reports its end. */
  function ignoreReset() {
    return undefined;
  }

  /** Remember the end of the agent and tell everyone who waits for it. */
  function recordEnd() {
    running = false;

    end.resolve();
  }

  socket.on("error", ignoreReset).once("close", recordEnd);

  // An unread socket would not report its end, so the reading starts at once and never pauses.
  const lines = createInterface({
    input: socket,
  })[Symbol.asyncIterator]();

  /** Tell whether the connection is still open. */
  function isRunning() {
    return running;
  }

  /** Wait for the end of the connection. */
  function awaitEnd() {
    return end.promise;
  }

  return {
    socket,
    lines,
    isRunning,
    ended: Effect.promise(awaitEnd),
  };
}

/** One agent that Orca has started and that the test controls through its connection. */
type Agent = ReturnType<typeof followAgent>;

/** Start a server at a private socket and hand over each connection. */
async function openServer(path: string, accept: (socket: Socket) => void) {
  const server = createServer(accept);

  server.listen(path);

  await once(server, "listening");

  return server;
}

/** Accept every agent that Orca starts and end them all with the scope. */
const listenForAgents = Effect.fn(function* (path: string) {
  const agents: Agent[] = [];

  const arrivals = yield* Queue.unbounded<Agent>();

  /** Keep the connection for the cleanup and announce the agent. */
  function acceptAgent(socket: Socket) {
    const agent = followAgent(socket);

    agents.push(agent);

    Effect.runSync(Queue.offer(arrivals, agent));
  }

  /** End every agent by closing its connection, then stop listening. */
  function endAgents(server: Server) {
    for (const { socket } of agents) {
      socket.destroy();
    }

    return stop(server);
  }

  yield* Effect.acquireRelease(
    Effect.promise(
      /** Start listening before any agent can start. */
      function openAgentListener() {
        return openServer(path, acceptAgent);
      },
    ),

    /** Wait until every connection is closed. */
    function closeAgentListener(server) {
      return Effect.promise(
        /** End the agents at the end of the scope. */
        function awaitClosure() {
          return endAgents(server);
        },
      );
    },
  );

  /** Count every connection so far, including those of ended agents. */
  function countLaunches() {
    return agents.length;
  }

  return {
    countLaunches,

    /** Wait for the next agent. A start without one means that Orca started something else. */
    next: requireAnswer(Queue.take(arrivals).pipe(Effect.timeout(12000)), "worker-start"),
  };
});

/** Write the arguments of the report that an agent sends about its own task. */
function reportArguments({ terminal, taskId, dispatchId }: OrcaWorker, outcome: Outcome) {
  return [
    "orchestration",
    "send",
    "--from",
    terminal,
    "--type",
    "worker_done",
    "--subject",
    outcome,
    "--body",
    "Did it. Found it. Nothing left.",
    "--task-id",
    taskId,
    "--dispatch-id",
    dispatchId,
    "--outcome",
    outcome,
    "--json",
  ];
}

/** Let the agent run one command of Orca and return its output, or throw if it did not end well. */
async function runInAgent({ socket, lines }: Agent, binary: string, args: readonly string[]) {
  const command = {
    binary,
    args,
  };

  socket.write(JSON.stringify(command) + "\n");

  const next = await lines.next();
  if (next.done) {
    throw Error("Orca agent disconnected");
  }

  return commandRun(next.value).stdout;
}

/** Report the end of a task from the terminal of its agent and require that Orca accepts it. */
function sendReport(agent: Agent, binary: string, worker: OrcaWorker, outcome: Outcome) {
  /** Send the report and compare what became of the task. */
  async function exchangeReport() {
    const stdout = await runInAgent(agent, binary, reportArguments(worker, outcome));

    const { result } = reportSent(stdout);

    if (result.lifecycle !== lifecycles[outcome]) {
      throw Error("Orca recorded another outcome");
    }
  }

  return requireAnswer(Effect.tryPromise(exchangeReport).pipe(Effect.timeout(20000)), "send");
}

/** Run one command of an agent about a question, so that Orca names the agent as the sender. */
function exchangeQuestion<A>(
  agent: Agent,
  binary: string,
  { terminal }: OrcaWorker,
  schema: S.ConstraintDecoder<A>,
  options: readonly string[],
) {
  /** Send the command from the terminal of the agent and read what Orca says. */
  async function runAsk() {
    const args = ["orchestration", "ask", ...options, "--from", terminal, "--full", "--json"];

    return S.decodeUnknownSync(schema)(await runInAgent(agent, binary, args));
  }

  return requireAnswer(Effect.tryPromise(runAsk).pipe(Effect.timeout(20000)), "ask");
}

/** Send an escalation from the terminal of the agent and return the ID of the message. */
function sendEscalation(
  agent: Agent,
  binary: string,
  { terminal, taskId, dispatchId }: OrcaWorker,
  text: string,
) {
  /** Name the task and the dispatch, so that Orca files the message under this worker. */
  async function runSend() {
    const args = [
      "orchestration",
      "send",
      "--from",
      terminal,
      "--type",
      "escalation",
      "--subject",
      "blocked",
      "--body",
      text,
      "--task-id",
      taskId,
      "--dispatch-id",
      dispatchId,
      "--full",
      "--json",
    ];

    const stdout = await runInAgent(agent, binary, args);

    return S.decodeUnknownSync(S.fromJsonString(messageStored))(stdout).result.message.id;
  }

  return requireAnswer(Effect.tryPromise(runSend).pipe(Effect.timeout(20000)), "send");
}

/** Everything that the start of a worker needs. */
type Supervision = {
  /** Supply the isolated Orca. */
  readonly runtime: Runtime;

  /** Supply the root of the repository in which the workers run. */
  readonly repository: string;

  /** Supply the terminal that starts the workers. */
  readonly coordinator: string;

  /** Supply the run that holds their tasks. */
  readonly runId: string;

  /** Supply the agents that Orca starts. */
  readonly agents: Effect.Success<ReturnType<typeof listenForAgents>>;
};

/** Start one worker for a new task. The next agent belongs to it, so starts must not overlap. */
const launchWorker = Effect.fn(function* (supervision: Supervision, spec: string) {
  const { runtime, repository, coordinator, runId, agents } = supervision;

  const task = yield* orchestrate(
    runtime,
    taskCreated,
    "task-create",
    "--spec",
    spec,
    "--run",
    runId,
    "--from",
    coordinator,
  );

  const dispatch = yield* orchestrate(
    runtime,
    workerStarted,
    "worker-start",
    "--task",
    task.result.taskId,
    "--agent",
    "copilot",
    "--worktree",
    "path:" + repository,
    "--run",
    runId,
    "--timeout-ms",
    "30000",
    "--from",
    coordinator,
    "--full",
  );

  const agent = yield* agents.next;

  const { result: identities } = yield* orchestrate(
    runtime,
    workerShown,
    "worker-show",
    "--dispatch",
    dispatch.result.dispatchId,
  );

  /** Send the report of this agent about its own task. */
  function report(outcome: Outcome) {
    return sendReport(agent, runtime.binary, identities, outcome);
  }

  /** Exchange one command of this agent about a question. */
  function exchange<A>(schema: S.ConstraintDecoder<A>, ...options: string[]) {
    return exchangeQuestion(agent, runtime.binary, identities, schema, options);
  }

  /** Send the question and end the turn without waiting for the answer. */
  const ask = Effect.fn(function* (question: string, choices: readonly string[]) {
    const { result } = yield* exchange(
      questionAsked,
      "--question",
      question,
      "--options",
      choices.join(","),
    );

    return result.messageId;
  });

  /** Take the saved question up again. The wait is short, because the answer is already there. */
  const receive = Effect.fn(function* (questionId: string) {
    const { result } = yield* exchange(
      questionAnswered,
      "--resume",
      questionId,
      "--wait",
      "--timeout-ms",
      "2000",
    );

    return result.answer;
  });

  /** Report that the work is blocked. Orca holds nothing back for such a message. */
  function escalate(text: string) {
    return sendEscalation(agent, runtime.binary, identities, text);
  }

  const worker: ControlledWorker = {
    identities,
    report,
    ask,
    receive,
    escalate,
    isRunning: agent.isRunning,
    ended: agent.ended,
  };

  return worker;
});

/** List the dispatch IDs of all workers of one run. */
function listWorkers(runtime: Runtime, runId: string) {
  /** Read the dispatch ID of one worker. */
  function dispatchOf({ dispatchId }: Pick<OrcaWorker, "dispatchId">) {
    return dispatchId;
  }

  /** Read the dispatch ID of every worker. */
  function dispatchesOf({ result }: typeof workersListed.Type) {
    return result.workers.map(dispatchOf);
  }

  const answer = orchestrate(runtime, workersListed, "worker-list", "--run", runId);

  return answer.pipe(Effect.map(dispatchesOf));
}

/** List the handles of all open terminals. */
function listTerminals(runtime: Runtime) {
  /** Read the handle of one terminal. */
  function handleOf({ handle }: (typeof terminalsListed.Type)["result"]["terminals"][number]) {
    return handle;
  }

  /** Read the handle of every terminal. */
  function handlesOf({ result }: typeof terminalsListed.Type) {
    return result.terminals.map(handleOf);
  }

  const answer = requireAnswer(
    runtime.command(terminalsListed, "terminal", "list"),
    "terminal list",
  );

  return answer.pipe(Effect.map(handlesOf));
}

/** Send the installation and the worker to a client and decode its one observation. */
async function requestObservation(
  socket: Socket,
  installation: OrcaInstallation,
  worker: OrcaWorker,
) {
  const lines = replyLines(socket);

  const subject = {
    installation,
    worker,
  };

  socket.write(JSON.stringify(subject) + "\n");

  const next = await lines.next();
  if (next.done) {
    throw Error("Attached client disconnected");
  }

  return observed(next.value);
}

/** Let a client in a further terminal observe one worker, then close that terminal. */
function observeFromTerminal(
  { runtime, repository }: Supervision,
  installation: OrcaInstallation,
  worker: OrcaWorker,
) {
  /** Give the client the saved identities and nothing else about the worker. */
  function* openClient() {
    const socket = yield* openTerminal(runtime, repository, "orca-attach.ts");

    return yield* Effect.promise(
      /** Exchange the identities for the observation. */
      function awaitObservation() {
        return requestObservation(socket, installation, worker);
      },
    );
  }

  return Effect.gen(openClient).pipe(Effect.scoped, Effect.orDie);
}

/**
 * Start an isolated Orca for one disposable repository, for the lifetime of the scope.
 * @param repository Root of the repository in which the workers run.
 * @returns Controls over its workers. An unexpected answer of Orca is a defect.
 */
export const supervisedOrca = Effect.fn(function* (repository: string) {
  const { directory } = yield* temporary;

  const socketPath = join(directory, "io");

  const searchPath = yield* writeAgent(directory, socketPath);

  const runtime = yield* orca(repository, searchPath).pipe(Effect.orDie);

  yield* writeProfile(runtime.home, searchPath);

  const coordinator = yield* openCoordinator(runtime, repository);

  // The scope releases in reverse order, so the agents end before the terminals and Orca.
  const agents = yield* listenForAgents(socketPath);

  const { result } = yield* orchestrate(
    runtime,
    runCreated,
    "run-create",
    "--objective",
    "probe",
    "--from",
    coordinator,
  );

  const installation: OrcaInstallation = {
    binary: runtime.binary,
    home: runtime.home,
    path: searchPath,
    userData: runtime.profile,
  };

  const supervision: Supervision = {
    runtime,
    repository,
    coordinator,
    runId: result.runId,
    agents,
  };

  /** Start one worker after the previous one is ready. */
  function startWorker(spec: string) {
    return launchWorker(supervision, spec);
  }

  /** Send the text as the coordinator. */
  const reply = Effect.fn(function* (messageId: string, text: string) {
    yield* orchestrate(
      runtime,
      messageStored,
      "reply",
      "--id",
      messageId,
      "--body",
      text,
      "--from",
      coordinator,
      "--full",
    );
  });

  /** Ask Orca for the workers of this run. */
  function workers() {
    return listWorkers(runtime, supervision.runId);
  }

  /** Ask Orca for its terminals. */
  function terminals() {
    return listTerminals(runtime);
  }

  /** Observe a worker through a client that knows only its identities. */
  function attach(worker: OrcaWorker) {
    return observeFromTerminal(supervision, installation, worker);
  }

  const supervisor: SupervisedOrca = {
    installation,
    coordinator,
    startWorker,
    reply,
    launches: agents.countLaunches,
    workers,
    terminals,
    attach,
  };

  return supervisor;
});
