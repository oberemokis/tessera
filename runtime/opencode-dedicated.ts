import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { type Cause, Effect, Exit, Schema as S, Scope } from "effect";
import { mayLieWithin, separatedEnvironment } from "./checkout-separation.ts";
import {
  compiledDigest,
  realPath,
  restrictedEnvironment,
  startRecord,
  startRecordName,
  temporaryDirectory,
  type RestrictedRoute,
} from "./opencode-settings.ts";
import { isLoopbackHost, remote } from "./opencode.ts";
import { uncertain, unknownOperationOutcome } from "./operations.ts";
import { RuntimeFailure } from "./runtime.ts";

/**
 * Supply what one start needs. Every path is absolute and exists. Neither the program nor a
 * directory of the service lies in the checkout, where work on the project could change it.
 */
export type DedicatedPlan = {
  /** Locate the file of the OpenCode program. */
  readonly command: string;

  /** Locate the checkout that the service will open. */
  readonly checkout: string;

  /** Locate the working directory. It lies outside of the checkout and the data directory. */
  readonly directory: string;

  /** Locate the directory with the compiled settings. */
  readonly settings: string;

  /** Locate the data directory, which no other service uses. */
  readonly data: string;

  /** Locate the private home directory. It is not that of the current user. */
  readonly home: string;

  /**
   * Supply the variables to choose from. The service gets only the needed and the named ones, and of
   * `PATH` only the absolute entries that cannot lie in the checkout. A `PATH` that is given needs
   * at least one such entry. The plan may leave `PATH` out except on Windows.
   */
  readonly environment: NodeJS.ProcessEnv;

  /** Name each approved variable that a server needs, as the route does. Each must have a value. */
  readonly variables: readonly string[];
};

/** Reach one running service. It ends with the scope that it was started in. */
export type DedicatedService = {
  /** Identify the service in the form that a route names. */
  readonly service: NonNullable<RestrictedRoute["service"]>;

  /** Give the loopback origin of the service. */
  readonly baseUrl: string;

  /** Authenticate a client. The password belongs to this start alone. */
  readonly headers: {
    /** Hold the user and the password in the basic scheme. */
    readonly authorization: string;
  };
};

/** Own one started process. */
type Program = {
  /** Give access to its streams. */
  readonly child: ChildProcessWithoutNullStreams;

  /** Identify the process. */
  readonly pid: number;

  /** Complete when the process no longer exists. */
  readonly ended: Promise<void>;
};

/** Refuse a plan before the start. The cause can name a path or a variable, so it is dropped. */
function refusePlan() {
  return new RuntimeFailure({
    reason: "Unavailable",
  });
}

/** Every path means the same for this process and the service. */
function areAbsolute({ command, checkout, directory, settings, data, home }: DedicatedPlan) {
  return [command, checkout, directory, settings, data, home].every(isAbsolute);
}

/** The program or a directory of the service may belong to the project. */
function mayTouchCheckout({ command, checkout, directory, settings, data, home }: DedicatedPlan) {
  /** Work on the project may change this place. */
  function mayLieInCheckout(place: string) {
    return mayLieWithin(place, checkout);
  }

  return [command, directory, settings, data, home].some(mayLieInCheckout);
}

/**
 * Nothing in the checkout can change what the service runs, loads or records, and the service works
 * on neutral ground. In the checkout it would load that project, and in the data it would work on
 * its own state.
 */
function areSeparate(plan: DedicatedPlan) {
  return !mayTouchCheckout(plan) && !mayLieWithin(plan.directory, plan.data);
}

/**
 * The home may be that of the current user. Its settings, logins and keys would then reach the
 * service, although the plan promises a private home. The home of the environment and that of the
 * account both count, because `homedir()` follows `HOME`, or `USERPROFILE` on Windows. The caller
 * has already resolved the home of the plan, so a missing home of the user never equals it.
 */
function mayBeUserHome({ home }: DedicatedPlan) {
  const place = realPath(home);

  /** This home of the user is the one of the plan. An empty name leads to no place. */
  function isPlace(userHome: string) {
    return realPath(userHome) === place;
  }

  try {
    return [homedir(), userInfo().homedir].some(isPlace);
  } catch {
    // Either lookup can fail for a user without an entry, and then nothing tells the homes apart.
    return true;
  }
}

/** The service can use the places of the plan. */
function hasSafePaths(plan: DedicatedPlan) {
  return areAbsolute(plan) && areSeparate(plan) && !mayBeUserHome(plan);
}

/** Build the environment of the service with its own password in place of any given one. */
function serviceEnvironment(plan: DedicatedPlan, password: string): NodeJS.ProcessEnv {
  const { environment, checkout, settings, data, home, variables } = plan;

  const places = {
    settings,
    data,
    home,
    variables,
  };

  return {
    ...separatedEnvironment(restrictedEnvironment(environment, places), checkout),
    OPENCODE_SERVER_PASSWORD: password,
  };
}

/** Ignore an event that the exit of the process or the missing address reports as well. */
function ignoreFailure() {}

/**
 * Wait for the end of a process, even if another process still holds its output open.
 * @param child Process that has just been started, because an earlier exit would go unseen.
 * @returns A promise that completes when the process has ended. It never rejects.
 */
function exitOf(child: ChildProcessWithoutNullStreams) {
  return new Promise<void>(
    /** Subscribe at once, because the event comes only one time. */
    function observeExit(resolve) {
      /** Drop the exit code, which decides nothing here. */
      function finish() {
        resolve();
      }

      child.once("exit", finish);
    },
  );
}

/** Start the program in its standard input mode on a free loopback port. */
function launchProgram(
  { command, directory }: DedicatedPlan,
  environment: NodeJS.ProcessEnv,
): Program {
  const child = spawn(command, ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: directory,
    env: environment,
    stdio: "pipe",
  });

  // Without a listener, a program that cannot start would end this process too.
  child.on("error", ignoreFailure);

  const { pid } = child;

  if (pid === undefined) {
    throw new Error("The program did not start");
  }

  // The input breaks when the program ends before this process closes it.
  child.stdin.on("error", ignoreFailure);

  // The program would wait for a reader of its messages, which can hold private text.
  child.stderr.resume();

  return {
    child,
    pid,
    ended: exitOf(child),
  };
}

/** End the input of the program, and kill the program if it does not follow in time. */
async function stopProgram({ child, ended }: Program) {
  /** End a program that ignores the end of its input. */
  function kill() {
    child.kill("SIGKILL");
  }

  const force = setTimeout(kill, 3000);

  try {
    child.stdin.end();

    await ended;
  } finally {
    clearTimeout(force);

    // A server that outlives the service can hold these open, which would keep this process alive.
    child.stdout.destroy();

    child.stderr.destroy();
  }
}

/** Run the program until the scope closes, whatever happens after its start. */
function ownProgram(plan: DedicatedPlan, environment: NodeJS.ProcessEnv) {
  const launched = Effect.try({
    /** Start the program once. */
    try: function launch() {
      return launchProgram(plan, environment);
    },
    catch: unknownOperationOutcome,
  });

  /** End the program with the scope. */
  function release(program: Program) {
    /** Wait until the program is gone. */
    function stop() {
      return stopProgram(program);
    }

    return Effect.promise(stop);
  }

  return Effect.acquireRelease(launched, release);
}

/**
 * Wait for the first line of an output and drop everything after it.
 * @param output Text output of the program.
 * @param signal Signal that ends the wait.
 * @returns The line without its end. The promise rejects when the output ends without a line or the
 * signal aborts.
 */
async function firstLine(output: Readable, signal: AbortSignal) {
  const lines = createInterface({
    input: output,
  });

  const closed = new AbortController();

  /** Stop waiting for a line that can no longer come. */
  function stopWaiting() {
    closed.abort();
  }

  lines.once("close", stopWaiting);

  try {
    const [line]: unknown[] = await once(lines, "line", {
      signal: AbortSignal.any([signal, closed.signal]),
    });

    return String(line);
  } finally {
    lines.close();

    // The program would wait for a reader of its later output.
    output.resume();
  }
}

/** Recognize the line with which the service announces its address. */
const isAnnouncement = S.is(
  S.Struct({
    /** Give the address of the service. */
    url: S.String,
  }),
);

/** Take the origin from the announcement. The error for another line must not leave this module. */
function loopbackOrigin(line: string) {
  const announcement: unknown = JSON.parse(line);

  if (!isAnnouncement(announcement)) {
    throw new Error("The program announced no address");
  }

  const { protocol, hostname, origin } = new URL(announcement.url);

  const isLocal = protocol === "http:" && isLoopbackHost(hostname);

  if (!isLocal) {
    throw new Error("The program announced an address outside of this machine");
  }

  return origin;
}

/** Learn the address of the service under the common deadline of 15 seconds. */
function readAddress({ child }: Program) {
  /** Read and judge the only line that the service prints at its start. */
  async function readAnnouncement(signal: AbortSignal) {
    return loopbackOrigin(await firstLine(child.stdout, signal));
  }

  return remote(readAnnouncement);
}

/** Identify the compiled settings before the start. Without them the service would use defaults. */
const identifySettings = Effect.fn(function* ({ settings }: DedicatedPlan) {
  const digest = compiledDigest(settings);

  if (digest === undefined) {
    return yield* refusePlan();
  }

  return digest;
});

/**
 * Require the settings that lay there before the start. After a change nobody can tell which bytes
 * the service has read.
 */
const requireSameSettings = Effect.fn(function* ({ settings }: DedicatedPlan, digest: string) {
  if (compiledDigest(settings) !== digest) {
    return yield* uncertain;
  }
});

/**
 * Create the directory for the temporary files of the service. Only a new one is private to the
 * current user, except on Windows. One that exists keeps its access rights. It also keeps its
 * content, because Tessera cannot tell whether anybody still needs it. An existing link is
 * followed unless it leads into the checkout.
 */
function prepareTemporary({ data, checkout }: DedicatedPlan) {
  return Effect.try({
    /** Judge the directory after its creation, because a link can already lie at its path. */
    try: function createTemporary() {
      const temporary = temporaryDirectory(data);

      mkdirSync(temporary, {
        recursive: true,
        mode: 0o700,
      });

      if (mayLieWithin(temporary, checkout)) {
        throw new Error("The temporary directory may lie in the checkout");
      }
    },
    catch: refusePlan,
  });
}

/**
 * Take the real path of the checkout, because a link can lead elsewhere later.
 * @param checkout Path of the checkout, which can lead through links.
 * @returns The path without any link.
 * @throws An `Error` without the path when it cannot be resolved.
 */
function requireRealCheckout(checkout: string) {
  const place = realPath(checkout);

  if (place === undefined) {
    throw new Error("The checkout cannot be resolved");
  }

  return place;
}

/**
 * Record the start in the data directory, so that a route cannot name the data of another one or
 * use the service for another checkout. The effect fails with `UnknownOutcome` if the checkout
 * cannot be resolved any more or the file cannot be written.
 */
function writeRecord(
  { checkout, data, settings, home, variables }: DedicatedPlan,
  pid: number,
  settingsDigest: string,
) {
  return Effect.try({
    /** Replace the record of an earlier service. */
    try: function replaceRecord() {
      const path = join(data, startRecordName);

      const record = startRecord({
        pid,
        checkout: requireRealCheckout(checkout),
        settings,
        data,
        home,
        settingsDigest,
        variables,
      });

      rmSync(path, {
        force: true,
      });

      writeFileSync(path, JSON.stringify(record), {
        // A link that appears in between must not lead the record elsewhere.
        flag: "wx",
      });
    },
    catch: unknownOperationOutcome,
  });
}

/**
 * Encode the credentials that the service expects. Its user has a fixed name.
 * @param password Password of this start.
 * @returns The value of an `Authorization` header in the basic scheme.
 */
function basicAuthorization(password: string) {
  const credentials = Buffer.from(`opencode:${password}`);

  return `Basic ${credentials.toString("base64")}`;
}

/** Check the plan, start the service, learn its address and record it, in this order. */
const startService = Effect.fn(function* (plan: DedicatedPlan) {
  if (!hasSafePaths(plan)) {
    return yield* refusePlan();
  }

  const settingsDigest = yield* identifySettings(plan);

  const password = randomBytes(32).toString("base64url");

  const environment = yield* Effect.try({
    /** Refuse variables that the service must not get, or that it lacks, before the start. */
    try: function buildEnvironment() {
      return serviceEnvironment(plan, password);
    },
    catch: refusePlan,
  });

  yield* prepareTemporary(plan);

  const program = yield* ownProgram(plan, environment);

  const baseUrl = yield* readAddress(program);

  yield* requireSameSettings(plan, settingsDigest);

  const { pid } = program;

  yield* writeRecord(plan, pid, settingsDigest);

  const { settings, data, home } = plan;

  return {
    service: {
      pid,
      settings,
      data,
      home,
    },
    baseUrl,
    headers: {
      authorization: basicAuthorization(password),
    },
  };
});

/**
 * Start OpenCode for one restricted stage with its own settings, data, home and password.
 * The end of the scope closes the input of the service and kills the program after 3 seconds if it
 * still runs. A start that fails or is interrupted ends its program in the same way at once, while
 * the scope of the caller stays open.
 * @param plan Program, places and variables of the service. The result names the same places. Of
 * `PATH` the service gets only the absolute entries that can be resolved and lie outside of the
 * checkout. Its temporary files go to `tmp` in the data directory. The start creates that directory
 * if it is missing and never empties it.
 * @returns The running service. The data directory then records its process, the real path of the
 * checkout, its settings, data and home directories, the digest of its compiled settings and the
 * names of its variables. A route can use the service only for that checkout. The effect fails with
 * `Unavailable` before the program runs in these cases:
 *
 * - A path is relative or cannot be resolved.
 * - The program or the working, settings, data, home or temporary directory may lie in the
 *   checkout. A path that leads through the checkout by any link counts too, wherever it ends.
 * - The working directory may lie in the data directory.
 * - The home directory is that of the environment of this process or that of its account, or one of
 *   the two is unknown.
 * - The compiled settings cannot be read, or the temporary directory cannot be created.
 * - A named variable belongs to the service itself or has no value.
 * - `PATH` is given and has no safe entry.
 * - On Windows, `PATH`, `COMSPEC`, `SYSTEMROOT` or `WINDIR` is absent, or one of the last three is
 *   relative or may lie in the checkout.
 *
 * The effect fails with `UnknownOutcome` if the program cannot start, does not announce a loopback
 * address in time or cannot be recorded, or if the compiled settings changed during the start.
 */
export function startDedicatedService(
  plan: DedicatedPlan,
): Effect.Effect<DedicatedService, RuntimeFailure, Scope.Scope> {
  return Effect.gen(
    /** Give the program a scope of its own, which otherwise ends with the scope of the caller. */
    function* startInOwnScope() {
      const callerScope = yield* Effect.scope;

      const ownScope = yield* Scope.fork(callerScope);

      /** End the program of a start that gave no service. */
      function endFailedStart(cause: Cause.Cause<RuntimeFailure>) {
        return Scope.close(ownScope, Exit.failCause(cause));
      }

      return yield* startService(plan).pipe(
        Scope.provide(ownScope),
        Effect.onError(endFailedStart),
      );
    },
  );
}
