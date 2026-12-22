import { spawn } from "node:child_process";
import type { once } from "node:events";
import { createInterface } from "node:readline";
import { Effect, Redacted, Schema as S } from "effect";
import { expect } from "vitest";
import { childExit, type Connection, stopChild } from "./cli-fixture.ts";

/** Callers identify JSON-RPC requests with strings or numbers. */
type Id =
  /** Callers supply a textual identifier to correlate requests and replies. */
  | string
  /** Callers supply a numeric identifier to correlate requests and replies. */
  | number;

/** Decode a JSON-RPC reply while preserving its request ID and raw result or error. */
const response = S.fromJsonString(
  S.Struct({
    /** Replies must declare JSON-RPC protocol version 2.0. */
    jsonrpc: S.Literal("2.0"),

    /** Replies carry a string, numeric, or null identifier. */
    id: S.Union([
      /** Clients correlate the reply using a textual request identifier. */
      S.String,
      /** Clients correlate the reply using a numeric request identifier. */
      S.Number,
      /** Replies may explicitly carry null instead of a request identifier. */
      S.Null,
    ]),

    /** Replies may include a result of any type. */
    result: S.optionalKey(S.Unknown),

    /** Replies may include error details of any type. */
    error: S.optionalKey(S.Unknown),
  }),
);

/** Launch MCP with only session and scope variables and a 15-second timeout. */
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

/** Return the MCP server's status and diagnostics once its streams close. */
function childExitReport([code, signal]: Awaited<ReturnType<typeof once>>, diagnostics: string) {
  return {
    code,
    signal,
    diagnostics,
  };
}

/** Provide request, reply, and shutdown controls over the child's standard streams. */
function peer(child: ReturnType<typeof launch>) {
  const lines = createInterface({
    input: child.stdout,
  })[Symbol.asyncIterator]();

  const closed = childExit(child, childExitReport);

  /** Write raw text to the child's standard input without adding a newline. */
  function write(bytes: string) {
    return Effect.sync(
      /** Send the supplied text unchanged to the child's standard input. */
      function writeChildInput() {
        child.stdin.write(bytes);
      },
    );
  }

  /** Send one newline-terminated JSON-RPC message, omitting the identifier when unspecified. */
  function send(
    method: string,
    params: unknown,
    id?:
      /** Callers include a textual or numeric identifier for a request. */
      | Id
      /** Callers can explicitly send a null identifier rather than omit it. */
      | null,
  ) {
    return write(
      JSON.stringify({
        jsonrpc: "2.0",
        method,
        params,
        id,
      }) + "\n",
    );
  }

  /** Decode the next reply and require its identifier to match exactly. */
  const receive = Effect.fn(function* (
    id:
      /** Callers expect the reply to carry their string or numeric identifier. */
      | Id
      /** Callers require the next reply to carry an explicit null identifier. */
      | null,
  ) {
    const line = yield* Effect.promise(
      /** Read the next line from the child's standard output. */
      function readReplyLine() {
        return lines.next();
      },
    );

    const reply = yield* S.decodeUnknownEffect(response)(line.value);

    /** The reply must preserve the expected identifier's value and type. */
    function expectMatchingReplyId(observed: unknown, expected: unknown) {
      expect(observed).toBe(expected);
    }

    expectMatchingReplyId(reply.id, id);

    return reply;
  });

  /** Send a request with empty parameters by default and await its matching reply. */
  const request = Effect.fn(function* (id: Id, method: string, params: unknown = {}) {
    yield* send(method, params, id);

    return yield* receive(id);
  });

  /** Request a named MCP tool with the supplied arguments and request identifier. */
  function call(id: Id, name: string, args: unknown) {
    return request(id, "tools/call", {
      name,
      arguments: args,
    });
  }

  const finish = Effect.promise(
    /** Close standard input, collect leftover output lines, and return exit details and diagnostics. */
    async function finishChildSession() {
      child.stdin.end();

      // A leftover line could be a cancelled reply or a diagnostic on the protocol channel.
      const extra = [];

      for await (const line of lines) {
        extra.push(line);
      }

      return {
        ...(await closed),
        extra,
      };
    },
  );

  const stop = stopChild(child, closed);

  return {
    write,
    send,
    receive,
    request,
    call,
    finish,
    stop,
  };
}

/** Run the stdio process with only the trusted session and tool scope in its environment. */
export function adapter(server: Connection, scope: unknown) {
  return Effect.acquireRelease(
    Effect.sync(
      /** Launch the scoped MCP child and expose its messaging and shutdown controls. */
      function openAdapterSession() {
        return peer(launch(server, scope));
      },
    ),

    /** Stop the adapter child when the owning scope ends. */
    function releaseAdapterChild(child) {
      return child.stop;
    },
  );
}

/** Negotiate a session before issuing requests on the same pair of pipes. */
export const connect = Effect.fn(function* (server: Connection, scope: unknown) {
  const child = yield* adapter(server, scope);

  const protocolVersion = "2025-11-25";

  const hello = yield* child.request(0, "initialize", {
    protocolVersion,
    clientInfo: {
      name: "test",
      version: "1",
    },
    capabilities: {},
  });

  /** Initialization must identify tessera, confirm protocol 2025-11-25, and advertise tool support. */
  function expectTesseraToolSupport(observed: unknown, expected: object) {
    expect(observed).toMatchObject(expected);
  }

  expectTesseraToolSupport(hello.result, {
    protocolVersion,
    serverInfo: {
      name: "tessera",
    },
    capabilities: {
      tools: {},
    },
  });

  yield* child.send("notifications/initialized", {});

  return child;
});
