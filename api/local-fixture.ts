import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Redacted } from "effect";
import { serveLocal, type LocalServer } from "./local-server.ts";
import { type Exchange, receive } from "./response-fixture.ts";

/** Close the server and reject the promise if shutdown fails. */
export function stop(server: Server) {
  return new Promise<void>(
    /** Initiate server shutdown and report completion or failure to the caller. */
    function beginServerShutdown(resolve, reject) {
      server.close(
        /** Reject with the shutdown error or resolve on success. */
        function completeServerShutdown(error) {
          return error ? reject(error) : resolve();
        },
      );
    },
  );
}

/**
 * Require a listening TCP endpoint, rejecting unbound servers and IPC paths.
 * @param address Bound address reported by the fixture's listener.
 * @returns The allocated TCP port, or throws if no TCP address is available.
 */
export function tcpPort(address: ReturnType<Server["address"]>) {
  /** Both absent addresses and socket paths lack a port. */
  function lacksPort(value: typeof address): value is Exclude<typeof address, object> {
    return value === null || typeof value === "string";
  }

  if (lacksPort(address)) {
    throw Error("No TCP address");
  }

  return address.port;
}

/** Return a loopback port after closing the probe, or fail without a TCP address. */
async function freePort() {
  const probe = createServer().listen(0, "127.0.0.1");

  await once(probe, "listening");

  try {
    return tcpPort(probe.address());
  } finally {
    await stop(probe);
  }
}

/** Restrict TCP connections to the fixture's loopback interface. */
function loopback(port: number) {
  return {
    host: "127.0.0.1",
    port,
  };
}

/** Select the Unix socket directory for a local listener. */
function localSocket(port: number, directory: string) {
  return {
    ...loopback(port),
    directory,
  };
}

/** Select a Unix socket directory only on platforms where the fixture binds one. */
function platformSettings(
  port: number,
  directory: string,
):
  /** Windows uses loopback settings without a socket directory. */
  | ReturnType<typeof loopback>
  /** Unix listeners also bind a socket in the fixture directory. */
  | ReturnType<typeof localSocket> {
  return process.platform === "win32" ? loopback(port) : localSocket(port, directory);
}

/** Return loopback settings, a temporary directory, a socket path, and a cleanup function. */
export async function fixture() {
  const port = await freePort();

  const directory = realpathSync(mkdtempSync(join(tmpdir(), "api-")));

  const settings = platformSettings(port, directory);

  return {
    settings,
    directory,
    path: join(directory, `tessera-${port}.sock`),

    /** Remove the temporary directory and its contents, ignoring a missing directory. */
    remove: () =>
      rmSync(directory, {
        recursive: true,
        force: true,
      }),
  };
}

/** Leave a stale owner-only socket at the supplied path by simulating a crash. */
export function leaveSocket(path: string) {
  // Exit without closing the listener, as after a process crash.
  const crash = `
    const socket = process.argv[1]

    /** Leave the owner-only socket behind instead of running the listener's cleanup. */
    function crashAfterBinding() {
      require("node:fs").chmodSync(socket, 0o600)

      process.exit(0)
    }

    require("node:net").createServer().listen(socket, crashAfterBinding)
  `;

  execFileSync(process.execPath, ["-e", crash, path], {
    env: {},
  });
}

/** Start a local test server that detects exposed authorization headers and supports streaming. */
export function open(settings: unknown) {
  return serveLocal(
    settings,
    /** Return HTTP 500 for exposed authorization headers, otherwise 200, and keep streams open. */
    function reportAuthorizationExposure(request, response) {
      /** Match a raw header entry to the Authorization header name regardless of case. */
      function matchesAuthorizationName(value: string) {
        return value.toLowerCase() === "authorization";
      }

      /** Detect an authorization header regardless of case. */
      function includesAuthorization() {
        return request.rawHeaders.some(matchesAuthorizationName);
      }

      /** Detect credentials even if the HTTP parser combined or discarded duplicate headers. */
      function exposesAuthorization() {
        return (
          request.headers.authorization ||
          request.headersDistinct.authorization ||
          includesAuthorization()
        );
      }

      response.writeHead(exposesAuthorization() ? 500 : 200);

      response.write("accepted");

      if (request.url !== "/stream") {
        response.end();
      }
    },
  );
}

/** Callers can customize the transport, headers, and target of a local GET request. */
type Request = {
  /** Callers can choose IPC or TCP; requests default to TCP. */
  transport?:
    /** IPC connects through the local server's socket path. */
    | "ipc"
    /** TCP connects to the server's port over IPv4 loopback. */
    | "tcp";

  /** Callers can override the Host header, which defaults to the server's host and port. */
  host?: string;

  /** Callers can supply a complete Origin header or omit it. */
  origin?: string;

  /** Authorization defaults to the current bearer token; an empty string suppresses the header. */
  authorization?: string;

  /** Callers can append raw header lines after the standard request headers. */
  extra?: string;

  /** Callers can replace the default root path with another GET request target. */
  target?: string;
};

/** Return the server's current token with the bearer authorization prefix. */
export function bearer(server: LocalServer) {
  return "Bearer " + Redacted.value(server.token);
}

/** Connect directly to the bound pipe or socket. */
function socketTarget(path: string) {
  return {
    path,
  };
}

/** Connect to the listener port on loopback, regardless of a forged Host header. */
function tcpTarget(port: string) {
  return {
    port: Number(port),
    host: "127.0.0.1",
  };
}

/** Send a GET request over TCP or IPC and return the connected socket. */
export async function connect(server: LocalServer, options: Request = {}) {
  const { host, port } = new URL(server.origin);

  const target = options.transport === "ipc" ? socketTarget(server.path) : tcpTarget(port);

  const socket = createConnection(target);

  socket.setTimeout(
    3000,
    /** Destroy the socket with a timeout error after 3 seconds of inactivity. */
    function abortIdleRequest() {
      return socket.destroy(Error("Request timed out"));
    },
  );

  await once(socket, "connect");

  const headers = [
    `GET ${options.target ?? "/"} HTTP/1.1`,
    "Host: " + (options.host ?? host),
    "Connection: close",
    options.origin,
    options.authorization ?? "Authorization: " + bearer(server),
    options.extra,
  ];

  /** Keep only nonempty HTTP header lines. */
  function hasHeader(line: (typeof headers)[number]) {
    return Boolean(line);
  }

  /** Omit absent header lines before framing the request. */
  function presentHeaders() {
    return headers.filter(hasHeader);
  }

  socket.write(presentHeaders().join("\r\n") + "\r\n\r\n");

  return socket;
}

/** Send a GET request and return its raw response with the event that ended the connection. */
export function exchange(server: LocalServer, options?: Request) {
  return Effect.promise(
    /** Collect the response on the connection that carried its request. */
    async function readExchange() {
      return receive(await connect(server, options));
    },
  );
}

/** Return the numeric HTTP status of a whole response. A response cut short fails the test. */
export function status(server: LocalServer, options?: Request) {
  return exchange(server, options).pipe(Effect.map(completeStatus));
}

/** Extract the status only after the whole response has arrived. */
function completeStatus({ bytes, terminal }: Exchange) {
  if (terminal !== "complete") {
    throw Error("Response cut short: " + terminal);
  }

  return Number(bytes.toString("latin1").split(" ")[1]);
}
