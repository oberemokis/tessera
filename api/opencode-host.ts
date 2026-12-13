import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { on } from "node:events";
import { NodeRuntime } from "@effect/platform-node";
import { Effect, Logger, Option, Schema as S, Stream } from "effect";
import { transport } from "./client.ts";
import { openCodeClient } from "./opencode-client.ts";

const request = S.Struct({
  id: S.String.check(S.isUUID()),
  directory: S.NonEmptyString,
  command: S.NonEmptyString,
  text: S.String,
});

// Do not copy the parent environment into the service, plugins or their tools.
function environment() {
  const { PATH, HOME, XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_CACHE_HOME, XDG_STATE_HOME } =
    process.env;

  return {
    PATH,
    HOME,
    XDG_CONFIG_HOME,
    XDG_DATA_HOME,
    XDG_CACHE_HOME,
    XDG_STATE_HOME,
    TESSERA_OPENCODE: "1",
  };
}

function checkVersion(env: NodeJS.ProcessEnv) {
  const version = execFileSync("opencode", ["--version"], {
    env,
    encoding: "utf8",
    timeout: 10000,
  });

  if (version.trim() !== "opencode v2.5.1") throw Error("Unsupported OpenCode version");
}

function stopService(child: ChildProcess) {
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));

  return Effect.promise(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return closed;

    child.stdin?.end();
    const timeout = setTimeout(() => child.kill("SIGKILL"), 2000);

    await closed;
    clearTimeout(timeout);
  });
}

function launch(password: string) {
  const env = environment();
  checkVersion(env);

  // The pinned stdio mode removes the password before loading plugins and exits on EOF.
  const args = ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"];
  const child = spawn("opencode", args, {
    env: { ...env, OPENCODE_PASSWORD: password },
    stdio: ["pipe", "inherit", "inherit", "ipc"],
  });

  return { child, stop: stopService(child) };
}

function answer(child: ChildProcess, id: string, result: object) {
  // A disappearing plugin cannot roll back a commit. Its retry carries the same request ID.
  if (child.connected) child.send({ id, result }, () => {});
}

const decode = S.decodeUnknownOption(request, { onExcessProperty: "error" });

function dispatch(child: ChildProcess, run: Effect.Success<typeof openCodeClient>) {
  const directory = process.cwd();

  return Effect.fn(function* (input: unknown) {
    const message = decode(input);
    if (Option.isNone(message)) return;

    const { id, directory: workspace, command, text } = message.value;
    if (workspace !== directory) return answer(child, id, { error: "forbidden" });
    if (Buffer.byteLength(text) > 65536) return answer(child, id, { error: "invalid" });

    const result = yield* run(command, text);
    answer(child, id, result);
  });
}

const main = Effect.gen(function* () {
  const password = process.env.OPENCODE_PASSWORD;
  if (!password || password.trim().length < 32) return yield* Effect.fail("invalid");

  const run = yield* openCodeClient;
  const { child } = yield* Effect.acquireRelease(
    Effect.sync(() => launch(password)),
    (host) => host.stop,
  );

  const handle = dispatch(child, run);
  const messages = on(child, "message", { close: ["close"] });

  yield* Stream.fromAsyncIterable(messages, () => "disconnected").pipe(
    Stream.mapEffect(([message]) => handle(message), { concurrency: 8 }),
    Stream.runDrain,
  );

  process.exitCode = child.exitCode ?? 1;
}).pipe(Effect.scoped, Effect.provide(transport), Effect.provide(Logger.layer([])));

NodeRuntime.runMain(main, { disableErrorReporting: true });
