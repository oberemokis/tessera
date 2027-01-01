import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { realpathSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { commandTransport, type CommandTraffic } from "./command-transport-fixture.ts";
import { configureModel, withLoopbackService } from "./loopback-fixture.ts";
import type { Options } from "./opencode.ts";

/** Wait for the provider to report a definite outcome before checking completion. */
export function awaitingSessionOutcome(observation: {
  /** The latest state reported by observation or reconciliation. */
  readonly state: string;
}) {
  return observation.state === "running" || observation.state === "unknown";
}

/** Supply a tool name and its arguments as text. */
export type ModelCall = {
  /** Specify which tool the model should call. */
  name: string;
  /** Supply the model's tool arguments as a single string. */
  arguments: string;
};

/** Customize only the isolated workspace and the local model endpoint. */
export type Scenario = {
  /** Configure the workspace using the isolated home, directory, and model settings; return its path. */
  setup: (home: string, directory: string, model: object) => string;

  /** Choose a tool call or plain completion from the model request body. */
  respond: (body: string) =>
    /** Supply the tool call the fixture streams in the assistant's reply. */
    | ModelCall
    /** Omit the tool call to stream a plain completion message. */
    | undefined;

  /** Delay each reply until this resolves. The assistant works meanwhile. */
  released?: () => Promise<void>;
};

/** Build the assistant's only tool call, preserving the ID used in session provenance. */
export function toolReply(tool: ModelCall) {
  return {
    delta: {
      role: "assistant",
      tool_calls: [
        {
          index: 0,
          type: "function",
          id: "call_1",
          function: tool,
        },
      ],
    },
    finish: "tool_calls",
  };
}

/** Finish a normal model turn without invoking any tool. */
export function textReply() {
  return {
    delta: {
      role: "assistant",
      content: "Done",
    },
    finish: "stop",
  };
}

/** Say how many tokens the model reports for one reply. */
export type ModelUsage = {
  /** Count the tokens of the request. */
  readonly input: number;

  /** Count the tokens of the reply. */
  readonly output: number;
};

/** Report the usage as the model endpoint does, or leave it out. */
function usageReport(usage?: ModelUsage) {
  return usage
    ? {
        usage: {
          prompt_tokens: usage.input,
          completion_tokens: usage.output,
          total_tokens: usage.input + usage.output,
        },
      }
    : {};
}

/** Encode one chat update or the terminal finish reason as a server-sent event. */
function modelEvent(
  delta: object,
  finish_reason:
    /** Name the reason the model stopped. */
    | string
    /** Allow another event before announcing completion. */
    | null,
  usage?: ModelUsage,
) {
  const event = {
    ...usageReport(usage),
    id: "fixture",
    object: "chat.completion.chunk",
    created: 1,
    model: "fixture",
    choices: [
      {
        index: 0,
        delta,
        finish_reason,
      },
    ],
  };

  return `data: ${JSON.stringify(event)}\n\n`;
}

/** Stream the selected assistant reply, then the finish reason and the end marker. */
export function complete(
  response: ServerResponse,
  reply:
    /** A tool call awaiting authorization or execution. */
    | ReturnType<typeof toolReply>
    /** A plain completion without a tool. */
    | ReturnType<typeof textReply>,
  usage?: ModelUsage,
) {
  response.writeHead(200, {
    "content-type": "text/event-stream",
  });

  response.write(modelEvent(reply.delta, null));

  // The endpoint counts the tokens at the end of a reply.
  response.write(modelEvent({}, reply.finish, usage));

  response.end("data: [DONE]\n\n");
}

/** Receive service settings, reply controls, request counters, and tools for simulating reply loss. */
type Fixture = {
  /** Release the held model reply or fail if none awaits completion. */
  finish: () => void;

  /** Receive connection, authentication, workspace, and model settings for the isolated service. */
  options: Options;

  /** Simulate lost replies by discarding successful prompt responses and throwing an error. */
  lossy: typeof fetch;

  /** Wait for exactly one model request or fail the test. */
  waitForRequest: () => Promise<void>;

  /** Read the number of chat completion requests the model endpoint received. */
  calls: () => number;

  /** Learn whether the fixture has discarded a successful prompt reply. */
  dropped: () => boolean;

  /** Count completed HTTP replies to prompt commands. */
  prompts: () => number;
};

/** Inspect command attempts independently of responses and simulated reply loss. */
type Recovery = {
  /** Drop successful permission replies while recording attempts across clients. */
  loseGrant: typeof fetch;

  /** Count prompt attempts, HTTP replies and simulated losses independently. */
  promptTraffic: () => CommandTraffic;

  /** Count permission reply attempts, responses and losses across grant retries. */
  grantTraffic: () => CommandTraffic;
};

/** Control reply timing or supply an isolated model scenario. */
type Reply =
  /** Hold the model reply for manual completion by default. */
  | "hold"
  /** Complete each model request immediately without a tool call. */
  | "complete"
  /** Customize workspace setup and choose model replies from request bodies. */
  | Scenario;

/** Read the model input only for scenarios that choose a reply from its contents. */
function scenarioResponse(scenario: Scenario) {
  /** Let the scenario choose a tool or finish the turn with ordinary text. */
  async function answerRequest(request: IncomingMessage, response: ServerResponse) {
    let body = "";

    for await (const chunk of request) {
      body += chunk;
    }

    await scenario.released?.();

    const tool = scenario.respond(body);

    complete(response, tool ? toolReply(tool) : textReply());
  }

  return answerRequest;
}

/** Drain the request and immediately finish the assistant turn. */
function answerImmediately(request: IncomingMessage, response: ServerResponse) {
  request.resume();

  complete(response, textReply());
}

/** Refuse a manual release unless the provider is holding a response for this test. */
function expectHeldResponse(
  observed:
    /** The model is waiting for manual release. */
    | ServerResponse
    /** No pending reply is available. */
    | undefined,
  expected: true,
): asserts observed is ServerResponse {
  assert.equal(observed !== undefined, expected);
}

/** Keep the pending response private to the scenario that started the service. */
function manualCompletion() {
  let held:
    /** The model has accepted a request and is withholding its reply. */
    | ServerResponse
    /** The fixture has no pending manual reply. */
    | undefined;

  /** Drain the prompt while keeping its model response open. */
  function hold(request: IncomingMessage, response: ServerResponse) {
    request.resume();

    held = response;
  }

  /** Complete the held turn exactly once. */
  function finish() {
    expectHeldResponse(held, true);

    complete(held, textReply());

    held = undefined;
  }

  return {
    hold,
    finish,
  };
}

/** Choose the model handler once, preserving the scenario's workspace and reply policy. */
function selectResponder(reply: Reply, hold: ReturnType<typeof manualCompletion>["hold"]) {
  if (typeof reply === "object") {
    return scenarioResponse(reply);
  }

  return reply === "complete" ? answerImmediately : hold;
}

/** Close standard input first, forcing shutdown only if the process fails to finish. */
async function stopService(child: ChildProcessWithoutNullStreams, closed: Promise<void>) {
  /** Stop a service that failed to exit on EOF. */
  function forceServerShutdown() {
    child.kill("SIGKILL");
  }

  const force = setTimeout(forceServerShutdown, 3000);

  try {
    try {
      child.stdin.end();
    } catch (error) {
      forceServerShutdown();

      throw error;
    } finally {
      await closed;
    }
  } finally {
    clearTimeout(force);
  }
}

/** Give clients the service address, fixture model, and isolated workspace credentials. */
export function serviceOptions(
  baseUrl: string,
  directory: string,
  headers: Record<string, string>,
  transport: typeof fetch,
): Options {
  return {
    baseUrl,
    fetch: transport,
    headers,
    directory,
    workspace: "left",
    model: {
      id: "fixture",
      providerID: "probe",
    },

    /** Allow every permission request in the fixture. */
    allow: () => true,
  };
}

/** Return the child immediately so startup failures can still release it. */
function startService(directory: string, env: NodeJS.ProcessEnv) {
  return spawn("opencode", ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"], {
    env,
    cwd: directory,
    stdio: "pipe",
  });
}

/** Start and release the real stdio server with its bounded shutdown policy. */
export const stdioService = {
  start: startService,
  stop: stopService,
};

/** Keep the scenario receiver and workspace policy bound together. */
function workspaceSetup(reply: Reply) {
  if (typeof reply !== "object") {
    return configureModel;
  }

  const scenario = reply;

  /** Preserve the receiver when a scenario installs its own workspace policy. */
  function setup(home: string, directory: string, model: object) {
    return scenario.setup(home, directory, model);
  }

  return setup;
}

/**
 * Run one isolated client scenario and expose the command ledger across reconnects.
 * @param run - Exercise the service with optional reply loss and inspect the resulting traffic.
 * @param reply - Choose when the model responds or supply its workspace and response policy.
 * @returns Completion after the child, provider and temporary home have been released.
 */
export async function recoveryFixture(
  run: (service: Fixture, recovery: Recovery) => Promise<void>,
  reply: Reply = "hold",
) {
  const { hold, finish } = manualCompletion();

  const { transport, lossy, prompts, dropped, ...recovery } = commandTransport(fetch);

  const driver = {
    homePath: realpathSync,
    setup: workspaceSetup(reply),
    respond: selectResponder(reply, hold),
    ...stdioService,
  };

  await withLoopbackService(
    driver,
    /** Share one transport ledger across dispatch, reconnect and observation clients. */
    function runScenario({ baseUrl, directory, headers, calls, waitForRequest }) {
      const service = {
        options: serviceOptions(baseUrl, directory, headers, transport),
        finish,
        lossy,
        prompts,
        waitForRequest,
        calls,
        dropped,
      };

      return run(service, recovery);
    },
  );
}

/**
 * Run a service scenario with the original single-argument client contract.
 * @param run - Exercise this test's service without the recovery controls.
 * @param reply - Choose the provider's response policy for this scenario.
 * @returns Completion after the isolated service is released.
 */
export async function fixture(run: (service: Fixture) => Promise<void>, reply: Reply = "hold") {
  /** Preserve the callback's argument list even for clients that inspect it at runtime. */
  function runClient(service: Fixture) {
    return run(service);
  }

  await recoveryFixture(runClient, reply);
}
