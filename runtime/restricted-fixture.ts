import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { text as readText } from "node:stream/consumers";
import { OpenCode, type OpenCodeClient } from "@opencode/client";
import { sha256 } from "../digest.ts";
import { withLoopbackService, type ProviderSettings } from "./loopback-fixture.ts";
import { restrictedEnvironment, type RestrictedRoute } from "./opencode-settings.ts";
import type { Options } from "./opencode.ts";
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

  /** Keep the variables of this process, as a service started from a terminal does. */
  inherit?: boolean;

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

  /** List the method and path of each request that went through `options.fetch`. */
  requests: () => readonly string[];
};

/** Both checkouts have the same instructions, so one route can approve either of them. */
const instructionText = "Read before you judge.\n";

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

/** Locate the logs outside of both checkouts, so that a start changes no checkout. */
function startLogs({ home }: Installation) {
  return {
    plugins: join(home, "plugins.log"),
    servers: join(home, "servers.log"),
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

  const settings = compiledSettings(provider);

  writeSettings(join(place.settings, "opencode.jsonc"), compile ? compile(settings) : settings);

  installConflict(place, "personal", join(place.home, ".config", "opencode"));

  installAncestor(place);

  createCheckouts(place);

  prepare?.(place);
}

/** Start the service for one variation and remember its process. */
function serviceProcess({ shared, inherit }: Variation) {
  let started:
    /** The process has this ID. */
    | number
    /** No process has started. */
    | undefined;

  /** Choose the settings that the process loads. */
  function processEnvironment(directory: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const { home, settings, data } = installationAround(directory);

    const environment = {
      ...(inherit ? process.env : {}),
      ...env,
      // The personal settings lie where OpenCode looks for them without this variable.
      XDG_CONFIG_HOME: join(home, ".config"),
    };

    return shared ? environment : restrictedEnvironment(environment, settings, data);
  }

  /** Start the real service in the first checkout. */
  function start(directory: string, env: NodeJS.ProcessEnv) {
    const child = stdioService.start(directory, processEnvironment(directory, env));

    started = child.pid;

    return child;
  }

  /** Return the process ID, or fail if there is no process. */
  function pid() {
    assert(started !== undefined);

    return started;
  }

  return {
    start,
    pid,
  };
}

/** Approve one read-only review of the first checkout with the settings as they are now. */
function approvedRoute(
  { home, settings, data }: Installation,
  pid: number,
  { shared, approve }: Variation,
): RestrictedRoute {
  const approved: RestrictedRoute = {
    restriction: {
      stage: "STAGE-build",
      optional: [],
    },
    settingsDigest: sha256(readFileSync(join(settings, "opencode.jsonc"))),
    agent: "reviewer",
    tools: ["read"],
    skills: [],
    servers: [],
    instructions: [
      {
        path: "AGENTS.md",
        digest: sha256(instructionText),
      },
    ],
    warming: false,
  };

  const route = shared
    ? approved
    : {
        ...approved,
        service: {
          pid,
          settings,
          data,
          home,
        },
      };

  return approve ? approve(route) : route;
}

/** Describe a service that a fixture in another process started. */
type Attachment = {
  /** Give the loopback address of the service. */
  baseUrl: string;

  /** Give the real path of the first checkout. */
  directory: string;

  /** Authenticate the client. */
  headers: Record<string, string>;

  /** Give the process ID of a dedicated service. */
  pid?: number;
};

/**
 * Rebuild the installation, the options and the approval of a service in another process.
 * @param attachment Address, credentials and process of the service.
 * @returns The parts of `RestrictedService` that need no control of its model.
 */
export function attachedService({ baseUrl, directory, headers, pid }: Attachment) {
  const place = installationAround(directory);

  /** List what has started in this installation. */
  function started() {
    return startedNames(place);
  }

  return {
    ...place,
    options: serviceOptions(baseUrl, directory, headers, fetch),
    route: approvedRoute(place, pid ?? 0, {
      shared: pid === undefined,
    }),
    started,
  };
}

/** Give each call its own ID, because one session can make several calls. */
function callReply(call: ModelCall, id: string) {
  const { delta, finish } = toolReply(call);

  /** Replace the ID that every built reply shares. */
  function identify(toolCall: (typeof delta.tool_calls)[number]) {
    return {
      ...toolCall,
      id,
    };
  }

  return {
    delta: {
      ...delta,
      tool_calls: delta.tool_calls.map(identify),
    },
    finish,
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

  return callReply(call, "call_child");
}

/** Answer each model request as the test planned and keep its body. */
function scriptedModel() {
  const inputs: string[] = [];

  const planned: ModelCall[] = [];

  let holding = false;

  let sendHeld:
    /** One reply waits for its release. */
    | (() => void)
    /** No reply waits. */
    | undefined;

  /** Plan one call for each next step. */
  function script(...calls: ModelCall[]) {
    planned.push(...calls);
  }

  /** Make the next planned call, or finish the turn with text. */
  function nextReply(input: string) {
    if (input.includes(childPrompt)) {
      return childReply(input);
    }

    const call = planned.shift();

    return call ? callReply(call, `call_${inputs.length}`) : textReply();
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

  const { start, pid } = serviceProcess(variation);

  /** Write the installation around the prepared directory, which becomes the first checkout. */
  function setup(_home: string, directory: string, provider: ProviderSettings) {
    install(installationAround(directory), provider, variation);

    return directory;
  }

  const driver = {
    homePath: realpathSync,
    setup,
    respond,
    start,
    stop: stdioService.stop,
  };

  await withLoopbackService(
    driver,
    /** Give the test the running service with its own client. */
    function runScenario({ baseUrl, directory, headers }) {
      const place = installationAround(directory);

      /** List what has started in this installation. */
      function started() {
        return startedNames(place);
      }

      return run({
        ...place,
        ...model,
        options: serviceOptions(baseUrl, directory, headers, transport),
        route: approvedRoute(place, pid(), variation),
        client: OpenCode.make({
          baseUrl,
          headers,
          fetch,
        }),
        started,
        requests,
      });
    },
  );
}
