import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { ListenOptions, Socket } from "node:net";
import { Data, Redacted } from "effect";

/** Keep system errors, paths and credentials out of startup failures. */
export class LocalServerError extends Data.TaggedError("LocalServerError")<{
  readonly reason: "invalid" | "busy" | "unsafe" | "unavailable";
}> {}

/** A trusted HTTP adapter still has to authorize the application operation. */
export type LocalHandler = (
  request: IncomingMessage,
  response: ServerResponse,
) => void | Promise<void>;

export function hasCode(error: unknown, code: string) {
  return error instanceof Error && "code" in error && error.code === code;
}

function allowedTarget(request: IncomingMessage, authority: string) {
  const { host, origin } = request.headersDistinct;
  if (host?.length !== 1 || host[0] !== authority) return false;
  if (origin && (origin.length !== 1 || origin[0] !== "http://" + authority)) return false;

  // Only origin-form request targets may reach a local handler.
  const path = request.url;
  return path?.startsWith("/") && !path.startsWith("//") && !path.includes("\\");
}

function authenticated(request: IncomingMessage, token: string) {
  const values = request.headersDistinct.authorization;
  if (values?.length !== 1 || !values[0]) return false;

  const supplied = Buffer.from(values[0]);
  const expected = Buffer.from("Bearer " + token);

  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function consumeCredential(request: IncomingMessage) {
  delete request.headers.authorization;
  delete request.headersDistinct.authorization;

  const raw = request.rawHeaders;
  const index = raw.findIndex((value, i) => i % 2 === 0 && value.toLowerCase() === "authorization");
  raw.splice(index, 2);
}

function reject(response: ServerResponse, status: number) {
  response.writeHead(status, { connection: "close" });
  response.end();
}

async function dispatch(request: IncomingMessage, response: ServerResponse, handle: LocalHandler) {
  consumeCredential(request);

  try {
    await handle(request, response);
  } catch {
    if (response.headersSent) response.destroy();
    else reject(response, 500);
  }
}

function credential() {
  return randomBytes(32).toString("base64url");
}

/** Share one credential generation across IPC and TCP, including open streams. */
export function boundary(authority: string, handle: LocalHandler) {
  const connections = new Set<Socket>();
  let token = credential();
  let active = false;

  function disconnect() {
    for (const socket of connections) socket.destroy();
  }

  function disable() {
    active = false;
    token = "";
    disconnect();
  }

  function rotate() {
    if (!active) throw new LocalServerError({ reason: "unavailable" });

    token = credential();
    disconnect();
  }

  function accept(request: IncomingMessage, response: ServerResponse) {
    if (request.socket.destroyed) return;

    response.setHeader("cache-control", "no-store");
    if (!active) return reject(response, 503);
    if (!allowedTarget(request, authority)) return reject(response, 403);
    if (!authenticated(request, token)) return reject(response, 401);

    if (request.headers.expect) response.writeContinue();
    return dispatch(request, response, handle);
  }

  function listener(transport: "tcp" | "unix") {
    const server = createServer({ maxHeaderSize: 16384 }, accept);

    // Check credentials before Node invites the client to upload the body.
    server.on("checkContinue", accept);
    server.on("error", disable);

    // Keep duplicate security fields visible even after many small headers.
    server.maxHeadersCount = 0;
    server.on("connection", (socket) => {
      if (transport === "tcp" && socket.remoteAddress !== "127.0.0.1") {
        socket.destroy();
        return;
      }

      connections.add(socket);
      socket.once("close", () => connections.delete(socket));
    });

    return server;
  }

  function enable() {
    active = token !== "";
    disconnect();

    return active;
  }

  return { listener, credential: () => Redacted.make(token), enable, disable, rotate };
}

/** A successful bind is the startup lease, including across independent processes. */
export async function listen(server: Server, options: ListenOptions) {
  server.listen({ ...options, exclusive: true });
  await once(server, "listening");
}

/** Release the address even if a client has sent only part of its request. */
export function stop(server: Server) {
  return new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  });
}
