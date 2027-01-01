import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { OpenCode, type OpenCodeClient } from "@opencode/client";
import { Data, Effect, Schedule } from "effect";
import type { OpenTerminal } from "./acceptance-clients.ts";
import { inherit } from "./acceptance-environment.ts";
import { layout, openIssues, prepareProject, type Site } from "./acceptance-site.ts";
import { controlledStudy } from "./acceptance-study-fixture.ts";
import type { Connection } from "./api/cli-fixture.ts";
import { orca, orcaTerminal } from "./api/orca-fixture.ts";
import { serviceVersion } from "./runtime/loopback-fixture.ts";
import { stdioService } from "./runtime/service-fixture.ts";

/** Refuse to begin. The reason names no path, address or secret. */
export class Refused extends Data.TaggedError("Refused")<{
  /** Tell the operator what to change. */
  readonly reason: string;
}> {}

/** Report a service that did not announce its address or did not answer. */
export class ServiceFailed extends Data.TaggedError("ServiceFailed") {}

/** Name a model and its provider. */
export type Model = Site["options"]["model"];

/** Choose what the settings of one run depend on. */
type Choices = {
  /** Name the directory in which the agent of the study works. */
  readonly study: string;

  /** Select the model of every session. */
  readonly model: Model;

  /** Limit the model requests of one turn. */
  readonly steps: number;
};

/** Pass only these variables of the operator to OpenCode, because its login needs them. */
const serviceVariables = ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG"];

/** Name the settings file that OpenCode reads in its configuration directory. */
const settingsFile = "opencode.jsonc";

/** Find the address once something follows it, so that a split port is never taken for a whole one. */
const announcedAddress = /http:\/\/127\.0\.0\.1:\d+(?=\D)/u;

/**
 * Explain to the operator why the program does not begin.
 * @param reason What the operator has to change, without a path, address or secret.
 * @returns The refusal, which the caller has to yield or fail with.
 */
export function refuse(reason: string) {
  return new Refused({
    reason,
  });
}

/** Locate the directory that OpenCode reads its settings from. */
function configurationOf(home: string) {
  return join(home, "config", "opencode");
}

/** Keep the service in the prepared home. Only `HOME` stays that of the operator, for the login. */
function serviceEnvironment(home: string, password: string) {
  return {
    ...inherit(serviceVariables),
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_DATA_HOME: join(home, "data"),
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_STATE_HOME: join(home, "state"),
    OPENCODE_PASSWORD: password,
  };
}

/**
 * Recognize a home whose configuration directory holds anything. Settings, agents, plugins and
 * instructions in it would change the run without a trace in the record. The login lies elsewhere, in
 * `data/opencode`.
 */
function isConfigured(home: string) {
  const directory = configurationOf(home);

  if (!existsSync(directory)) {
    return false;
  }

  try {
    return readdirSync(directory).length > 0;
  } catch {
    // Nobody can tell what is in there, and the program could not write its settings either.
    return true;
  }
}

/** Find the prepared home by its real path. Any configuration that somebody else left refuses it. */
export const findHome = Effect.fn(function* (path: string) {
  if (!existsSync(path)) {
    return yield* refuse("The OpenCode home does not exist");
  }

  const home = realpathSync(path);

  if (isConfigured(home)) {
    return yield* refuse("The directory config/opencode of the OpenCode home must be empty");
  }

  return home;
});

/** Describe one native rule. */
function rule(action: string, resource: string, effect: string) {
  return {
    action,
    resource,
    effect,
  };
}

/** Permit one action everywhere. */
function allowEverywhere(action: string) {
  return rule(action, "*", "allow");
}

/**
 * Permit reading in the whole project and in the study, but writing only where the work needs it.
 * The program executes the check script of the project, so the agent must not change that file.
 */
function filePermissions(study: string) {
  const studyFiles = join(study, "*");

  // The last match wins, so the refusal of everything stands first.
  return [
    rule("*", "*", "deny"),
    ...["read", "glob", "grep"].map(allowEverywhere),
    rule("external_directory", study, "allow"),
    rule("external_directory", studyFiles, "allow"),
    rule("edit", layout.tracked, "allow"),
    rule("edit", studyFiles, "allow"),
  ];
}

/**
 * Write a model as the settings of OpenCode and the record name it.
 * @param model Model with its provider.
 * @returns Both IDs with a slash between them.
 */
export function formatModel({ providerID, id }: Model) {
  return `${providerID}/${id}`;
}

/**
 * Build the OpenCode settings of one run. No rule asks, because nobody would answer. OpenCode still
 * offers the tool `opencode_worktree_remove`. The right to edit decides about its calls, so these
 * rules refuse them outside of the study.
 * @param choices Study directory, model and limit of one turn. It is not proven that the provider
 * `claude-agent` follows the rules or this limit, so the program counts the requests itself.
 * @returns The content of `opencode.jsonc`.
 */
export function liveSettings({ study, model, steps }: Choices) {
  return {
    model: formatModel(model),
    permissions: filePermissions(study),
    agents: {
      build: {
        steps,
      },
    },
    automations: false,
    lsp: false,
    formatter: false,
    snapshots: false,
    warming: false,
    compaction: {
      auto: false,
    },
    share: "disabled",
    update: "disable",
  };
}

/** Write the settings for the lifetime of the scope. An existing file is never replaced. */
function installSettings(home: string, settings: object) {
  const path = join(configurationOf(home), settingsFile);

  /** Write the file, which only this user can read. */
  function write() {
    mkdirSync(configurationOf(home), {
      recursive: true,
      mode: 0o700,
    });

    writeFileSync(path, JSON.stringify(settings, null, 2), {
      flag: "wx",
      mode: 0o600,
    });
  }

  /** Remove the file, so that the home is as empty as before. */
  function remove() {
    rmSync(path);
  }

  /** Remove the file when the scope ends. */
  function release() {
    return Effect.sync(remove);
  }

  return Effect.acquireRelease(Effect.sync(write), release);
}

/** Report an OpenCode that is missing or ends with an error. */
function reportNoStart() {
  return refuse("OpenCode does not start");
}

/** Refuse an OpenCode that is missing or has another version than the adapter supports. */
const requireExecutable = Effect.fn(function* (directory: string, env: Record<string, string>) {
  /** Ask for the version in the environment of the service. A failure throws. */
  function askVersion() {
    return execFileSync("opencode", ["--version"], {
      cwd: directory,
      env,
      encoding: "utf8",
      timeout: 15000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  }

  const version = yield* Effect.try({
    try: askVersion,
    catch: reportNoStart,
  });

  if (version !== `opencode v${serviceVersion}`) {
    return yield* refuse(`OpenCode must have the version ${serviceVersion}`);
  }
});

/** Hold a started service. */
type Started = {
  /** Supply the process. */
  readonly child: ReturnType<typeof stdioService.start>;

  /** Resolve when the process and its streams have ended. */
  readonly closed: Promise<void>;
};

/** Leave an error of the process to the wait for its address and to its end. */
function leaveToOwner() {
  return undefined;
}

/** Start the service and listen for its end at once. */
function launchService(directory: string, env: Record<string, string>): Started {
  const child = stdioService.start(directory, env);

  child.on("error", leaveToOwner);

  child.stdin.on("error", leaveToOwner);

  return {
    child,
    closed: once(child, "close").then(leaveToOwner, leaveToOwner),
  };
}

/** Recognize a process that has neither exited nor been stopped by a signal. */
function isRunning({ exitCode, signalCode }: Started["child"]) {
  return exitCode === null && signalCode === null;
}

/** Stop the service unless it has already ended. */
function endService({ child, closed }: Started) {
  if (isRunning(child)) {
    return stdioService.stop(child, closed);
  }

  // A process that never started may not report its end.
  return Promise.race([closed, delay(1000)]);
}

/** Read the address from either stream. The output itself stays private. */
async function readAddress({ child, closed }: Started) {
  const { promise, resolve, reject } = Promise.withResolvers<string>();

  const streams = [child.stdout, child.stderr];

  let output = "";

  /** Look for the address in everything that the service wrote so far. */
  function search(chunk: Buffer) {
    output += chunk.toString();

    const [address] = announcedAddress.exec(output) ?? [];

    if (address !== undefined) {
      resolve(address);
    }
  }

  /** Stop waiting for a service that has ended. After an address this changes nothing. */
  function giveUp() {
    reject(new ServiceFailed());
  }

  for (const stream of streams) {
    stream.on("data", search);
  }

  void closed.then(giveUp);

  try {
    return await promise;
  } finally {
    for (const stream of streams) {
      stream.off("data", search);

      // A full pipe would block the service, so its later output is read and dropped.
      stream.resume();
    }
  }
}

/** Report every failed request of the start in the same way. */
function serviceFailed() {
  return new ServiceFailed();
}

/** Report a service that is silent for too long. */
function failSilentService() {
  return Effect.fail(serviceFailed());
}

/**
 * Run OpenCode with the login of the prepared home for the lifetime of the scope.
 * @param home Real path of the prepared home.
 * @param directory Project in which the service starts.
 * @param settings Settings of this run, which are removed after the service has ended.
 * @returns A client with the address, the credentials and the version of the service.
 */
export const startOpenCode = Effect.fn(function* (
  home: string,
  directory: string,
  settings: object,
) {
  const password = randomUUID();

  const env = serviceEnvironment(home, password);

  yield* requireExecutable(directory, env);

  yield* installSettings(home, settings);

  /** Start the service in the project. */
  function start() {
    return launchService(directory, env);
  }

  /** Stop the service when the scope ends. */
  function release(service: Started) {
    /** Wait until the process is gone. */
    function end() {
      return endService(service);
    }

    return Effect.promise(end);
  }

  const started = yield* Effect.acquireRelease(Effect.sync(start), release);

  /** Wait for the address of this service. */
  function awaitAddress() {
    return readAddress(started);
  }

  const baseUrl = yield* Effect.tryPromise({
    try: awaitAddress,
    catch: serviceFailed,
  }).pipe(
    Effect.timeoutOrElse({
      duration: "10 seconds",
      orElse: failSilentService,
    }),
  );

  const headers = {
    authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
  };

  const client = OpenCode.make({
    baseUrl,
    headers,
  });

  /** Ask the service about itself. */
  function askInfo(signal: AbortSignal) {
    return client.server.info({
      signal,
    });
  }

  const { version } = yield* Effect.tryPromise({
    try: askInfo,
    catch: serviceFailed,
  }).pipe(
    Effect.retry({
      schedule: Schedule.spaced("500 millis"),
      times: 10,
    }),
  );

  return {
    client,
    baseUrl,
    headers,
    version,
  };
});

/** Receive the running service. */
type LiveService = Effect.Success<ReturnType<typeof startOpenCode>>;

/** Refuse a home with earlier sessions, because their requests would count for this run. */
export const requireNoSession = Effect.fn(function* (client: OpenCodeClient) {
  /** Ask for any one session. */
  function askSession(signal: AbortSignal) {
    return client.session.list(
      {
        limit: 1,
      },
      {
        signal,
      },
    );
  }

  const { data } = yield* Effect.tryPromise({
    try: askSession,
    catch: serviceFailed,
  });

  if (data.length > 0) {
    return yield* refuse("The OpenCode home already has a session. Prepare a new one");
  }
});

/** Recognize a model that the service does not list yet. */
function isAbsent(isListed: boolean) {
  return !isListed;
}

/** Refuse a model that the service does not list in time. */
function failAbsentModel() {
  return Effect.fail(
    refuse("OpenCode does not list the model. Check its name and the login of the home"),
  );
}

/** Wait until the running service lists the model, which sends no request to it. */
export function awaitModel(
  client: OpenCodeClient,
  directory: string,
  { id, providerID }: Model,
): Effect.Effect<boolean, Refused> {
  /** Recognize the wanted model by its own ID and that of its provider. */
  function isWanted(listed: Pick<Model, "id" | "providerID">) {
    return listed.id === id && listed.providerID === providerID;
  }

  /** Look once. A failed request counts like a project that is still loading. */
  async function isListed(signal: AbortSignal) {
    try {
      const { location, data } = await client.model.list(
        {
          location: {
            directory,
          },
        },
        {
          signal,
        },
      );

      return location.directory === directory && data.some(isWanted);
    } catch {
      return false;
    }
  }

  return Effect.promise(isListed).pipe(
    Effect.repeat({
      while: isAbsent,
      schedule: Schedule.spaced("1 second"),
    }),
    Effect.timeoutOrElse({
      duration: "60 seconds",
      orElse: failAbsentModel,
    }),
  );
}

/**
 * Create the project and the directory of the study.
 * @param run Real path of the private directory of this run.
 * @returns The parts of the site that need no service.
 */
export function preparePlace(run: string) {
  const directory = join(run, "project");

  mkdirSync(directory, {
    mode: 0o700,
  });

  const study = controlledStudy();

  return {
    ...prepareProject(directory),
    study: study.open(directory),
    answerStudy: study.answerStudy,
  };
}

/** Supply Git for the project of the run, which stays on the disk after every end. */
export type ProjectGit = Pick<Site, "git">;

/**
 * Read the commit that the target branch names now.
 * @param project Git of the project.
 * @returns The commit, or `null` if Git does not tell.
 */
export function readTarget({ git }: ProjectGit) {
  try {
    return git("rev-parse", "--verify", `refs/heads/${layout.target}`);
  } catch {
    return null;
  }
}

/** The real agent receives the plan from OpenCode, so no controlled model has to learn it. */
function ignorePlan() {
  return undefined;
}

/** Leave every refusal to the native rules, the accounts and the person. */
function allowAll() {
  return true;
}

/** Refuse a count that no live run has, because its meter counts the requests of all sessions. */
function refuseStudyCount(): never {
  throw Error("A live run does not count the model requests of the study separately");
}

/**
 * Join the project with the real service and the controlled issue server.
 * @param place Project and study of this run.
 * @param service Running OpenCode.
 * @param model Model of every session.
 * @param agentRequests Count of the model requests of all sessions so far.
 * @returns A site like the one of the tests, without a controlled model. Its `studyRequests` throws,
 * because the meter does not tell the requests of the study from the others.
 */
export const openLiveSite = Effect.fn(function* (
  place: ReturnType<typeof preparePlace>,
  { baseUrl, headers }: LiveService,
  model: Model,
  agentRequests: () => number,
) {
  const site: Site = {
    ...place,
    ...(yield* openIssues()),
    options: {
      baseUrl,
      headers,
      directory: place.directory,
      workspace: "left",
      model,
      allow: allowAll,
    },
    assign: ignorePlan,
    agentRequests,
    studyRequests: refuseStudyCount,
  };

  return site;
});

/**
 * Open one Orca for the run and a new terminal for each command. One terminal reads replies for 90
 * seconds only, and a person decides between two commands of this run.
 */
export const orcaTerminals: OpenTerminal = Effect.fn(function* (directory: string) {
  const runtime = yield* orca(directory);

  /** Run one command in a terminal of its own, which closes after the reply. */
  const callOnce = Effect.fn(
    function* (server: Connection, args: string[]) {
      const call = yield* orcaTerminal(runtime, directory);

      return yield* call(server, args);
    },
    Effect.scoped,
    Effect.orDie,
  );

  return callOnce;
}, Effect.orDie);
