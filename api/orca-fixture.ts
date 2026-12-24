import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { Effect, Redacted, Schedule, Schema as S } from "effect";
import { launchArguments } from "../launch.ts";
import { attachedService } from "../runtime/restricted-fixture.ts";
import type { OutputType } from "../runtime/native-output.ts";
import { type Connection, stopChild } from "./cli-fixture.ts";
import { fixture, stop } from "./local-fixture.ts";

const execute = promisify(execFile);

/** Receive confirmation that the Orca command succeeded. */
const ok = S.Struct({
  /** Orca must set the success flag to true. */
  ok: S.Literal(true),
});

/** Receive a successful status reply confirming that the Orca runtime is reachable. */
const status = S.Struct({
  /** The status command must explicitly report success. */
  ...ok.fields,

  /** The status reply includes the runtime's reachability report. */
  result: S.Struct({
    /** The runtime report confirms that callers can reach Orca. */
    runtime: S.Struct({
      /** Orca must report runtime reachability as true. */
      reachable: S.Literal(true),
    }),
  }),
});

/** Receive a successful creation response with a nonempty terminal handle. */
const created = S.Struct({
  /** Orca must confirm that the terminal creation command succeeded. */
  ...ok.fields,

  /** Receive the newly created terminal's details, including its handle. */
  result: S.Struct({
    /** The terminal record supplies a nonempty handle for the new terminal. */
    terminal: S.Struct({
      /** Receive a nonempty string identifying the terminal for later closure. */
      handle: S.NonEmptyString,
    }),
  }),
});

/** Receive the producer's directory with its claim, which stays unverified like any other. */
const produced = S.decodeUnknownSync(
  S.fromJsonString(
    S.Struct({
      /** Receive the working directory that the producer observed itself. */
      root: S.String,

      /** Receive what the producer says about the file it wrote. */
      claim: S.Struct({
        /** Receive the file's path relative to the producer's directory. */
        path: S.String,

        /** Receive the number of bytes the producer wrote. */
        size: S.Int,

        /** Receive the SHA-256 hex digest of those bytes. */
        digest: S.String,

        /** Receive the media type requested for the file. */
        type: S.String,
      }),
    }),
  ),
);

/** Receive the address of a service that a script started, and whether Orca runs the script. */
const serving = S.decodeUnknownSync(
  S.fromJsonString(
    S.Struct({
      /** Receive whether the script found the TTY and the terminal handle of Orca. */
      orca: S.Boolean,

      /** Receive the loopback address of the service. */
      baseUrl: S.String,

      /** Receive the real path of the checkout that the service opens. */
      directory: S.String,

      /** Receive the credentials of the client. */
      headers: S.Record(S.String, S.String),

      /** Receive the process ID of a dedicated service. */
      pid: S.optionalKey(S.Int),
    }),
  ),
);

/** Receive the number of model calls so far. */
const counted = S.decodeUnknownSync(
  S.fromJsonString(
    S.Struct({
      /** Receive the calls of every session of the service. */
      calls: S.Int,
    }),
  ),
);

/** Return the configured Orca executable path or throw if it's missing or relative. */
function executable() {
  const binary = process.env.TESSERA_TEST_ORCA;

  if (!binary) {
    throw Error("Set TESSERA_TEST_ORCA to the Orca executable");
  }

  if (!isAbsolute(binary)) {
    throw Error("Set TESSERA_TEST_ORCA to the Orca executable");
  }

  return binary;
}

/** Return the time limit of one Orca command in milliseconds. */
function commandLimit([, name]: readonly string[]) {
  // Orca waits up to 30 seconds for the agent of a new worker before it answers.
  return name === "worker-start" ? 40000 : 8000;
}

/** Launch Orca on loopback with an isolated profile and return command and shutdown controls. */
function launch(directory: string, searchPath: typeof process.env.PATH) {
  const binary = executable();

  const profile = join(directory, "profile");

  const env = {
    HOME: directory,
    SHELL: "/bin/sh",
    PATH: searchPath,
    ORCA_USER_DATA_PATH: profile,
  };

  const args = ["serve", "--bind", "127.0.0.1", "--port", "0", "--no-pairing", "--json"];

  const child = spawn(binary, args, {
    env,
    cwd: directory,
    stdio: "ignore",
  });

  /** Return no value if waiting for Orca to close fails. */
  function ignoreOrcaCloseError() {
    return undefined;
  }

  /** Wait for Orca to close without propagating errors from the wait. */
  function awaitOrcaClosure() {
    return once(child, "close").catch(ignoreOrcaCloseError);
  }

  const closed = awaitOrcaClosure();

  /** Run an Orca command and report execution or validation failures by command name. */
  function command<A>(schema: S.ConstraintDecoder<A>, ...args: string[]) {
    /** Run Orca with cancellation and the limit of the command, then validate its JSON output. */
    async function runOrcaCommand(signal: AbortSignal) {
      const { stdout } = await execute(binary, [...args, "--json"], {
        env,
        cwd: directory,
        timeout: commandLimit(args),
        signal,
      });

      return S.decodeUnknownSync(schema)(JSON.parse(stdout));
    }

    /** Replace the original failure with an error naming the Orca command. */
    function commandFailure() {
      return Error("Orca " + args[0] + " failed");
    }

    return Effect.tryPromise({
      try: runOrcaCommand,
      catch: commandFailure,
    });
  }

  const shutdown = stopChild(child, closed);

  return {
    binary,
    home: directory,
    profile,
    command,
    shutdown,
  };
}

/** Receive the Orca executable path, its directories, command runner, and shutdown action. */
export type Runtime = ReturnType<typeof launch>;

/** Hold a new temporary directory for the lifetime of the scope. */
export const temporary = Effect.acquireRelease(
  Effect.promise(fixture),
  /** Remove the temporary fixture directory when its scope ends. */
  function removeFixtureDirectory(place) {
    return Effect.sync(place.remove);
  },
);

/**
 * Register only a disposable repository with an isolated, loopback-only Orca runtime.
 * @param repository Root of the repository to register.
 * @param searchPath Search path of Orca and its terminals. Omit it to use that of the test.
 * @returns The running Orca, which stops with the scope.
 */
export const orca = Effect.fn(function* (repository: string, searchPath = process.env.PATH) {
  const { directory } = yield* temporary;

  const runtime = yield* Effect.acquireRelease(
    Effect.sync(
      /** Start an isolated Orca runtime in the temporary directory. */
      function launchIsolatedOrca() {
        return launch(directory, searchPath);
      },
    ),

    /** Return the runtime's shutdown action for execution when its scope ends. */
    function releaseOrcaRuntime(child) {
      return child.shutdown;
    },
  );

  yield* runtime.command(status, "status").pipe(
    Effect.retry({
      schedule: Schedule.spaced(150),
      times: 15,
    }),
  );

  yield* runtime.command(ok, "repo", "add", "--path", repository);

  return runtime;
});

/**
 * Quote one argument for the POSIX shell running the terminal script.
 * @param value Literal argument, including any embedded single quotes.
 * @returns One shell word that preserves the argument's original text.
 */
export function quote(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

/** List the arguments that let Bun run a script of this directory with its socket path. */
function scriptArguments(script: string, path: string) {
  return [...launchArguments, join(import.meta.dirname, script), path];
}

/**
 * Write the shell command that runs a script of this directory with its socket path.
 * @param script File name of a script beside this module.
 * @param path Path of the socket on which the test listens.
 * @returns One line for a POSIX shell, with every word quoted.
 */
export function scriptCommand(script: string, path: string) {
  const words = [process.execPath, ...scriptArguments(script, path)];

  return words.map(quote).join(" ");
}

/** Create a worktree terminal that runs a script of this directory and stays open. */
function create(runtime: Runtime, root: string, script: string, path: string) {
  return runtime.command(
    created,
    "terminal",
    "create",
    "--worktree",
    "path:" + root,
    "--keep-open",
    "--command",
    scriptCommand(script, path),
  );
}

/** Listen for one driver at a time and return connection and cleanup controls. */
async function listen(path: string) {
  let driver:
    /** The listener retains the connected driver's socket for cleanup. */
    | Socket
    /** The listener has no driver socket before a connection arrives. */
    | undefined;

  const channel = Promise.withResolvers<Socket>();

  const server = createServer(
    /** Save the driver's socket for cleanup and deliver it to the waiting caller. */
    function acceptDriverSocket(socket) {
      driver = socket;

      channel.resolve(socket);
    },
  );

  server.maxConnections = 1;

  server.listen(path);

  await once(server, "listening");

  // A PTY may connect even if the terminal creation response is lost.

  /** Destroy any connected driver socket, then stop the listening server. */
  function close() {
    driver?.destroy();

    return stop(server);
  }

  return {
    close,
    channel: channel.promise,
  };
}

/**
 * Read a terminal's replies line by line within one 90-second window.
 * @param socket Connection of the script in the terminal.
 * @returns The lines, which also end when the script disconnects or the window closes.
 */
export function replyLines(socket: Socket) {
  return createInterface({
    input: socket,
    signal: AbortSignal.timeout(90000),
  })[Symbol.asyncIterator]();
}

/** Create a command runner with a shared 90-second window for reading driver replies. */
function commands(socket: Socket, { binary, profile }: Runtime, checkout: string) {
  const lines = replyLines(socket);

  return (
    /** Prepare a terminal command using the checkout as the default worktree root. */
    function prepareTerminalCommand(server: Connection, args: string[], root = checkout) {
      return Effect.promise(
        /** Send the command and token, parse the JSON reply, and throw on disconnect. */
        async function sendDriverCommand(): Promise<unknown> {
          const token = Redacted.value(server.token);

          const input = {
            args,
            root,
            binary,
            profile,
            origin: server.origin,
            token,
          };

          socket.write(JSON.stringify(input) + "\n");

          const next = await lines.next();
          if (next.done) {
            throw Error("Orca driver disconnected");
          }

          return JSON.parse(next.value);
        },
      );
    }
  );
}

/** Listen at a private socket for one script, for the lifetime of the scope. */
const listenForScript = Effect.fn(function* () {
  const { directory } = yield* temporary;

  const path = join(directory, "io");

  const listener = yield* Effect.acquireRelease(
    Effect.promise(
      /** Start listening for the terminal script at the temporary socket path. */
      function openScriptListener() {
        return listen(path);
      },
    ),

    /** Close the script's connection and stop listening when the terminal scope ends. */
    function closeScriptListener(listener) {
      return Effect.promise(listener.close);
    },
  );

  const connected = Effect.promise(
    /** Wait for the script to connect and return its socket. */
    function awaitScriptConnection() {
      return listener.channel;
    },
  ).pipe(Effect.timeout(12000));

  return {
    path,
    connected,
  };
});

/**
 * Open a terminal at the worktree for the lifetime of the scope and wait for its script to connect.
 * @param runtime Isolated Orca runtime that owns the terminal.
 * @param root Worktree in which the terminal starts.
 * @param script File name of a script beside this module that takes the socket path.
 * @returns The connected script's socket.
 */
export const openTerminal = Effect.fn(function* (runtime: Runtime, root: string, script: string) {
  const { path, connected } = yield* listenForScript();

  yield* Effect.acquireRelease(
    create(runtime, root, script, path),
    /** Close the terminal by handle on release, treating failure as fatal. */
    function closeOrcaTerminal({ result }) {
      return runtime
        .command(ok, "terminal", "close", "--terminal", result.terminal.handle)
        .pipe(Effect.orDie);
    },
  );

  return yield* connected;
});

/** Run a script outside of Orca for the lifetime of the scope and wait for it to connect. */
const openProcess = Effect.fn(function* (script: string) {
  const { path, connected } = yield* listenForScript();

  yield* Effect.acquireRelease(
    Effect.sync(
      /** Start the script with only a home and a search path in its environment. */
      function startScript() {
        const { HOME, PATH } = process.env;

        const child = spawn(process.execPath, scriptArguments(script, path), {
          env: {
            HOME,
            PATH,
          },
          stdio: "ignore",
        });

        return stopChild(child, once(child, "close"));
      },
    ),

    /** Stop the script and wait for its end. */
    function releaseScript(stopScript) {
      return stopScript;
    },
  );

  return yield* connected;
});

/** Run real CLI processes inside a PTY at this checkout. Close the terminal on disconnect. */
export const orcaTerminal = Effect.fn(function* (runtime: Runtime, root: string) {
  const socket = yield* openTerminal(runtime, root, "orca-driver.ts");

  return commands(socket, runtime, root);
});

/** Describe the file that a worktree terminal must write. */
type Output = {
  /** Supply the new file's path relative to the worktree. Its directory must exist. */
  readonly path: string;

  /** Supply the file's complete text. */
  readonly content: string;

  /** Supply the media type that the producer claims. */
  readonly type: OutputType;
};

/** Send the output to the producer and decode its one answer, or throw on disconnect. */
async function requestOutput(socket: Socket, output: Output) {
  const lines = replyLines(socket);

  socket.write(JSON.stringify(output) + "\n");

  const next = await lines.next();
  if (next.done) {
    throw Error("Orca producer disconnected");
  }

  return produced(next.value);
}

/**
 * Let a process inside a worktree terminal write one new file and claim it. The terminal closes
 * with the scope.
 * @param runtime Isolated Orca runtime that owns the terminal.
 * @param root Worktree in which the terminal starts.
 * @param output File to write. Its content travels over the socket, never in the command.
 * @returns The producer's own directory and its unverified claim.
 */
export const orcaOutput = Effect.fn(function* (runtime: Runtime, root: string, output: Output) {
  const socket = yield* openTerminal(runtime, root, "orca-producer.ts");

  return yield* Effect.promise(
    /** Exchange the requested output for the producer's answer. */
    function awaitProducer() {
      return requestOutput(socket, output);
    },
  );
});

/** Ask the script to stop its service and wait until it has removed the installation. */
async function stopStarter(socket: Socket) {
  const closed = once(socket, "close");

  socket.write("stop\n");

  await closed;
}

/** Let a connected script start one restricted OpenCode service for the lifetime of the scope. */
const startService = Effect.fn(function* (socket: Socket, shared: boolean) {
  const lines = replyLines(socket);

  /** Send one line and return its one answer, or throw on disconnect. */
  async function ask(line: string) {
    socket.write(line + "\n");

    const next = await lines.next();
    if (next.done) {
      throw Error("Service starter disconnected");
    }

    return next.value;
  }

  const answer = yield* Effect.acquireRelease(
    Effect.promise(
      /** Start the service with the search path of the test. */
      function requestStart() {
        return ask(
          JSON.stringify({
            path: process.env.PATH,
            shared,
          }),
        );
      },
    ),

    /** Stop the service before its terminal closes. */
    function releaseStarter() {
      return Effect.promise(
        /** Wait for the end of the script. */
        function awaitStarter() {
          return stopStarter(socket);
        },
      );
    },
  );

  const { orca: startedByOrca, ...attachment } = serving(answer);

  return {
    ...attachedService(attachment),
    startedByOrca,

    /** Count the model calls of every session so far. */
    countCalls: async () => counted(await ask("count")).calls,
  };
});

/**
 * Start a restricted OpenCode service from an Orca terminal. It keeps the variables of Orca.
 * @param runtime Isolated Orca runtime that owns the terminal.
 * @param root Worktree in which the terminal starts.
 * @param shared Start the service like a user would, without the restricted environment.
 * @returns The service with its options, its approval and what it has started.
 */
export const orcaService = Effect.fn(function* (runtime: Runtime, root: string, shared: boolean) {
  const socket = yield* openTerminal(runtime, root, "restricted-starter.ts");

  return yield* startService(socket, shared);
});

/**
 * Start the same service from a process outside of Orca.
 * @param shared Start the service like a user would, without the restricted environment.
 * @returns The service with its options, its approval and what it has started.
 */
export const terminalService = Effect.fn(function* (shared: boolean) {
  const socket = yield* openProcess("restricted-starter.ts");

  return yield* startService(socket, shared);
});
