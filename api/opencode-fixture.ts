import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenCode } from "@opencode/client";
import { Effect, Redacted } from "effect";
import type { Connection } from "./cli-fixture.ts";

const directory = Effect.acquireRelease(
  Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), "opencode-client-")))),
  (home) => Effect.sync(() => rmSync(home, { recursive: true, force: true })),
);

// Observe the environment inside the real plugin host, including each location reload.
function auditPlugin(home: string) {
  const path = join(home, "audit");
  mkdirSync(path);

  const audit = `
    import { Plugin } from "@opencode/plugin"
    import { execFileSync } from "node:child_process"
    import { appendFileSync } from "node:fs"

    const keys = [
      "TESSERA_TOKEN", "TESSERA_ORIGIN", "TESSERA_SOCKET", "TESSERA_OPENCODE_SCOPE",
      "OPENCODE_PASSWORD", "OPENCODE_SERVER_PASSWORD"
    ]

    function childExposure() {
      const probe = 'if (process.argv.slice(1).some(key => key in process.env)) process.stdout.write("child")'

      return execFileSync(${JSON.stringify(process.execPath)}, ["-e", probe, ...keys], {
        encoding: "utf8",
        timeout: 5000
      })
    }

    export default Plugin.define({
      id: "observe-environment",
      setup() {
        const direct = keys.some(key => key in process.env) ? "plugin" : ""
        const exposure = direct + childExposure()

        appendFileSync(${JSON.stringify(join(home, "loads"))}, exposure || ".")
      }
    })`;

  writeFileSync(join(path, "index.ts"), audit);
  return path;
}

function configure(home: string) {
  const config = join(home, "config", "opencode");
  const cwd = join(home, "workspace");

  mkdirSync(cwd);
  mkdirSync(config, { recursive: true });

  const plugins = [auditPlugin(home), join(import.meta.dirname, "opencode")];
  writeFileSync(join(config, "opencode.jsonc"), JSON.stringify({ plugins }));

  return cwd;
}

type Principal = { actorId: string; projectId: string };

function start(
  home: string,
  server: Connection,
  scope: Principal,
  password: string,
  checkout?: string,
) {
  const fallback = configure(home);

  return spawn(process.execPath, [join(import.meta.dirname, "opencode-host.ts")], {
    cwd: checkout ?? fallback,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: join(home, "config"),
      XDG_DATA_HOME: join(home, "data"),
      XDG_CACHE_HOME: join(home, "cache"),
      XDG_STATE_HOME: join(home, "state"),
      OPENCODE_PASSWORD: password,
      TESSERA_ORIGIN: server.origin,
      TESSERA_TOKEN: Redacted.value(server.token),
      TESSERA_SOCKET: server.socket,
      TESSERA_OPENCODE_SCOPE: JSON.stringify(scope),
    },
  });
}

type Host = ReturnType<typeof start>;

function observe(child: Host) {
  let log = "";

  const ready = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("OpenCode did not start")), 15000);

    function stopped() {
      clearTimeout(timer);
      reject(Error("OpenCode host stopped"));
    }

    child.once("error", stopped);
    child.once("exit", stopped);

    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8").on("data", (chunk: string) => {
        log += chunk;
        const url = log.match(/http:\/\/127\.0\.0\.1:\d+/u)?.[0];

        if (!url) return;
        clearTimeout(timer);
        resolve(url);
      });
    }
  });

  return { ready, log: () => log };
}

function launch(home: string, server: Connection, scope: Principal, checkout?: string) {
  const password = crypto.randomUUID();
  const authorization = "Basic " + Buffer.from("opencode:" + password).toString("base64");
  const secrets = [Redacted.value(server.token), password, authorization];

  const child = start(home, server, scope, password, checkout);
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const output = observe(child);

  return {
    ready: output.ready,
    authorization,
    loads: () => readFileSync(join(home, "loads"), "utf8"),
    exposed: (value: string) => secrets.some((s) => (output.log() + value).includes(s)),
    stop: Effect.promise(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }),
  };
}

function connection(baseUrl: string, authorization: string) {
  return OpenCode.make({
    baseUrl,
    headers: { authorization },
    fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(15000) }),
  });
}

type Api = ReturnType<typeof connection>;

function sessionClient(api: Api, sessionID: string) {
  function inbox() {
    return api.session.inbox.list({ sessionID });
  }

  function call(command: string, input: unknown, files?: { uri: string }[]) {
    return Effect.promise(async (): Promise<unknown> => {
      const known = new Set((await inbox()).map((notice) => notice.id));
      const text = typeof input === "string" ? input : JSON.stringify(input);

      await api.session.command({ sessionID, name: "tessera-" + command, text, files });

      const added = (await inbox()).filter((notice) => !known.has(notice.id));
      const [reply] = added;
      if (added.length !== 1 || reply?.type !== "synthetic") throw Error("Missing command result");

      return JSON.parse(reply.payload.text);
    });
  }

  return { call, inbox };
}

function sessions(api: Api, host: ReturnType<typeof launch>) {
  const ids = new Set<string>();

  function create(directory?: string) {
    return Effect.promise(async () => {
      const location = directory ? { directory } : undefined;
      const session = await api.session.create({ title: "Guided", location });
      ids.add(session.id);

      return { id: session.id, ...sessionClient(api, session.id) };
    });
  }

  const exposed = Effect.promise(async () => {
    if (host.exposed(JSON.stringify(await api.config.get()))) return true;

    for (const sessionID of ids) {
      const session = await api.session.get({ sessionID });
      const notices = await api.session.inbox.list({ sessionID });
      const messages = await api.message.list({ sessionID });

      if (host.exposed(JSON.stringify({ session, notices, messages }))) return true;
    }

    return false;
  });

  return { create, exposed };
}

/** Run the pinned service with a fresh global config and the actual directory plugin. */
export const openCode = Effect.fn(function* (
  server: Connection,
  scope: Principal,
  checkout?: string,
) {
  const home = yield* directory;
  const host = yield* Effect.acquireRelease(
    Effect.sync(() => launch(home, server, scope, checkout)),
    (child) => child.stop,
  );

  const url = yield* Effect.promise(() => host.ready);
  const api = connection(url, host.authorization);
  const { create, exposed } = sessions(api, host);
  const current = yield* create();

  return {
    call: current.call,
    loads: host.loads,
    reload: Effect.promise(() => api.location.reload()),
    reconnect: () => sessionClient(connection(url, host.authorization), current.id),
    fresh: create(),
    foreign: create(join(home, "config")),
    exposed,
  };
});
