import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type IncomingMessage, request, type ServerResponse } from "node:http";
import { createInterface } from "node:readline";
import { Effect, Redacted } from "effect";
import type { LocalServer } from "./local-server.ts";

export type Connection = Pick<LocalServer, "origin" | "token"> & { readonly socket?: string };

function launch({ origin, token, socket }: Connection, args: string[]) {
  const child = spawn(process.execPath, ["api/cli.ts", ...args], {
    env: {
      TESSERA_ORIGIN: origin,
      TESSERA_TOKEN: Redacted.value(token),
      TESSERA_SOCKET: socket,
    },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15000,
  });

  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });

  const closed = once(child, "close").then(([code, signal]) => ({ code, signal, stderr }));

  return {
    next: Effect.promise(async (): Promise<unknown> => {
      const line = await lines.next();
      return line.done ? undefined : JSON.parse(line.value);
    }),
    remaining: Effect.promise(async () => {
      const remaining = [];
      for await (const line of lines) remaining.push(line);

      return remaining;
    }),
    exit: Effect.promise(() => closed),
    stop: Effect.promise(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }),
  };
}

/** Run the real CLI with only this session in its environment, terminating it on scope exit. */
export function terminal(server: Connection, args: string[]) {
  return Effect.acquireRelease(
    Effect.sync(() => launch(server, args)),
    (child) => child.stop,
  );
}

function interruptedRelay(server: LocalServer) {
  let cut = () => {};
  let loseReceipt = true;
  const host = new URL(server.origin).host;

  function forward(path: string | undefined, response: IncomingMessage, outgoing: ServerResponse) {
    response.on("error", () => outgoing.destroy());

    // Observe the committed receipt upstream but lose it before the CLI reads any bytes.
    if (loseReceipt && path === "/v1/start" && response.statusCode === 200) {
      loseReceipt = false;
      outgoing.destroy();
      return;
    }

    cut = () => outgoing.destroy();
    outgoing.writeHead(response.statusCode ?? 500, response.headers);
    response.pipe(outgoing);
  }

  const relay = createServer((incoming, outgoing) => {
    const headers = { ...incoming.headers, host };
    const upstream = request(server.origin + incoming.url, { headers, method: incoming.method });

    upstream.on("error", () => outgoing.destroy());
    outgoing.on("close", () => upstream.destroy());
    upstream.on("response", (response) => forward(incoming.url, response, outgoing));

    incoming.pipe(upstream);
  });

  return { relay, cut: () => cut(), lostReceipt: () => !loseReceipt };
}

async function interruptible(server: LocalServer) {
  const { relay, cut, lostReceipt } = interruptedRelay(server);

  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");

  const address = relay.address();
  if (!address || typeof address === "string") throw Error("No TCP address");

  return {
    origin: `http://127.0.0.1:${address.port}`,
    token: server.token,
    cut,
    lostReceipt,
    close() {
      relay.close();
      relay.closeAllConnections();
    },
  };
}

/** Cut the client connection without changing server grants or journal contents. */
export function interruptedConnection(server: LocalServer) {
  return Effect.acquireRelease(
    Effect.promise(() => interruptible(server)),
    (relay) => Effect.sync(relay.close),
  );
}
