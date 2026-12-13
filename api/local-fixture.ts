import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Redacted } from "effect";
import { serveLocal, type LocalServer } from "./local-server.ts";

export function stop(server: Server) {
  return new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

async function freePort() {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");

  try {
    const address = probe.address();
    if (!address || typeof address === "string") throw Error("No TCP address");

    return address.port;
  } finally {
    await stop(probe);
  }
}

export async function fixture() {
  const port = await freePort();
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "api-")));
  const tcp = { host: "127.0.0.1", port };
  const settings = process.platform === "win32" ? tcp : { ...tcp, directory };

  return {
    settings,
    directory,
    path: join(directory, `tessera-${port}.sock`),
    remove: () => rmSync(directory, { recursive: true, force: true }),
  };
}

export function leaveSocket(path: string) {
  // Exit without closing the listener, as after a process crash.
  const crash = `
    const socket = process.argv[1]
    require("node:net").createServer().listen(socket, () => {
      require("node:fs").chmodSync(socket, 0o600)
      process.exit(0)
    })
  `;

  execFileSync(process.execPath, ["-e", crash, path], { env: {} });
}

export function open(settings: unknown) {
  return serveLocal(settings, (request, response) => {
    const exposed =
      request.headers.authorization ||
      request.headersDistinct.authorization ||
      request.rawHeaders.some((value) => value.toLowerCase() === "authorization");

    response.writeHead(exposed ? 500 : 200);
    response.write("accepted");

    if (request.url !== "/stream") response.end();
  });
}

type Request = {
  transport?: "ipc" | "tcp";
  host?: string;
  origin?: string;
  authorization?: string;
  extra?: string;
  target?: string;
};

export function bearer(server: LocalServer) {
  return "Bearer " + Redacted.value(server.token);
}

export async function connect(server: LocalServer, options: Request = {}) {
  const { host, port } = new URL(server.origin);
  const target =
    options.transport === "ipc" ? { path: server.path } : { port: Number(port), host: "127.0.0.1" };
  const socket = createConnection(target);

  socket.setTimeout(3000, () => socket.destroy(Error("Request timed out")));
  await once(socket, "connect");

  const headers = [
    `GET ${options.target ?? "/"} HTTP/1.1`,
    "Host: " + (options.host ?? host),
    "Connection: close",
    options.origin,
    options.authorization ?? "Authorization: " + bearer(server),
    options.extra,
  ];
  socket.write(headers.filter(Boolean).join("\r\n") + "\r\n\r\n");

  return socket;
}

export function status(server: LocalServer, options?: Request) {
  return Effect.promise(async () => {
    const socket = await connect(server, options);
    let response = "";

    for await (const chunk of socket) response += chunk;

    return Number(response.split(" ")[1]);
  });
}
