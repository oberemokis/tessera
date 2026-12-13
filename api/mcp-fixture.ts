import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { Effect, Redacted, Schema as S } from "effect";
import { expect } from "vitest";
import type { Connection } from "./cli-fixture.ts";

type Id = string | number;

const response = S.fromJsonString(
  S.Struct({
    jsonrpc: S.Literal("2.0"),
    id: S.Union([S.String, S.Number, S.Null]),
    result: S.optionalKey(S.Unknown),
    error: S.optionalKey(S.Unknown),
  }),
);

function launch({ origin, token, socket }: Connection, scope: unknown) {
  return spawn(process.execPath, ["api/mcp.ts"], {
    env: {
      TESSERA_ORIGIN: origin,
      TESSERA_SOCKET: socket,
      TESSERA_TOKEN: Redacted.value(token),
      TESSERA_MCP_SCOPE: JSON.stringify(scope),
    },
    stdio: "pipe",
    timeout: 15000,
  });
}

function processExit(child: ReturnType<typeof launch>) {
  let diagnostics = "";

  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    diagnostics += chunk;
  });

  return once(child, "close").then(([code, signal]) => ({ code, signal, diagnostics }));
}

function peer(child: ReturnType<typeof launch>) {
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const closed = processExit(child);

  function write(bytes: string) {
    return Effect.sync(() => {
      child.stdin.write(bytes);
    });
  }

  function send(method: string, params: unknown, id?: Id | null) {
    return write(JSON.stringify({ jsonrpc: "2.0", method, params, id }) + "\n");
  }

  const receive = Effect.fn(function* (id: Id | null) {
    const line = yield* Effect.promise(() => lines.next());
    const reply = yield* S.decodeUnknownEffect(response)(line.value);

    expect(reply.id).toBe(id);
    return reply;
  });

  const request = Effect.fn(function* (id: Id, method: string, params: unknown = {}) {
    yield* send(method, params, id);

    return yield* receive(id);
  });

  function call(id: Id, name: string, args: unknown) {
    return request(id, "tools/call", { name, arguments: args });
  }

  const finish = Effect.promise(async () => {
    child.stdin.end();

    // A leftover line could be a cancelled reply or a diagnostic on the protocol channel.
    const extra = [];
    for await (const line of lines) extra.push(line);

    return { ...(await closed), extra };
  });

  const stop = Effect.promise(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });

  return { write, send, receive, request, call, finish, stop };
}

/** Run the stdio process with only the trusted session and tool scope in its environment. */
export function adapter(server: Connection, scope: unknown) {
  return Effect.acquireRelease(
    Effect.sync(() => peer(launch(server, scope))),
    (child) => child.stop,
  );
}

/** Negotiate a session before issuing requests on the same pair of pipes. */
export const connect = Effect.fn(function* (server: Connection, scope: unknown) {
  const child = yield* adapter(server, scope);
  const protocolVersion = "2025-11-25";
  const hello = yield* child.request(0, "initialize", {
    protocolVersion,
    clientInfo: { name: "test", version: "1" },
    capabilities: {},
  });

  expect(hello.result).toMatchObject({
    protocolVersion,
    serverInfo: { name: "tessera" },
    capabilities: { tools: {} },
  });

  yield* child.send("notifications/initialized", {});

  return child;
});
