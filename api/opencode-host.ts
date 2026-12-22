import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { on } from "node:events";
import { NodeRuntime } from "@effect/platform-node";
import { Effect, Logger, Option, Schema as S, Stream } from "effect";
import { transport } from "./client.ts";
import { openCodeClient } from "./opencode-client.ts";

/** Supply an exchange UUID, nonempty directory, nonempty command name, and command text. */
const request = S.Struct({
  /** Supply a UUID that links this request to its reply. */
  id: S.String.check(S.isUUID()),

  /** Supply the session's working directory as a nonempty string. */
  directory: S.NonEmptyString,

  /** Supply a nonempty name for the requested command. */
  command: S.NonEmptyString,

  /** Supply command input as text, which may be empty. */
  text: S.String,
});

// Do not copy the parent environment into the service, plugins or their tools.

/** Return only the search path, home, XDG directories, and Tessera integration flag. */
function environment() {
  const { PATH, HOME, XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_CACHE_HOME, XDG_STATE_HOME } =
    process.env;

  return {
    PATH,
    HOME,
    XDG_CONFIG_HOME,
    XDG_DATA_HOME,
    XDG_CACHE_HOME,
    XDG_STATE_HOME,
    TESSERA_OPENCODE: "1",
  };
}

/** Require OpenCode 2.5.1 and limit the version query to 10 seconds. */
function checkVersion(env: NodeJS.ProcessEnv) {
  const version = execFileSync("opencode", ["--version"], {
    env,
    encoding: "utf8",
    timeout: 10000,
  });

  if (version.trim() !== "opencode v2.5.1") {
    throw Error("Unsupported OpenCode version");
  }
}

/** Close service input, force termination after two seconds if necessary, and await closure. */
function stopService(child: ChildProcess) {
  const closed = new Promise<void>(
    /** Listen for the service's close event to track shutdown. */
    function watchServiceClosure(resolve) {
      return child.once(
        "close",
        /** Signal shutdown completion when the service process closes. */
        function confirmServiceClosure() {
          return resolve();
        },
      );
    },
  );

  return Effect.promise(
    /** Close a running service's input and cancel forced termination once it closes. */
    async function shutDownService() {
      /** The service reports an exit code or a termination signal. */
      function hasExitCodeOrSignal() {
        return child.exitCode !== null || child.signalCode !== null;
      }

      if (hasExitCodeOrSignal()) {
        return closed;
      }

      child.stdin?.end();

      const timeout = setTimeout(
        /** Force termination if the service has not closed after two seconds. */
        function forceServiceExit() {
          return child.kill("SIGKILL");
        },
        2000,
      );

      await closed;

      clearTimeout(timeout);
    },
  );
}

/** Start password-protected OpenCode on an automatically assigned loopback port after verifying its version. */
function launch(password: string) {
  const env = environment();

  checkVersion(env);

  // The pinned stdio mode removes the password before loading plugins and exits on EOF.
  const args = ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"];

  const child = spawn("opencode", args, {
    env: {
      ...env,
      OPENCODE_PASSWORD: password,
    },
    stdio: ["pipe", "inherit", "inherit", "ipc"],
  });

  return {
    child,
    stop: stopService(child),
  };
}

/** Send a reply with its exchange ID only while the service remains connected. */
function answer(child: ChildProcess, id: string, result: object) {
  // A disappearing plugin cannot roll back a commit. Its retry carries the same request ID.
  if (child.connected) {
    child.send(
      {
        id,
        result,
      },
      /** Ignore errors that occur while sending the command reply. */
      function ignoreReplyDeliveryErrors() {},
    );
  }
}

/** Treat malformed or extended host requests as absent. */
const decode = S.decodeUnknownOption(request, {
  onExcessProperty: "error",
});

/** Deny cross-workspace requests without identifying the host's directory. */
function foreignWorkspace() {
  return {
    error: "forbidden",
  };
}

/** Reject oversized prompts before passing their contents to the client. */
function oversizedCommand() {
  return {
    error: "invalid",
  };
}

/** Bind command dispatch to the host's current working directory. */
function dispatch(child: ChildProcess, run: Effect.Success<typeof openCodeClient>) {
  const directory = process.cwd();

  /** Ignore malformed requests, forbid other directories, and reject text over 65,536 bytes. */
  return Effect.fn(function* (input: unknown) {
    const message = decode(input);
    if (Option.isNone(message)) {
      return;
    }

    const { id, directory: workspace, command, text } = message.value;
    if (workspace !== directory) {
      return answer(child, id, foreignWorkspace());
    }

    if (Buffer.byteLength(text) > 65536) {
      return answer(child, id, oversizedCommand());
    }

    const result = yield* run(command, text);

    answer(child, id, result);
  });
}

const main = Effect.gen(
  /** Dispatch up to eight requests concurrently, defaulting missing service exit codes to one. */
  function* runOpenCodeHost() {
    const password = process.env.OPENCODE_PASSWORD;

    if (!password) {
      return yield* Effect.fail("invalid");
    }

    if (password.trim().length < 32) {
      return yield* Effect.fail("invalid");
    }

    const run = yield* openCodeClient;

    const { child } = yield* Effect.acquireRelease(
      Effect.sync(
        /** Start OpenCode with the password that passed host validation. */
        function launchOpenCodeService() {
          return launch(password);
        },
      ),

      /** Provide the service shutdown action for host cleanup. */
      function releaseOpenCodeService(host) {
        return host.stop;
      },
    );

    const handle = dispatch(child, run);

    const messages = on(child, "message", {
      close: ["close"],
    });

    /** Redirect IPC iterator failures to the same disconnected result as socket closure. */
    function reportHostDisconnection() {
      return "disconnected";
    }

    /** Decode the first argument of each child-process message; the second may be a send handle. */
    function dispatchServiceMessage([message]: readonly unknown[]) {
      return handle(message);
    }

    /** Bound concurrent dispatches while the service owns the IPC channel. */
    function requests() {
      return Stream.fromAsyncIterable(messages, reportHostDisconnection).pipe(
        Stream.mapEffect(dispatchServiceMessage, {
          concurrency: 8,
        }),
        Stream.runDrain,
      );
    }

    yield* requests();

    process.exitCode = child.exitCode ?? 1;
  },
).pipe(Effect.scoped, Effect.provide(transport), Effect.provide(Logger.layer([])));

NodeRuntime.runMain(main, {
  disableErrorReporting: true,
});
