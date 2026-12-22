import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenCode } from "@opencode/client";
import { Effect, Redacted } from "effect";
import { launchArguments } from "../launch.ts";
import { type Connection, stopChild } from "./cli-fixture.ts";

const directory = Effect.acquireRelease(
  Effect.sync(
    /** Create a temporary OpenCode home and return its resolved path. */
    function createTemporaryHome() {
      return realpathSync(mkdtempSync(join(tmpdir(), "opencode-client-")));
    },
  ),

  /** Provide the cleanup action for the temporary OpenCode home. */
  function releaseTemporaryHome(home) {
    return Effect.sync(
      /** Remove the temporary home and its contents, tolerating missing paths. */
      function removeHomeTree() {
        return rmSync(home, {
          recursive: true,
          force: true,
        });
      },
    );
  },
);

// Observe the environment inside the real plugin host, including each location reload.

/** Write a plugin that records sensitive variable exposure in plugin and child environments. */
function auditPlugin(home: string) {
  const path = join(home, "audit");

  mkdirSync(path);

  // Probe the same names in each process without logging their values.
  const detector = `
    /** Recognize variables even when the value is an empty string. */
    function present(key) {
      return key in process.env
    }

    /** Report whether any protected name reached this process. */
    function hasExposure(keys) {
      return keys.some(present)
    }
  `;

  const probe = `
    ${detector}

    if (hasExposure(process.argv.slice(1))) {
      process.stdout.write("child")
    }
  `;

  const audit = `
    import { Plugin } from "@opencode/plugin"
    import { execFileSync } from "node:child_process"
    import { appendFileSync } from "node:fs"

    const keys = [
      "TESSERA_TOKEN", "TESSERA_ORIGIN", "TESSERA_SOCKET", "TESSERA_OPENCODE_SCOPE",
      "OPENCODE_PASSWORD", "OPENCODE_SERVER_PASSWORD"
    ]

    ${detector}

    /** Ask a fresh child process to check its inherited environment. */
    function childExposure() {
      const probe = ${JSON.stringify(probe)}

      return execFileSync(${JSON.stringify(process.execPath)}, ["-e", probe, ...keys], {
        encoding: "utf8",
        timeout: 5000
      })
    }

    export default Plugin.define({
      id: "observe-environment",
      /** Record every load, including safe reloads with neither exposure marker. */
      setup() {
        const direct = hasExposure(keys) ? "plugin" : ""
        const exposure = direct + childExposure()

        appendFileSync(${JSON.stringify(join(home, "loads"))}, exposure || ".")
      }
    })`;

  writeFileSync(join(path, "index.ts"), audit);

  return path;
}

/** Configure the audit and Tessera plugins and return the test workspace path. */
function configure(home: string) {
  const config = join(home, "config", "opencode");

  const cwd = join(home, "workspace");

  mkdirSync(cwd);

  mkdirSync(config, {
    recursive: true,
  });

  const plugins = [auditPlugin(home), join(import.meta.dirname, "opencode")];

  writeFileSync(
    join(config, "opencode.jsonc"),
    JSON.stringify({
      plugins,
    }),
  );

  return cwd;
}

/** Supply actor and project IDs to scope the OpenCode test host. */
type Principal = {
  /** Supply the actor ID for test commands. */
  actorId: string;
  /** Supply the project ID that scopes test commands. */
  projectId: string;
};

/** Start the OpenCode host in the checkout or configured fallback workspace. */
function start(
  home: string,
  server: Connection,
  scope: Principal,
  password: string,
  checkout?: string,
) {
  const fallback = configure(home);

  return spawn(
    process.execPath,
    [...launchArguments, join(import.meta.dirname, "opencode-host.ts")],
    {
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
    },
  );
}

/** Receive the host process with separate output and error streams. */
type Host = ReturnType<typeof start>;

/** Expose the host's startup URL and a running log of both output streams. */
function observe(child: Host) {
  let log = "";

  const ready = new Promise<string>(
    /** Wait for the local URL, rejecting startup on timeout, error, or exit. */
    function watchHostStartup(resolve, reject) {
      const timer = setTimeout(
        /** Reject startup after 15 seconds without a local service URL. */
        function rejectHostStartup() {
          return reject(Error("OpenCode did not start"));
        },
        15000,
      );

      /** Cancel the timer and reject startup on host error or exit. */
      function stopped() {
        clearTimeout(timer);

        reject(Error("OpenCode host stopped"));
      }

      child.once("error", stopped);

      child.once("exit", stopped);

      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding("utf8").on(
          "data",
          /** Append host output and signal readiness upon finding the first loopback URL. */
          function captureHostOutput(chunk: string) {
            log += chunk;

            const url = log.match(/http:\/\/127\.0\.0\.1:\d+/u)?.[0];

            if (!url) {
              return;
            }

            clearTimeout(timer);

            resolve(url);
          },
        );
      }
    },
  );

  return {
    ready,
    /** Return all host output and error text captured so far. */
    log: () => log,
  };
}

/** Launch the host with fresh credentials and provide monitoring and shutdown controls. */
function launch(home: string, server: Connection, scope: Principal, checkout?: string) {
  const password = crypto.randomUUID();

  const authorization = "Basic " + Buffer.from("opencode:" + password).toString("base64");

  const secrets = [Redacted.value(server.token), password, authorization];

  const child = start(home, server, scope, password, checkout);

  const closed = new Promise<void>(
    /** Listen for the host's close event to track shutdown. */
    function watchHostClosure(resolve) {
      return child.once(
        "close",
        /** Signal shutdown completion when the host process closes. */
        function confirmHostClosure() {
          return resolve();
        },
      );
    },
  );

  const output = observe(child);

  /** Detect credential leakage in either the host log or the supplied client output. */
  function exposed(value: string) {
    /** Compare one credential against the combined output from this host. */
    function containsHostSecret(secret: string) {
      return (output.log() + value).includes(secret);
    }

    return secrets.some(containsHostSecret);
  }

  return {
    ready: output.ready,
    authorization,

    /** Read the plugin's load and exposure log as UTF-8 text. */
    loads: () => readFileSync(join(home, "loads"), "utf8"),

    exposed,
    stop: stopChild(child, closed),
  };
}

/** Create an authorized OpenCode client with a 15-second request timeout. */
function connection(baseUrl: string, authorization: string) {
  return OpenCode.make({
    baseUrl,
    headers: {
      authorization,
    },

    /** Abort the HTTP request if it exceeds 15 seconds. */
    fetch: (url, init) =>
      fetch(url, {
        ...init,
        signal: AbortSignal.timeout(15000),
      }),
  });
}

/** Receive an OpenCode client that sends authorization with each request. */
type Api = ReturnType<typeof connection>;

/** Provide command submission and inbox access for one OpenCode session. */
function sessionClient(api: Api, sessionID: string) {
  /** List inbox notices for the current session. */
  function inbox() {
    return api.session.inbox.list({
      sessionID,
    });
  }

  /** Run a Tessera command with optional files and require one new synthetic reply. */
  function call(
    command: string,
    input: unknown,
    files?: {
      /** Supply the URI of a file accompanying the command. */
      uri: string;
    }[],
  ) {
    return Effect.promise(
      /** Send the command, require exactly one new synthetic notice, and parse its JSON. */
      async function readCommandReply(): Promise<unknown> {
        /** Extract the ID of an existing inbox notice before command submission. */
        function priorNoticeId(notice: Awaited<ReturnType<typeof inbox>>[number]) {
          return notice.id;
        }

        /** Identify notices that predate the command. */
        function priorNoticeIds(rows: Awaited<ReturnType<typeof inbox>>) {
          return rows.map(priorNoticeId);
        }

        const known = new Set(priorNoticeIds(await inbox()));

        const text = typeof input === "string" ? input : JSON.stringify(input);

        await api.session.command({
          sessionID,
          name: "tessera-" + command,
          text,
          files,
        });

        /** The notice ID did not appear in the original inbox. */
        function isNewNotice(notice: Awaited<ReturnType<typeof inbox>>[number]) {
          return !known.has(notice.id);
        }

        /** Exclude notices already visible before submission. */
        function newNotices(rows: Awaited<ReturnType<typeof inbox>>) {
          return rows.filter(isNewNotice);
        }

        const added = newNotices(await inbox());

        const [reply] = added;

        if (added.length !== 1) {
          throw Error("Missing command result");
        }

        if (reply?.type !== "synthetic") {
          throw Error("Missing command result");
        }

        return JSON.parse(reply.payload.text);
      },
    );
  }

  return {
    call,
    inbox,
  };
}

/** Ask OpenCode to create the session in a specific project directory. */
function sessionLocation(directory: string) {
  return {
    directory,
  };
}

/** Provide session creation and secret exposure checks across tracked sessions. */
function sessions(api: Api, host: ReturnType<typeof launch>) {
  const ids = new Set<string>();

  /** Create and track a session, optionally in a specified directory. */
  function create(directory?: string) {
    return Effect.promise(
      /** Record the new session ID and return it with command and inbox access. */
      async function createGuidedSession() {
        const location = directory ? sessionLocation(directory) : undefined;

        const session = await api.session.create({
          title: "Guided",
          location,
        });

        ids.add(session.id);

        return {
          id: session.id,
          ...sessionClient(api, session.id),
        };
      },
    );
  }

  const exposed = Effect.promise(
    /** Scan host logs, configuration, tracked sessions, notices, and messages for secrets. */
    async function detectSecretExposure() {
      if (host.exposed(JSON.stringify(await api.config.get()))) {
        return true;
      }

      for (const sessionID of ids) {
        const session = await api.session.get({
          sessionID,
        });

        const notices = await api.session.inbox.list({
          sessionID,
        });

        const messages = await api.message.list({
          sessionID,
        });

        if (
          host.exposed(
            JSON.stringify({
              session,
              notices,
              messages,
            }),
          )
        ) {
          return true;
        }
      }

      return false;
    },
  );

  return {
    create,
    exposed,
  };
}

/** Run the pinned service with a fresh global config and the actual directory plugin. */
export const openCode = Effect.fn(function* (
  server: Connection,
  scope: Principal,
  checkout?: string,
) {
  const home = yield* directory;

  const host = yield* Effect.acquireRelease(
    Effect.sync(
      /** Launch the test host with the server, scope, and optional checkout. */
      function launchFixtureHost() {
        return launch(home, server, scope, checkout);
      },
    ),

    /** Return the host shutdown action for fixture cleanup. */
    function releaseFixtureHost(child) {
      return child.stop;
    },
  );

  const url = yield* Effect.promise(
    /** Wait for the host to announce its local service URL. */
    function awaitHostUrl() {
      return host.ready;
    },
  );

  const api = connection(url, host.authorization);

  const { create, exposed } = sessions(api, host);

  const current = yield* create();

  return {
    call: current.call,
    loads: host.loads,
    reload: Effect.promise(
      /** Request a reload of the current OpenCode location. */
      function reloadOpenCodeLocation() {
        return api.location.reload();
      },
    ),

    /** Reconnect to the current session through a new authorized client. */
    reconnect: () => sessionClient(connection(url, host.authorization), current.id),
    fresh: create(),
    foreign: create(join(home, "config")),
    exposed,
  };
});
