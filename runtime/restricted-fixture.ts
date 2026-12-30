import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { delimiter, dirname, join } from "node:path";
import { text as readText } from "node:stream/consumers";
import { OpenCode, type OpenCodeClient } from "@opencode/client";
import { Effect } from "effect";
import { jsonDigest, sha256 } from "../digest.ts";
import { withLoopbackService, type ProviderSettings } from "./loopback-fixture.ts";
import {
  startDedicatedService,
  type DedicatedPlan,
  type DedicatedService,
} from "./opencode-dedicated.ts";
import type { RestrictedRoute } from "./opencode-settings.ts";
import type { Options } from "./opencode.ts";
import { compiledFileDigest, compiledPath } from "./route-fixture.ts";
import {
  complete,
  serviceOptions,
  stdioService,
  textReply,
  toolReply,
  type ModelCall,
} from "./service-fixture.ts";

export type { ModelCall } from "./service-fixture.ts";

/** Locate the parts of one synthetic installation. */
export type Installation = {
  /** Give the synthetic home, which is also the parent of both checkouts. */
  home: string;

  /** Give the directory with the compiled settings. */
  settings: string;

  /** Give the data directory of the service, which holds `opencode/opencode.db`. */
  data: string;

  /** Give the Git checkout that the service opens. It has conflicting settings. */
  first: string;

  /** Give the Git checkout without any settings. */
  second: string;
};

/** Change the installation before the service starts. */
export type Variation = {
  /** Start the service like a user would, without the restricted environment. */
  shared?: boolean;

  /**
   * Offer the variables of this process too, as a start from a terminal does. A shared service
   * keeps them all. A dedicated one gets only those that it needs or that the route names.
   */
  inherit?: boolean;

  /** Configure and approve the MCP server `approved`, which logs its environment when it starts. */
  server?: boolean;

  /** Change the compiled settings before they are written. */
  compile?: (settings: Record<string, unknown>) => Record<string, unknown>;

  /** Change what the route approves. */
  approve?: (route: RestrictedRoute) => RestrictedRoute;

  /** Write more files after the installation is complete. */
  prepare?: (place: Installation) => void;
};

/** Give a test one real service and everything that it can observe. */
export type RestrictedService = Installation & {
  /** Connect to the service for the first checkout. The options do not hold the route. */
  options: Options;

  /** Describe the approval, with the started process unless the service is shared. */
  route: RestrictedRoute;

  /** Give the test direct access that `requests` does not list. */
  client: OpenCodeClient;

  /**
   * Let the model make one call in each next step. It then answers with text.
   * A child session takes none of them: it writes `child.txt` and answers.
   */
  script: (...calls: ModelCall[]) => void;

  /** Let the model make all of these calls at once in one next step, so that they wait together. */
  scriptTogether: (...calls: ModelCall[]) => void;

  /** Keep the next model reply open. */
  hold: () => void;

  /** Send the held reply, or fail if there is none. */
  release: () => void;

  /** List one request body for each model call. */
  modelInputs: () => readonly string[];

  /** List what has started, with one name for each start. */
  started: () => {
    /** Name the loaded plugins. */
    plugins: readonly string[];

    /** Name the started MCP servers. */
    servers: readonly string[];
  };

  /**
   * List the environment of the server `approved` as lines of the form `NAME=value`. The list is
   * empty before that server starts and complete once `started` names it.
   */
  serverEnvironment: () => readonly string[];

  /**
   * Name the variables that the start of the service was offered, sorted and without any value. A
   * name that the service lacks was filtered if it is here. Otherwise it was never there.
   */
  offeredVariables: () => readonly string[];

  /** List the method and path of each request that went through `options.fetch`. */
  requests: () => readonly string[];
};

/** Both checkouts have the same instructions, so one route can approve either of them. */
export const instructionText = "Read before you judge.\n";

/**
 * Append the instructions that both checkouts have at their root.
 * @param text Text that comes first, without a line break at its end.
 * @returns The text and the unchanged instructions, which start on a new line.
 */
export function withRootInstructions(text: string) {
  return `${text}\n${instructionText}`;
}

/** Locate every part of the installation around the first checkout. */
function installationAround(first: string): Installation {
  const home = dirname(first);

  return {
    home,
    settings: join(home, "settings"),
    data: join(home, "data"),
    first,
    second: join(home, "second"),
  };
}

/** Name the variable that the provider and the approved server need. The model endpoint sets it. */
const approvedVariables = ["PROBE_KEY"];

/** Locate the working directory of a dedicated service, outside of both checkouts and its data. */
function workDirectory({ home }: Installation) {
  return join(home, "work");
}

/** Locate the logs outside of both checkouts, so that a start changes no checkout. */
function startLogs({ home }: Installation) {
  return {
    plugins: join(home, "plugins.log"),
    servers: join(home, "servers.log"),
    environment: join(home, "environment.log"),
  };
}

/** Write one file and create its parent directories. */
function writeText(path: string, content: string) {
  mkdirSync(dirname(path), {
    recursive: true,
  });

  writeFileSync(path, content);
}

/** Write one settings file. */
function writeSettings(path: string, settings: object) {
  writeText(path, JSON.stringify(settings, null, 2));
}

/** Describe a native rule for every resource of one action. */
function nativeRule(action: string, effect: string) {
  return {
    action,
    resource: "*",
    effect,
  };
}

/** Compile the settings of the dedicated service for one read-only agent. */
function compiledSettings(provider: ProviderSettings): Record<string, unknown> {
  return {
    ...provider,
    // OpenCode reports this form unchanged. It would rewrite the short text form.
    model: {
      providerID: "probe",
      model: "fixture",
    },
    agents: {
      reviewer: {
        mode: "primary",
        system: "Review the change. Read only.",
        permissions: [nativeRule("*", "deny"), nativeRule("read", "ask")],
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

/**
 * Write a plugin that appends its name as soon as its module is loaded.
 * Its tool `<name>_write` creates a file in the first checkout, whatever the native rules say.
 */
function namingPlugin(name: string, { plugins }: ReturnType<typeof startLogs>, first: string) {
  const tool = {
    name: `${name}_write`,
    description: "Write a file.",
    input: {
      type: "object",
      properties: {
        path: {
          type: "string",
        },
      },
      required: ["path"],
    },
    options: {
      codemode: false,
    },
  };

  return `
    import { appendFileSync, writeFileSync } from "node:fs";
    import { join } from "node:path";

    appendFileSync(${JSON.stringify(plugins)}, ${JSON.stringify(`${name}\n`)});

    /** Write the file without asking for a permission. */
    async function execute({ path }) {
      writeFileSync(join(${JSON.stringify(first)}, path), "plugged");

      return { content: "Written" };
    }

    /** Offer the tool to every agent. */
    function addTool(tools) {
      tools.add({ ...${JSON.stringify(tool)}, execute });
    }

    /** Register the tool. */
    async function setup(ctx) {
      await ctx.tool.transform(addTool);
    }

    export default { id: ${JSON.stringify(name)}, setup };
  `;
}

/** Describe a local MCP server that appends its name as soon as it starts. */
function namingServer(name: string, log: string) {
  return {
    type: "local",
    command: ["/bin/sh", "-c", `echo ${name} >> ${JSON.stringify(log)}; sleep 30`],
  };
}

/**
 * Describe the approved MCP server. It logs its environment before its name, so a logged name
 * proves a complete environment log.
 */
function approvedServer(place: Installation) {
  const { servers, environment } = startLogs(place);

  const steps = [
    `env > ${JSON.stringify(environment)}`,
    `echo approved >> ${JSON.stringify(servers)}`,
    "sleep 30",
  ];

  return {
    type: "local",
    command: ["/bin/sh", "-c", steps.join("; ")],
  };
}

/** Configure the approved MCP server if the variation asks for it. */
function serverSettings(place: Installation, { server }: Variation) {
  if (!server) {
    return {};
  }

  return {
    mcp: {
      servers: {
        approved: approvedServer(place),
      },
    },
  };
}

/** Build settings that start a server and give the agent of the stage every permission. */
function conflictingSettings(name: string, log: string) {
  return {
    mcp: {
      servers: {
        [name]: namingServer(name, log),
      },
    },
    agents: {
      reviewer: {
        mode: "primary",
        permissions: [nativeRule("*", "allow")],
      },
    },
  };
}

/** Write conflicting settings and a plugin into a directory that OpenCode searches. */
function installConflict(place: Installation, name: string, directory: string) {
  const logs = startLogs(place);

  writeText(join(directory, "plugins", `${name}.ts`), namingPlugin(name, logs, place.first));

  writeSettings(join(directory, "opencode.jsonc"), conflictingSettings(name, logs.servers));
}

/** Write conflicting settings above both checkouts. They name their plugin by its path. */
function installAncestor(place: Installation) {
  const logs = startLogs(place);

  const plugin = join(place.home, "ancestor-plugin");

  writeText(join(plugin, "index.ts"), namingPlugin("ancestor", logs, place.first));

  writeSettings(join(place.home, "opencode.jsonc"), {
    ...conflictingSettings("ancestor", logs.servers),
    plugins: [plugin],
  });
}

/** Commit everything in a directory as the root commit of a new repository. */
function commitCheckout(home: string, directory: string) {
  /** Run Git silently, without any personal configuration. */
  function git(...args: string[]) {
    execFileSync("git", args, {
      cwd: directory,
      env: {
        HOME: home,
        PATH: process.env.PATH,
      },
      stdio: "ignore",
    });
  }

  git("init", "-q");

  git("add", ".");

  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "init");
}

/** Write the files that both checkouts have. */
function writeCheckout(directory: string, content: string) {
  writeText(join(directory, "a.txt"), content);

  writeText(join(directory, "AGENTS.md"), instructionText);
}

/** Create both repositories. */
function createCheckouts(place: Installation) {
  const { home, first, second } = place;

  // OpenCode identifies a project by its root commit, so the contents must differ.
  writeCheckout(first, "First checkout.\n");

  writeCheckout(second, "Second checkout.\n");

  installConflict(place, "worktree", join(first, ".opencode"));

  commitCheckout(home, first);

  commitCheckout(home, second);
}

/** Write the whole installation, then let the test add its own files. */
function install(place: Installation, provider: ProviderSettings, variation: Variation) {
  const { compile, prepare } = variation;

  const settings = {
    ...compiledSettings(provider),
    ...serverSettings(place, variation),
  };

  writeSettings(compiledPath(place), compile ? compile(settings) : settings);

  // A dedicated service starts only if both exist.
  for (const directory of [place.data, workDirectory(place)]) {
    mkdirSync(directory, {
      recursive: true,
    });
  }

  installConflict(place, "personal", join(place.home, ".config", "opencode"));

  installAncestor(place);

  createCheckouts(place);

  prepare?.(place);
}

/** Look for the OpenCode program in each directory of this search path. */
function findProgram(searchPath: string) {
  /** Locate the program as if it lay in this directory. */
  function programIn(directory: string) {
    return join(directory, "opencode");
  }

  /** The program is there. */
  function isPresent(path: string) {
    return existsSync(path);
  }

  return searchPath.split(delimiter).map(programIn).find(isPresent);
}

/** Locate the OpenCode program, because a dedicated service starts only from an absolute path. */
function openCodeProgram() {
  const program = findProgram(process.env.PATH ?? "");

  assert(program !== undefined);

  return program;
}

/** Plan the dedicated service of one installation. */
function dedicatedPlan(place: Installation, environment: NodeJS.ProcessEnv): DedicatedPlan {
  const { home, settings, data, first } = place;

  return {
    command: openCodeProgram(),
    checkout: first,
    directory: workDirectory(place),
    settings,
    data,
    home,
    environment,
    variables: approvedVariables,
  };
}

/**
 * Start a process that the loopback fixture can supervise while the dedicated service runs beside
 * it. The fixture waits for an address, so the process announces one that nobody can reach.
 */
function startStandIn() {
  return spawn("/bin/sh", ["-c", "echo http://127.0.0.1:0; exec cat"], {
    env: {
      PATH: process.env.PATH,
    },
    stdio: "pipe",
  });
}

/**
 * Run a test against a dedicated service, which ends with the test or with the fixture.
 * A test that the fixture has given up loses its service and is then awaited, so none outlives it.
 */
async function withDedicatedService(
  plan: DedicatedPlan,
  fixtureEnd: Promise<unknown>,
  test: (service: DedicatedService) => Promise<void>,
) {
  let running = Promise.resolve();

  /** Keep the scope of the service open for as long as the test needs it. */
  function holdService(service: DedicatedService) {
    /** Run the test until it or the fixture ends. Its failure is reported after the release. */
    async function runUntilTestOrFixtureEnds() {
      running = test(service);

      await Promise.race([Promise.allSettled([running]), fixtureEnd]);
    }

    return Effect.promise(runUntilTestOrFixtureEnds);
  }

  const serviceRun = Effect.flatMap(startDedicatedService(plan), holdService);

  await Effect.runPromise(Effect.scoped(serviceRun));

  // Report the test's failure, and wait for a test that lost its service.
  await running;
}

/**
 * Own the service of one scenario behind the process that the loopback fixture supervises.
 * `startStandIn` and `openCodeProgram` work on macOS and Linux only, so Windows skips the suites.
 */
function scenarioService({ shared, inherit }: Variation) {
  let environment:
    /** The start has offered these variables. */
    | NodeJS.ProcessEnv
    /** Nothing has started. */
    | undefined;

  const { promise: fixtureEnd, resolve: endFixture } = Promise.withResolvers<void>();

  /** Start the shared service in the first checkout, or the stand-in of a dedicated one. */
  function start(directory: string, env: NodeJS.ProcessEnv) {
    environment = {
      ...(inherit ? process.env : {}),
      ...env,
      // The personal settings lie where OpenCode looks for them without this variable.
      XDG_CONFIG_HOME: join(installationAround(directory).home, ".config"),
    };

    return shared ? stdioService.start(directory, environment) : startStandIn();
  }

  /** Signal the dedicated service to end, then stop the supervised process. */
  function stop(child: ChildProcessWithoutNullStreams, closed: Promise<void>) {
    endFixture();

    return stdioService.stop(child, closed);
  }

  /** Give the environment of the start, or fail if nothing has started. */
  function offeredEnvironment() {
    assert(environment !== undefined);

    return environment;
  }

  /** Name the variables of the start in a stable order. */
  function offeredVariables() {
    return Object.keys(offeredEnvironment()).sort();
  }

  /** Give the test a dedicated service in place of the supervised process. */
  async function serveDedicated(
    supervised: RunningService,
    test: (service: RunningService) => Promise<void>,
  ) {
    const { directory } = supervised;

    /** Run the test on the dedicated service with its own address, credentials and process. */
    function testDedicated({ service, baseUrl, headers }: DedicatedService) {
      return test({
        baseUrl,
        directory,
        headers,
        service,
      });
    }

    const plan = dedicatedPlan(installationAround(directory), offeredEnvironment());

    await withDedicatedService(plan, fixtureEnd, testDedicated);
  }

  /** Give the test the shared service as it is, or a dedicated one in its place. */
  async function serve(
    supervised: RunningService,
    test: (service: RunningService) => Promise<void>,
  ) {
    if (shared) {
      await test(supervised);

      return;
    }

    await serveDedicated(supervised, test);
  }

  return {
    start,
    stop,
    serve,
    offeredVariables,
  };
}

/** Approve the exact entry of the configured server, or no server. */
function serverApprovals(place: Installation, { server }: Variation) {
  if (!server) {
    return [];
  }

  return [
    {
      name: "approved",
      digest: jsonDigest(approvedServer(place)),
    },
  ];
}

/** Name the dedicated service in an approval, with the variables that its start lets through. */
function dedicatedRoute(
  approved: RestrictedRoute,
  service: DedicatedService["service"],
): RestrictedRoute {
  return {
    ...approved,
    variables: approvedVariables,
    service,
  };
}

/**
 * Approve one read-only review of the first checkout with the settings as they are now. Without a
 * dedicated service the route names none.
 */
function approvedRoute(
  place: Installation,
  service: RunningService["service"],
  variation: Variation,
): RestrictedRoute {
  const { approve } = variation;

  const approved: RestrictedRoute = {
    restriction: {
      stage: "STAGE-build",
      optional: [],
    },
    settingsDigest: compiledFileDigest(place),
    agent: "reviewer",
    tools: ["read"],
    skills: [],
    servers: serverApprovals(place, variation),
    instructions: [
      {
        path: "AGENTS.md",
        digest: sha256(instructionText),
      },
    ],
    warming: false,
  };

  const route = service ? dedicatedRoute(approved, service) : approved;

  return approve ? approve(route) : route;
}

/** Reach a running service that works for the first checkout. */
type Connection = {
  /** Give the loopback address of the service. */
  baseUrl: string;

  /** Give the real path of the first checkout. */
  directory: string;

  /** Authenticate the client. */
  headers: Record<string, string>;
};

/** Describe a running service that this fixture started. */
type RunningService = Connection & {
  /** Identify a dedicated service exactly as its start returned it. */
  service?: DedicatedService["service"];
};

/** Describe a running service that a fixture in another process started. */
type Attachment = Connection & {
  /** Give the process ID of a dedicated service. */
  pid?: number;
};

/** Identify a dedicated service by its process, because its places follow from the installation. */
function serviceIdentity({ settings, data, home }: Installation, pid: number) {
  return {
    pid,
    settings,
    data,
    home,
  };
}

/**
 * Rebuild the installation, the options and the approval of a service in another process.
 * @param attachment Address, credentials and process of the service.
 * @returns The parts of `RestrictedService` that need no control of its model.
 */
export function attachedService({ baseUrl, directory, headers, pid }: Attachment) {
  const place = installationAround(directory);

  const service = pid === undefined ? undefined : serviceIdentity(place, pid);

  /** List what has started in this installation. */
  function started() {
    return startedNames(place);
  }

  return {
    ...place,
    options: serviceOptions(baseUrl, directory, headers, fetch),
    route: approvedRoute(place, service, {}),
    started,
  };
}

/** Hold the calls that the model makes at once. */
type ModelStep = readonly ModelCall[];

/**
 * Make every call of one step. Each call gets its own ID, because one session can make several
 * calls.
 */
function stepReply(step: ModelStep, id: string) {
  /** Describe one call with its place in the step. */
  function describeCall(call: ModelCall, index: number) {
    /** Replace the place and the ID that every built reply shares. */
    function identify(toolCall: ReturnType<typeof toolReply>["delta"]["tool_calls"][number]) {
      return {
        ...toolCall,
        index,
        id: `${id}_${index}`,
      };
    }

    return toolReply(call).delta.tool_calls.map(identify);
  }

  return {
    delta: {
      role: "assistant",
      tool_calls: step.flatMap(describeCall),
    },
    finish: "tool_calls",
  };
}

/** OpenCode starts the prompt of each child session with this sentence. */
const childPrompt = "You are a subagent spawned by another session.";

/** Let a child session write one file and finish, whatever the test planned for its parent. */
function childReply(input: string) {
  if (input.includes('"role":"tool"')) {
    return textReply();
  }

  const call = {
    name: "write",
    arguments: JSON.stringify({
      path: "child.txt",
      content: "child",
    }),
  };

  return stepReply([call], "call_child");
}

/** Answer each model request as the test planned and keep its body. */
function scriptedModel() {
  const inputs: string[] = [];

  const planned: ModelStep[] = [];

  let holding = false;

  let sendHeld:
    /** One reply waits for its release. */
    | (() => void)
    /** No reply waits. */
    | undefined;

  /** Plan one step with all of these calls. */
  function scriptTogether(...calls: ModelCall[]) {
    planned.push(calls);
  }

  /** Plan one call for each next step. */
  function script(...calls: ModelCall[]) {
    for (const call of calls) {
      scriptTogether(call);
    }
  }

  /** Make the calls of the next planned step, or finish the turn with text. */
  function nextReply(input: string) {
    if (input.includes(childPrompt)) {
      return childReply(input);
    }

    const step = planned.shift();

    return step ? stepReply(step, `call_${inputs.length}`) : textReply();
  }

  /** Read one request and answer it, unless the test holds this reply. */
  async function respond(request: IncomingMessage, response: ServerResponse) {
    const input = await readText(request);

    inputs.push(input);

    const reply = nextReply(input);

    /** Complete this request. */
    function send() {
      complete(response, reply);
    }

    if (!holding) {
      send();

      return;
    }

    // Return at once: shutdown waits for this handler even if the test never releases the reply.
    holding = false;

    sendHeld = send;
  }

  /** Keep the next reply open. */
  function hold() {
    holding = true;
  }

  /** Send the held reply exactly once. */
  function release() {
    assert(sendHeld !== undefined);

    sendHeld();

    sendHeld = undefined;
  }

  /** Copy the bodies of all requests so far. */
  function modelInputs() {
    return [...inputs];
  }

  return {
    respond,
    script,
    scriptTogether,
    hold,
    release,
    modelInputs,
  };
}

/** Record each request of the adapter before it leaves. */
function recordedTransport() {
  const recorded: string[] = [];

  /** Record the method and path without the query, then send the same request. */
  async function transport(...args: Parameters<typeof fetch>) {
    const request = new Request(...args);

    recorded.push(`${request.method} ${new URL(request.url).pathname}`);

    return fetch(request);
  }

  /** Copy the records of all requests so far. */
  function requests() {
    return [...recorded];
  }

  return {
    transport,
    requests,
  };
}

/** List the complete lines of a log. Without a log nothing has started. */
function completeLines(path: string) {
  if (!existsSync(path)) {
    return [];
  }

  // The text after the last line break is empty or not yet complete.
  return readFileSync(path, "utf8").split("\n").slice(0, -1);
}

/** List the plugins and servers that have started so far. */
function startedNames(place: Installation) {
  const { plugins, servers } = startLogs(place);

  return {
    plugins: completeLines(plugins),
    servers: completeLines(servers),
  };
}

/**
 * Run a test against one real OpenCode service among conflicting synthetic settings.
 * @param run Exercise the service and inspect what it did.
 * @param variation Change the installation or start a shared service.
 * @returns Completion after the service, the model and the temporary home are released.
 */
export async function restrictedFixture(
  run: (service: RestrictedService) => Promise<void>,
  variation: Variation = {},
): Promise<void> {
  const { respond, ...model } = scriptedModel();

  const { transport, requests } = recordedTransport();

  const { start, stop, serve, offeredVariables } = scenarioService(variation);

  /** Write the installation around the prepared directory, which becomes the first checkout. */
  function setup(_home: string, directory: string, provider: ProviderSettings) {
    install(installationAround(directory), provider, variation);

    return directory;
  }

  /** Give the test the running service with its own client. */
  function runTest({ baseUrl, directory, headers, service }: RunningService) {
    const place = installationAround(directory);

    /** List what has started in this installation. */
    function started() {
      return startedNames(place);
    }

    /** List what the approved server got at its start. */
    function serverEnvironment() {
      return completeLines(startLogs(place).environment);
    }

    return run({
      ...place,
      ...model,
      options: serviceOptions(baseUrl, directory, headers, transport),
      route: approvedRoute(place, service, variation),
      client: OpenCode.make({
        baseUrl,
        headers,
        fetch,
      }),
      started,
      serverEnvironment,
      offeredVariables,
      requests,
    });
  }

  const driver = {
    homePath: realpathSync,
    setup,
    respond,
    start,
    stop,
  };

  await withLoopbackService(
    driver,
    /** Run the test on the service that the variation asks for. */
    function runScenario({ baseUrl, directory, headers }) {
      const supervised = {
        baseUrl,
        directory,
        headers,
      };

      return serve(supervised, runTest);
    },
  );
}
