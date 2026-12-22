import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { Effect, Redacted, Schedule, Schema as S } from "effect";
import { launchArguments } from "../launch.ts";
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

/** Launch Orca on loopback with an isolated profile and return command and shutdown controls. */
function launch(directory: string) {
  const binary = executable();

  const profile = join(directory, "profile");

  const env = {
    HOME: directory,
    SHELL: "/bin/sh",
    PATH: process.env.PATH,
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
    /** Run Orca with cancellation and an 8-second timeout, then validate its JSON output. */
    async function runOrcaCommand(signal: AbortSignal) {
      const { stdout } = await execute(binary, [...args, "--json"], {
        env,
        cwd: directory,
        timeout: 8000,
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
    profile,
    command,
    shutdown,
  };
}

/** Receive the Orca executable path, profile directory, command runner, and shutdown action. */
type Runtime = ReturnType<typeof launch>;

const temporary = Effect.acquireRelease(
  Effect.promise(fixture),
  /** Remove the temporary fixture directory when its scope ends. */
  function removeFixtureDirectory(place) {
    return Effect.sync(place.remove);
  },
);

/** Register only a disposable repository with an isolated, loopback-only Orca runtime. */
export const orca = Effect.fn(function* (repository: string) {
  const { directory } = yield* temporary;

  const runtime = yield* Effect.acquireRelease(
    Effect.sync(
      /** Start an isolated Orca runtime in the temporary directory. */
      function launchIsolatedOrca() {
        return launch(directory);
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
 * Quote one argument for the POSIX shell running the terminal driver.
 * @param value Literal argument, including any embedded single quotes.
 * @returns One shell word that preserves the argument's original text.
 */
function quote(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

/** Create a worktree terminal that runs the driver and stays open. */
function create(runtime: Runtime, root: string, path: string) {
  /** Quote the runtime, driver and file path separately. */
  function driverArguments() {
    const driver = join(import.meta.dirname, "orca-driver.ts");

    return [process.execPath, ...launchArguments, driver, path].map(quote);
  }

  const command = driverArguments().join(" ");

  return runtime.command(
    created,
    "terminal",
    "create",
    "--worktree",
    "path:" + root,
    "--keep-open",
    "--command",
    command,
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

/** Create a command runner with a shared 90-second window for reading driver replies. */
function commands(socket: Socket, { binary, profile }: Runtime, checkout: string) {
  const lines = createInterface({
    input: socket,
    signal: AbortSignal.timeout(90000),
  })[Symbol.asyncIterator]();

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

/** Run real CLI processes inside a PTY at this checkout. Close the terminal on disconnect. */
export const orcaTerminal = Effect.fn(function* (runtime: Runtime, root: string) {
  const { directory } = yield* temporary;

  const path = join(directory, "io");

  const listener = yield* Effect.acquireRelease(
    Effect.promise(
      /** Start listening for the terminal driver at the temporary socket path. */
      function openDriverListener() {
        return listen(path);
      },
    ),

    /** Close the driver connection and stop listening when the terminal scope ends. */
    function closeDriverListener(listener) {
      return Effect.promise(listener.close);
    },
  );

  yield* Effect.acquireRelease(
    create(runtime, root, path),
    /** Close the terminal by handle on release, treating failure as fatal. */
    function closeOrcaTerminal({ result }) {
      return runtime
        .command(ok, "terminal", "close", "--terminal", result.terminal.handle)
        .pipe(Effect.orDie);
    },
  );

  const socket = yield* Effect.promise(
    /** Wait for the terminal driver to connect and return its socket. */
    function awaitDriverConnection() {
      return listener.channel;
    },
  ).pipe(Effect.timeout(12000));

  return commands(socket, runtime, root);
});
