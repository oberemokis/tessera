import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type IncomingMessage, request, type ServerResponse } from "node:http";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Effect, Redacted } from "effect";
import { launchArguments } from "../launch.ts";
import { tcpPort } from "./local-fixture.ts";
import type { LocalServer } from "./local-server.ts";

/** Supply the local server's origin and token, plus an optional socket path. */
export type Connection = Pick<
  LocalServer,
  /** Supply the local server's base URL for API requests. */
  | "origin"
  /** Supply the local server's bearer token to authenticate CLI requests. */
  | "token"
> & {
  /** Callers may supply a socket path but cannot reassign it. */
  readonly socket?: string;
};

/**
 * Request termination on cleanup and wait for the child's output streams to close.
 * @param child Process owned by this fixture.
 * @param closed Close notification registered at launch, including any adapter-specific error handling.
 * @returns A lazy finalizer that also waits for a child that has already exited.
 */
export function stopChild(child: ChildProcess, closed: Promise<unknown>) {
  /** A signal can record termination even when there is no numeric exit code. */
  function stillRunning() {
    return child.exitCode === null && child.signalCode === null;
  }

  /** Check at release time because the child may have exited during the scenario. */
  async function terminateAndDrain() {
    if (stillRunning()) {
      child.kill();
    }

    await closed;
  }

  return Effect.promise(terminateAndDrain);
}

/**
 * Capture diagnostics until both child streams close, then project the result for this fixture.
 * @param child Spawned process with a piped standard error stream.
 * @param describe Adapter-specific shape for exit details and diagnostics.
 * @returns One shared close promise; early process errors reject it.
 */
export function childExit<Report>(
  child: ChildProcess & {
    /** The fixture always requests a piped diagnostic stream. */
    stderr: NodeJS.ReadableStream;
  },
  describe: (exit: Awaited<ReturnType<typeof once>>, diagnostics: string) => Report,
) {
  let diagnostics = "";

  /** Collect each UTF-8 diagnostic exactly once, in arrival order. */
  function appendDiagnostics(chunk: string) {
    diagnostics += chunk;
  }

  /** Read the accumulated diagnostics only after the streams have closed. */
  function describeExit(exit: Awaited<ReturnType<typeof once>>) {
    return describe(exit, diagnostics);
  }

  child.stderr.setEncoding("utf8").on("data", appendDiagnostics);

  return once(child, "close").then(describeExit);
}

/** Return the CLI exit status and the complete standard error stream. */
function cliExitDetails([code, signal]: Awaited<ReturnType<typeof once>>, stderr: string) {
  return {
    code,
    signal,
    stderr,
  };
}

/** Locate the CLI by its own path, because a caller may start it in another directory. */
const program = fileURLToPath(new URL("cli.ts", import.meta.url));

/** Launch the CLI with its launch flags, only session variables and a 15-second timeout. */
function launch({ origin, token, socket }: Connection, args: string[], directory: string) {
  const child = spawn(process.execPath, [...launchArguments, program, ...args], {
    cwd: directory,
    env: {
      TESSERA_ORIGIN: origin,
      TESSERA_TOKEN: Redacted.value(token),
      TESSERA_SOCKET: socket,

      // Without a home Bun would look for compiled code in the directory of the caller.
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15000,
  });

  const lines = createInterface({
    input: child.stdout,
  })[Symbol.asyncIterator]();

  const closed = childExit(child, cliExitDetails);

  return {
    next: Effect.promise(
      /** Parse the next JSON line, rejecting malformed input and returning undefined at end. */
      async function readNextJsonLine(): Promise<unknown> {
        const line = await lines.next();

        return line.done ? undefined : JSON.parse(line.value);
      },
    ),
    remaining: Effect.promise(
      /** Collect all unread output lines in order without parsing them. */
      async function collectRemainingLines() {
        const remaining = [];

        for await (const line of lines) {
          remaining.push(line);
        }

        return remaining;
      },
    ),
    exit: Effect.promise(
      /** Wait for the CLI to close and return its exit details. */
      function awaitCliExit() {
        return closed;
      },
    ),
    stop: stopChild(child, closed),
  };
}

/** Run the real CLI in a directory with only this session in its environment, until scope exit. */
export function terminal(server: Connection, args: string[], directory = process.cwd()) {
  return Effect.acquireRelease(
    Effect.sync(
      /** Start the CLI with the supplied server connection and arguments. */
      function launchSessionCli() {
        return launch(server, args, directory);
      },
    ),

    /** Stop the CLI and await closure when the terminal scope ends. */
    function releaseTerminal(child) {
      return child.stop;
    },
  );
}

/** Detect a path that starts a guided run or a CI run. */
function startsWork(
  path:
    /** Supply the path of the request. */
    | string
    /** The request has no path. */
    | undefined,
) {
  return path === "/v1/start" || path === "/v1/ci";
}

/** Create an interruptible relay that drops the first HTTP 200 start receipt. */
function interruptedRelay(server: LocalServer) {
  /** Ignore disconnection requests until the relay forwards a response. */
  let cut = () => {};

  let loseReceipt = true;
  const host = new URL(server.origin).host;

  /** Drop the first HTTP 200 start response; forward others, defaulting missing statuses to 500. */
  function forward(
    path:
      /** Supply the request path so the relay can recognize start responses. */
      | string
      /** An absent request path cannot match the start endpoint. */
      | undefined,
    response: IncomingMessage,
    outgoing: ServerResponse,
  ) {
    response.on(
      "error",
      /** Disconnect the client if the upstream response fails. */
      function abortOnResponseError() {
        return outgoing.destroy();
      },
    );

    // Observe the committed receipt upstream but lose it before the CLI reads any bytes.

    /** The relay receives its first HTTP 200 response for the exact path of a start. */
    function isFirstSuccessfulStartResponse() {
      return loseReceipt && startsWork(path) && response.statusCode === 200;
    }

    if (isFirstSuccessfulStartResponse()) {
      loseReceipt = false;

      outgoing.destroy();

      return;
    }

    cut =
      /** Disconnect the client receiving this forwarded response. */
      function cutForwardedResponse() {
        return outgoing.destroy();
      };

    outgoing.writeHead(response.statusCode ?? 500, response.headers);

    response.pipe(outgoing);
  }

  const relay = createServer(
    /** Forward the request to the local server, replacing the host header. */
    function relayClientRequest(incoming, outgoing) {
      const headers = {
        ...incoming.headers,
        host,
      };

      const upstream = request(server.origin + incoming.url, {
        headers,
        method: incoming.method,
      });

      upstream.on(
        "error",
        /** Disconnect the client if the upstream request fails. */
        function abortOnRequestError() {
          return outgoing.destroy();
        },
      );

      outgoing.on(
        "close",
        /** Terminate the upstream request when the outgoing response closes. */
        function closeUpstreamRequest() {
          return upstream.destroy();
        },
      );

      upstream.on(
        "response",
        /** Pass the upstream response and original request URL to the forwarding function. */
        function routeUpstreamResponse(response) {
          return forward(incoming.url, response, outgoing);
        },
      );

      incoming.pipe(upstream);
    },
  );

  return {
    relay,
    /** Disconnect the client receiving the most recently forwarded response, if any. */
    cut: () => cut(),
    /** Report whether the relay has already dropped the first start receipt. */
    lostReceipt: () => !loseReceipt,
  };
}

/** Return a loopback relay with the server's token or fail without a TCP address. */
async function interruptible(server: LocalServer) {
  const { relay, cut, lostReceipt } = interruptedRelay(server);

  relay.listen(0, "127.0.0.1");

  await once(relay, "listening");

  const port = tcpPort(relay.address());

  return {
    origin: `http://127.0.0.1:${port}`,
    token: server.token,
    cut,
    lostReceipt,

    /** Stop the relay listener and close all its connections. */
    close() {
      relay.close();

      relay.closeAllConnections();
    },
  };
}

/** Cut the client connection without changing server grants or journal contents. */
export function interruptedConnection(server: LocalServer) {
  return Effect.acquireRelease(
    Effect.promise(
      /** Start an interruptible loopback relay for the supplied local server. */
      function openInterruptibleRelay() {
        return interruptible(server);
      },
    ),

    /** Close the relay and its connections when the scope ends. */
    function closeScopedRelay(relay) {
      return Effect.sync(relay.close);
    },
  );
}
