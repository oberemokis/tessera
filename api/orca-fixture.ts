import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { Effect, Redacted, Schedule, Schema as S } from "effect";
import type { Connection } from "./cli-fixture.ts";
import { fixture, stop } from "./local-fixture.ts";

const execute = promisify(execFile);
const ok = S.Struct({ ok: S.Literal(true) });
const status = S.Struct({
  ...ok.fields,
  result: S.Struct({ runtime: S.Struct({ reachable: S.Literal(true) }) }),
});
const created = S.Struct({
  ...ok.fields,
  result: S.Struct({ terminal: S.Struct({ handle: S.NonEmptyString }) }),
});

function executable() {
  const binary = process.env.TESSERA_TEST_ORCA;
  if (!binary || !isAbsolute(binary)) throw Error("Set TESSERA_TEST_ORCA to the Orca executable");

  return binary;
}

function launch(directory: string) {
  const binary = executable();
  const profile = join(directory, "profile");
  const env = {
    HOME: directory,
    SHELL: "/bin/sh",
    PATH: process.env.PATH,
    ORCA_USER_DATA_PATH: profile,
  };
  const args = ["serve", "--bind", "127.0.0.1", "--port", "0", "--no-pairing", "--json"];
  const child = spawn(binary, args, { env, cwd: directory, stdio: "ignore" });
  const closed = once(child, "close").catch(() => undefined);

  function command<A>(schema: S.ConstraintDecoder<A>, ...args: string[]) {
    return Effect.tryPromise({
      try: async (signal) => {
        const { stdout } = await execute(binary, [...args, "--json"], {
          env,
          cwd: directory,
          timeout: 8000,
          signal,
        });

        return S.decodeUnknownSync(schema)(JSON.parse(stdout));
      },
      catch: () => Error("Orca " + args[0] + " failed"),
    });
  }

  const shutdown = Effect.promise(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });

  return { binary, profile, command, shutdown };
}

type Runtime = ReturnType<typeof launch>;
const temporary = Effect.acquireRelease(Effect.promise(fixture), (place) =>
  Effect.sync(place.remove),
);

/** Register only a disposable repository with an isolated, loopback-only Orca runtime. */
export const orca = Effect.fn(function* (repository: string) {
  const { directory } = yield* temporary;
  const runtime = yield* Effect.acquireRelease(
    Effect.sync(() => launch(directory)),
    (child) => child.shutdown,
  );

  yield* runtime
    .command(status, "status")
    .pipe(Effect.retry({ schedule: Schedule.spaced(150), times: 15 }));

  yield* runtime.command(ok, "repo", "add", "--path", repository);

  return runtime;
});

function quote(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function create(runtime: Runtime, root: string, path: string) {
  const command = [process.execPath, join(import.meta.dirname, "orca-driver.ts"), path]
    .map(quote)
    .join(" ");

  return runtime.command(
    created,
    "terminal",
    "create",
    "--worktree",
    "path:" + root,
    "--keep-open",
    "--command",
    command,
  );
}

async function listen(path: string) {
  let driver: Socket | undefined;
  const channel = Promise.withResolvers<Socket>();
  const server = createServer((socket) => {
    driver = socket;
    channel.resolve(socket);
  });
  server.maxConnections = 1;

  server.listen(path);
  await once(server, "listening");

  // A PTY may connect even if the terminal creation response is lost.
  function close() {
    driver?.destroy();

    return stop(server);
  }

  return { close, channel: channel.promise };
}

function commands(socket: Socket, { binary, profile }: Runtime, checkout: string) {
  const lines = createInterface({ input: socket, signal: AbortSignal.timeout(90000) })[
    Symbol.asyncIterator
  ]();

  return (server: Connection, args: string[], root = checkout) =>
    Effect.promise(async (): Promise<unknown> => {
      const token = Redacted.value(server.token);
      const input = { args, root, binary, profile, origin: server.origin, token };
      socket.write(JSON.stringify(input) + "\n");

      const next = await lines.next();
      if (next.done) throw Error("Orca driver disconnected");

      return JSON.parse(next.value);
    });
}

/** Run real CLI processes inside a PTY at this checkout. Close the terminal on disconnect. */
export const orcaTerminal = Effect.fn(function* (runtime: Runtime, root: string) {
  const { directory } = yield* temporary;
  const path = join(directory, "io");
  const listener = yield* Effect.acquireRelease(
    Effect.promise(() => listen(path)),
    (listener) => Effect.promise(listener.close),
  );

  yield* Effect.acquireRelease(create(runtime, root, path), ({ result }) =>
    runtime
      .command(ok, "terminal", "close", "--terminal", result.terminal.handle)
      .pipe(Effect.orDie),
  );

  const socket = yield* Effect.promise(() => listener.channel).pipe(Effect.timeout(12000));

  return commands(socket, runtime, root);
});
