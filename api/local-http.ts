import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { ListenOptions, Socket } from "node:net";
import { Data, Redacted } from "effect";
import { hasNodeCode } from "../node-error.ts";

/** Keep system errors, paths and credentials out of startup failures. */
export class LocalServerError extends Data.TaggedError("LocalServerError")<{
  /** Callers receive a startup failure category without system errors, paths, or credentials. */
  readonly reason:
    /** The server classifies the requested startup as invalid. */
    | "invalid"
    /** The server reports a busy resource during startup. */
    | "busy"
    /** The server flags the requested startup as unsafe. */
    | "unsafe"
    /** An inactive server reports credential rotation as unavailable. */
    | "unavailable";
}> {}

/** A trusted HTTP adapter still has to authorize the application operation. */
export type LocalHandler = (
  request: IncomingMessage,
  response: ServerResponse,
) =>
  /** The handler completes synchronously without returning a value. */
  | void
  /** The handler returns a promise that resolves without a value. */
  | Promise<void>;

/**
 * Match a named system error from a local listener.
 * @param error Value thrown by the listener or socket.
 * @param code Expected system error name.
 * @returns True only for an error with the requested name.
 */
export function hasCode(error: unknown, code: string): boolean {
  return hasNodeCode(error, code);
}

/** Validate Host and optional Origin; require exactly one leading slash and no backslashes. */
function allowedTarget(request: IncomingMessage, authority: string) {
  const { host, origin } = request.headersDistinct;

  /** The request omits Host, repeats it, or supplies a different authority. */
  function lacksSingleMatchingHost() {
    return host?.length !== 1 || host[0] !== authority;
  }

  if (lacksSingleMatchingHost()) {
    return false;
  }

  /** The request repeats Origin or supplies a value differing from the configured HTTP origin. */
  function hasInvalidSuppliedOrigin() {
    return origin && (origin.length !== 1 || origin[0] !== "http://" + authority);
  }

  if (hasInvalidSuppliedOrigin()) {
    return false;
  }

  // Only origin-form request targets may reach a local handler.
  const path = request.url;

  return path?.startsWith("/") && !path.startsWith("//") && !path.includes("\\");
}

/** Require one Authorization header that exactly matches the expected bearer credential. */
function authenticated(request: IncomingMessage, token: string) {
  const values = request.headersDistinct.authorization;

  const authorization = values?.length === 1 ? values[0] : undefined;

  if (!authorization) {
    return false;
  }

  const supplied = Buffer.from(authorization);

  const expected = Buffer.from("Bearer " + token);

  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

/** Remove Authorization from both header maps and delete its first raw pair. */
function consumeCredential(request: IncomingMessage) {
  delete request.headers.authorization;

  delete request.headersDistinct.authorization;

  const raw = request.rawHeaders;

  /** Match Authorization regardless of case only at raw header name positions. */
  function matchesAuthorizationHeaderName(value: string, i: number) {
    return i % 2 === 0 && value.toLowerCase() === "authorization";
  }

  /** Locate the first Authorization header name among the raw request headers. */
  function findFirstAuthorizationHeader() {
    return raw.findIndex(matchesAuthorizationHeaderName);
  }

  const index = findFirstAuthorizationHeader();

  raw.splice(index, 2);
}

/** Send the specified status without a body and signal connection closure. */
function reject(response: ServerResponse, status: number) {
  response.writeHead(status, {
    connection: "close",
  });

  response.end();
}

/** Strip credentials before dispatch; on failure, abort started responses or send HTTP 500. */
async function dispatch(request: IncomingMessage, response: ServerResponse, handle: LocalHandler) {
  consumeCredential(request);

  try {
    await handle(request, response);
  } catch {
    if (response.headersSent) {
      response.destroy();
    } else {
      reject(response, 500);
    }
  }
}

/** Generate a URL-safe Base64 credential from 32 random bytes. */
function credential() {
  return randomBytes(32).toString("base64url");
}

/** Share one credential generation across IPC and TCP, including open streams. */
export function boundary(authority: string, handle: LocalHandler) {
  const connections = new Set<Socket>();

  let token = credential();

  let active = false;

  /** Destroy every socket tracked across the shared TCP and Unix listeners. */
  function disconnect() {
    for (const socket of connections) {
      socket.destroy();
    }
  }

  /** Disable request acceptance, clear the shared credential, and disconnect all tracked clients. */
  function disable() {
    active = false;

    token = "";

    disconnect();
  }

  /** Throw an unavailable error when inactive; otherwise replace the credential and disconnect clients. */
  function rotate() {
    if (!active) {
      throw new LocalServerError({
        reason: "unavailable",
      });
    }

    token = credential();

    disconnect();
  }

  /** Return 503 when inactive, 403 for invalid targets, or 401 for failed authentication. */
  function accept(request: IncomingMessage, response: ServerResponse) {
    if (request.socket.destroyed) {
      return;
    }

    response.setHeader("cache-control", "no-store");

    if (!active) {
      return reject(response, 503);
    }

    if (!allowedTarget(request, authority)) {
      return reject(response, 403);
    }

    if (!authenticated(request, token)) {
      return reject(response, 401);
    }

    if (request.headers.expect) {
      response.writeContinue();
    }

    return dispatch(request, response, handle);
  }

  /** Create an HTTP listener that authenticates before inviting uploads and disables access on errors. */
  function listener(
    transport:
      /** Select TCP to accept connections only from 127.0.0.1. */
      | "tcp"
      /** Select Unix sockets without applying the TCP remote address restriction. */
      | "unix",
  ) {
    const server = createServer(
      {
        maxHeaderSize: 16384,
      },
      accept,
    );

    // Check credentials before Node invites the client to upload the body.
    server.on("checkContinue", accept);

    server.on("error", disable);

    // Keep duplicate security fields visible even after many small headers.
    server.maxHeadersCount = 0;

    server.on(
      "connection",
      /** Destroy TCP connections not from 127.0.0.1 and track remaining sockets until closure. */
      function trackLocalConnections(socket) {
        /** The connection uses TCP and its remote address differs from 127.0.0.1. */
        function isDisallowedTcpPeer() {
          return transport === "tcp" && socket.remoteAddress !== "127.0.0.1";
        }

        if (isDisallowedTcpPeer()) {
          socket.destroy();

          return;
        }

        connections.add(socket);

        socket.once(
          "close",
          /** Remove the closed socket from the shared connection set. */
          function forgetClosedSocket() {
            return connections.delete(socket);
          },
        );
      },
    );

    return server;
  }

  /** Enable access only with a nonempty credential, disconnect clients, and return activation status. */
  function enable() {
    active = token !== "";

    disconnect();

    return active;
  }

  return {
    listener,
    /** Return the current shared credential in a redacted wrapper. */
    credential: () => Redacted.make(token),
    enable,
    disable,
    rotate,
  };
}

/** A successful bind is the startup lease, including across independent processes. */
export async function listen(server: Server, options: ListenOptions) {
  server.listen({
    ...options,
    exclusive: true,
  });

  await once(server, "listening");
}

/** Release the address even if a client has sent only part of its request. */
export function stop(server: Server) {
  return new Promise<void>(
    /** Stop accepting connections and close existing connections without waiting for requests to finish. */
    function beginServerShutdown(resolve, reject) {
      server.close(
        /** Resolve the shutdown promise on success or reject it with the server's close error. */
        function reportShutdownOutcome(error) {
          return error ? reject(error) : resolve();
        },
      );

      server.closeAllConnections();
    },
  );
}
