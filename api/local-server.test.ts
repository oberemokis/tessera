import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import { bearer, connect, fixture, leaveSocket, open, status, stop } from "./local-fixture.ts";
import { serveLocal, type LocalServer } from "./local-server.ts";

let context: Awaited<ReturnType<typeof fixture>>;

beforeEach(async () => {
  context = await fixture();
});

afterEach(() => context.remove());

function singleWinner() {
  return Effect.gen(function* () {
    const attempt = Effect.result(open(context.settings));
    const starts = yield* Effect.all([attempt, attempt], { concurrency: 2 });
    const winners = starts.filter(Result.isSuccess);

    expect(winners).toHaveLength(1);
    expect(starts.filter(Result.isFailure).map((failed) => failed.failure.reason)).toEqual([
      "busy",
    ]);

    const winner = winners.at(0)?.success;
    if (!winner) throw Error("No server");

    return winner;
  });
}

function firstIdentity() {
  return Effect.scoped(
    Effect.gen(function* () {
      const winner = yield* singleWinner();

      expect(yield* status(winner, { transport: "ipc" })).toBe(200);
      expect(yield* status(winner, { origin: "Origin: " + winner.origin })).toBe(200);

      return bearer(winner);
    }),
  );
}

it.effect("only one start can serve, and releasing it permits a fresh identity", () =>
  Effect.gen(function* () {
    const previous = yield* firstIdentity();
    const next = yield* open(context.settings);

    expect(yield* status(next, { authorization: "Authorization: " + previous })).toBe(401);
    expect(yield* status(next)).toBe(200);
  }),
);

function revokeStream(server: LocalServer, transport: "tcp" | "ipc") {
  return Effect.gen(function* () {
    const stream = yield* Effect.promise(() => connect(server, { target: "/stream", transport }));
    const [chunk] = yield* Effect.promise(() => once(stream, "data"));
    expect(String(chunk)).toContain("200 OK");

    const closed = once(stream, "close");
    yield* server.rotate();

    yield* Effect.promise(() => closed);
  });
}

it.effect("rotation cuts off both transports and requires a fresh bearer on reconnect", () =>
  Effect.gen(function* () {
    const server = yield* open(context.settings);
    expect(JSON.stringify(server).includes(bearer(server).slice(7))).toBe(false);

    for (const transport of ["ipc", "tcp"] as const) {
      const previous = bearer(server);
      yield* revokeStream(server, transport);

      expect(yield* status(server, { transport, authorization: "" })).toBe(401);
      expect(
        yield* status(server, { transport, authorization: "Authorization: " + previous }),
      ).toBe(401);
      expect(yield* status(server, { transport })).toBe(200);
    }
  }),
);

function blockedResponse() {
  const started = Promise.withResolvers<void>();
  const server = serveLocal(context.settings, (request, response) => {
    if (request.url === "/blocked") {
      // Exceed both the pipe buffer and the relay's TCP buffer.
      response.end(Buffer.alloc(8 * 1024 * 1024));
      started.resolve();
      return;
    }

    response.writeHead(204).end();
  });

  return { server, writing: started.promise };
}

it.effect("a client that stops reading cannot hold IPC across credential rotation", () =>
  Effect.gen(function* () {
    const { server, writing } = blockedResponse();
    const local = yield* server;
    const client = yield* Effect.promise(() =>
      connect(local, { target: "/blocked", transport: "ipc" }),
    );
    client.pause();

    try {
      yield* Effect.promise(() => writing);
      yield* local.rotate();

      expect(yield* status(local, { transport: "ipc" })).toBe(204);
    } finally {
      client.destroy();
    }
  }),
);

it.effect("checks identity before inviting a body and rejects hidden duplicate credentials", () =>
  Effect.gen(function* () {
    const server = yield* open(context.settings);
    const duplicate = "Authorization: " + bearer(server);

    expect(yield* status(server, { authorization: "", extra: "Expect: 100-continue" })).toBe(401);
    expect(yield* status(server, { extra: "X:x\r\n".repeat(1100) + duplicate })).toBe(401);
    expect(yield* status(server, { transport: "ipc", origin: "Origin: null" })).toBe(403);
  }),
);

it.effect("refuses ambiguous headers, foreign origins, alternate hosts and proxy targets", () =>
  Effect.gen(function* () {
    const server = yield* open(context.settings);
    const origin = "Origin: " + server.origin;
    const host = new URL(server.origin).host;

    for (const invalid of [
      { host: "localhost:" + context.settings.port },
      { host: "127.0.0.1" },
      { extra: "Host: " + host },
      { origin: "Origin: null" },
      { origin: origin + ".example.org" },
      { origin, extra: origin },
      { target: "http://example.org/" },
      { target: "//example.org/" },
    ]) {
      expect(yield* status(server, invalid)).toBe(403);
    }

    expect(yield* status(server, { origin })).toBe(200);
  }),
);

it.effect("refuses non-loopback or ephemeral binds before startup", () =>
  Effect.gen(function* () {
    for (const edit of [{ host: "0.0.0.0" }, { host: "::" }, { host: "localhost" }, { port: 0 }]) {
      const error = yield* Effect.flip(open({ ...context.settings, ...edit }));
      expect(error.reason).toBe("invalid");
    }

    expect(yield* status(yield* open(context.settings))).toBe(200);
  }),
);

const unix = it.effect.runIf(process.platform !== "win32");

unix("two recoveries of a stale endpoint leave one live private socket", () =>
  Effect.gen(function* () {
    leaveSocket(context.path);

    const owner = yield* singleWinner();

    const info = lstatSync(owner.path);
    expect(info.isSocket()).toBe(true);
    expect(info.mode & 0o777).toBe(0o600);
    expect(info.uid).toBe(process.geteuid?.());
    expect(Buffer.byteLength(owner.path)).toBeLessThan(104);
    expect(yield* status(owner, { transport: "ipc" })).toBe(200);
  }),
);

function pairSocket(name: string) {
  const draft = join(context.directory, name);
  leaveSocket(draft);
  linkSync(draft, context.path);

  return draft;
}

unix("an interrupted publication recovers the linked draft and its stale endpoint", () =>
  Effect.gen(function* () {
    const draft = pairSocket(`.t${context.settings.port}-0123456789`);
    const server = yield* open(context.settings);

    expect(existsSync(draft)).toBe(false);
    expect(lstatSync(server.path).nlink).toBe(1);
    expect(yield* status(server, { transport: "ipc" })).toBe(200);
  }),
);

unix("an unrelated hard link to a stale socket is never reclaimed", () =>
  Effect.gen(function* () {
    const other = pairSocket(`.t${context.settings.port + 1}-0123456789`);

    expect((yield* Effect.flip(open(context.settings))).reason).toBe("unsafe");
    expect(lstatSync(other).nlink).toBe(2);
    expect(lstatSync(context.path).ino).toBe(lstatSync(other).ino);
  }),
);

unix("an existing listener survives the probe and a failed start releases its port", () =>
  Effect.gen(function* () {
    const live = createServer((client) => client.end()).listen(context.path);
    yield* Effect.promise(() => once(live, "listening"));

    const identity = lstatSync(context.path).ino;
    try {
      expect((yield* Effect.flip(open(context.settings))).reason).toBe("busy");
      expect(lstatSync(context.path).ino).toBe(identity);
    } finally {
      yield* Effect.promise(() => stop(live));
    }

    const server = yield* open(context.settings);
    expect(yield* status(server, { transport: "ipc" })).toBe(200);
  }),
);

unix("shared directories, overlong paths and non-socket occupants are never reclaimed", () =>
  Effect.gen(function* () {
    const { directory, path, settings } = context;
    const long = { ...settings, directory: directory + "/é".repeat(55) };
    expect((yield* Effect.flip(open(long))).reason).toBe("invalid");

    chmodSync(directory, 0o755);
    expect((yield* Effect.flip(open(settings))).reason).toBe("unsafe");
    chmodSync(directory, 0o700);

    writeFileSync(path, "user contents");
    expect((yield* Effect.flip(open(settings))).reason).toBe("unsafe");
    expect(readFileSync(path, "utf8")).toBe("user contents");

    unlinkSync(path);
    symlinkSync(join(directory, "absent"), path);
    expect((yield* Effect.flip(open(settings))).reason).toBe("unsafe");
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
  }),
);

unix("a private leaf inside a replaceable directory is unsafe", () =>
  Effect.gen(function* () {
    const leaf = join(context.directory, "a");
    mkdirSync(leaf, { mode: 0o700 });
    chmodSync(context.directory, 0o777);

    const error = yield* Effect.flip(open({ ...context.settings, directory: leaf }));
    expect(error.reason).toBe("unsafe");
  }),
);

unix("closing a server preserves a replacement at its former address", () =>
  Effect.gen(function* () {
    yield* Effect.scoped(
      Effect.gen(function* () {
        const server = yield* open(context.settings);
        unlinkSync(server.path);
        writeFileSync(server.path, "replacement");
      }),
    );

    expect(readFileSync(context.path, "utf8")).toBe("replacement");
  }),
);
