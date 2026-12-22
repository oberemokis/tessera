import assert from "node:assert/strict";
import { execFileSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** Pin the service and SDK to the protocol exercised by the recovery scenarios. */
export const serviceVersion = "2.5.1";

/** Bind a model endpoint and process lifecycle to one isolated installation. */
type Driver<Server extends ChildProcess> = {
  /** Select the path spelling the client and workspace must agree on. */
  homePath: (temporary: string) => string;

  /** Install the model config and select the directory OpenCode should open. */
  setup: (home: string, directory: string, model: ProviderSettings) => string;

  /** Consume or hold one provider request, reporting errors to the active scenario. */
  respond: (
    request: IncomingMessage,
    response: ServerResponse,
  ) =>
    /** A synchronous handler can finish or retain the stream immediately. */
    | void
    /** An asynchronous handler can inspect the complete request before answering. */
    | Promise<void>;

  /** Start the chosen service mode in the isolated environment. */
  start: (directory: string, env: NodeJS.ProcessEnv) => Server;

  /** Stop a live service using the shutdown protocol appropriate to that mode. */
  stop: (server: Server, closed: Promise<void>) => Promise<void>;
};

/** Give each client a fresh loopback address, workspace and provider observations. */
type Service = {
  /** Send requests only to the loopback address announced by the new child. */
  baseUrl: string;
  /** Open the isolated workspace selected by setup. */
  directory: string;
  /** Authenticate the client without putting credentials in the URL. */
  headers: Record<string, string>;
  /** Wait for one model dispatch before reattaching or interrupting. */
  waitForRequest: () => Promise<void>;
  /** Count all requests received at the chat completions endpoint. */
  calls: () => number;
};

/** Keep credentials, configuration, local state and caches inside the temporary home. */
function environment(home: string) {
  return {
    OPENCODE_PASSWORD: crypto.randomUUID(),
    HOME: home,
    PATH: process.env.PATH,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_DATA_HOME: join(home, "data"),
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_STATE_HOME: join(home, "state"),
    PROBE_KEY: "fixture",
  };
}

/**
 * Write the fixture model without any additional workspace permissions.
 * @param _home - Isolated service home; only custom scenarios need to populate it.
 * @param directory - Empty workspace created for this invocation.
 * @param model - Provider configuration with the bound ephemeral loopback port.
 * @returns The directory to open after the configuration is in place.
 */
export function configureModel(_home: string, directory: string, model: object) {
  writeFileSync(join(directory, "opencode.jsonc"), JSON.stringify(model));

  return directory;
}

/** Provider settings include the address of the freshly bound loopback endpoint. */
export type ProviderSettings = ReturnType<typeof providerModel>;

/** Configure the synthetic model with the port the local provider actually acquired. */
function providerModel(port: number) {
  return {
    model: "probe/fixture",
    providers: {
      probe: {
        env: ["PROBE_KEY"],
        package: "@opencode/ai/providers/openai-compatible",
        settings: {
          baseURL: `http://127.0.0.1:${port}/v1`,
        },
        models: {
          fixture: {
            modelID: "fixture",
          },
        },
      },
    },
  };
}

/**
 * Require the pinned executable or SDK version before sending requests.
 * @param observed - Version reported by the installed dependency.
 * @param expected - Protocol version in that dependency's own display format.
 * @returns Nothing when compatible; throws on a version mismatch.
 */
export function expectPinnedVersion(observed: string, expected: string) {
  assert.equal(observed, expected);
}

/** Check the installed executable in the same environment used by the child. */
function checkExecutable(cwd: string, env: NodeJS.ProcessEnv) {
  const executable = execFileSync("opencode", ["--version"], {
    env,
    cwd,
    encoding: "utf8",
  }).trim();

  expectPinnedVersion(executable, `opencode v${serviceVersion}`);
}

/** Reject an unexpected API path before it can count as a model call. */
function expectCompletionPath(observed: IncomingMessage["url"], expected: string) {
  assert.equal(observed, expected);
}

/** Require exactly one provider dispatch at the end of the bounded wait. */
function expectProviderCalls(observed: number, expected: number) {
  assert.equal(observed, expected);
}

/** Report the first child or HTTP failure to the scenario, including failures during startup. */
function failureChannel() {
  const controller = new AbortController();

  const pending = new Set<Promise<void>>();

  /** Keep outstanding client and HTTP work alive until its cleanup finishes. */
  function track(work: Promise<void>) {
    pending.add(work);

    /** Completed requests no longer need to be joined at shutdown. */
    function release() {
      pending.delete(work);
    }

    void work.catch(report).then(release);

    return work;
  }

  /** Join work interrupted by shutdown without replacing the original failure. */
  async function settle() {
    await Promise.allSettled(pending);
  }

  /** Remember the original error without throwing from a Node event listener. */
  function report(error: unknown) {
    controller.abort(error);
  }

  /** Surface the recorded cause at a synchronous boundary. */
  function check() {
    controller.signal.throwIfAborted();
  }

  /** Subscribe before starting the client so a synchronous failure cannot be missed. */
  function watchFailure() {
    return once(controller.signal, "abort").then(check);
  }

  /** Fail a blocked scenario promptly when the model cannot answer it. */
  async function watch(scenario: () => Promise<void>) {
    check();

    const failure = watchFailure();

    await Promise.race([track(scenario()), failure]);
  }

  return {
    report,
    check,
    watch,
    track,
    settle,
  };
}

/** Count requests before handing them off and route request failures back to the test. */
function modelEndpoint(
  respond: Driver<ChildProcess>["respond"],
  failures: ReturnType<typeof failureChannel>,
) {
  let count = 0;

  /** Validate and dispatch a request without exposing a rejected listener promise to Node. */
  async function receive(request: IncomingMessage, response: ServerResponse) {
    try {
      expectCompletionPath(request.url, "/v1/chat/completions");

      count++;

      await respond(request, response);
    } catch (error) {
      // A broken fixture must fail the owner rather than leave OpenCode waiting for an answer.
      failures.report(error);

      response.destroy();
    }
  }

  /** Join even a handler that keeps working after it sent its response. */
  function dispatch(request: IncomingMessage, response: ServerResponse) {
    failures.track(receive(request, response));
  }

  const provider = createServer(dispatch);

  provider.on("error", failures.report);

  /** Return the number of accepted chat requests, including any held response. */
  function calls() {
    return count;
  }

  /** Poll for up to ten seconds without masking a failure in the HTTP handler. */
  async function waitForRequest() {
    /** Stop on the first dispatch or at the existing fixture deadline. */
    function waiting(attempt: number) {
      return attempt < 100 && !count;
    }

    for (let attempt = 0; waiting(attempt); attempt++) {
      failures.check();

      await delay(100);
    }

    expectProviderCalls(count, 1);
  }

  return {
    provider,
    calls,
    waitForRequest,
  };
}

/** Reject a missing address or a non-TCP listener before building the model URL. */
function expectTcpPort(
  observed: ReturnType<Server["address"]>,
  expected: "number",
): asserts observed is AddressInfo {
  const port = typeof observed === "object" ? observed?.port : undefined;

  assert.equal(typeof port, expected);
}

/** Bind to loopback before advertising a concrete provider port. */
async function listen(provider: ReturnType<typeof createServer>) {
  provider.listen(0, "127.0.0.1");

  await once(provider, "listening");

  const address = provider.address();

  expectTcpPort(address, "number");

  return providerModel(address.port);
}

/** Require a loopback URL without including the service log in a failed assertion. */
function expectServiceUrl(
  observed:
    /** The service announced its loopback URL. */
    | string
    /** Startup ended without an address. */
    | undefined,
  expected: RegExp,
): asserts observed is string {
  assert.match(observed ?? "", expected);
}

/** Collect the service address across interleaved writes until its owner stops listening. */
function captureStartup(child: ChildProcess) {
  const streams = [child.stdout, child.stderr];

  const loopback = /http:\/\/127\.0\.0\.1:\d+/u;

  let log = "";

  /** Preserve a URL split across multiple writes. */
  function append(chunk: Buffer) {
    log += chunk;
  }

  for (const stream of streams) {
    stream?.on("data", append);
  }

  /** Release both listeners even if the child exits before announcing its address. */
  function release() {
    for (const stream of streams) {
      stream?.off("data", append);
    }
  }

  /** Stop waiting at the original deadline, on exit or on the first loopback announcement. */
  function waiting(attempt: number) {
    return attempt < 100 && !loopback.test(log) && running(child);
  }

  /** Require a valid address while keeping the process output private. */
  function address() {
    const baseUrl = log.match(loopback)?.[0];

    expectServiceUrl(baseUrl, loopback);

    return baseUrl;
  }

  return {
    waiting,
    address,
    release,
  };
}

/**
 * Discover OpenCode's ephemeral HTTP address from either startup stream.
 * @param child - Already spawned service with captured output.
 * @param failures - Owner of errors emitted during startup.
 * @returns The first loopback URL or a failure on exit or exhaustion of 100 polls.
 */
async function serviceUrl(child: ChildProcess, failures: ReturnType<typeof failureChannel>) {
  const startup = captureStartup(child);

  try {
    for (let attempt = 0; startup.waiting(attempt); attempt++) {
      failures.check();

      await delay(100);
    }

    failures.check();

    return startup.address();
  } finally {
    startup.release();
  }
}

/** A child that exited normally or by signal no longer needs a shutdown request. */
function running(child: ChildProcess) {
  return child.exitCode === null && child.signalCode === null;
}

/** Observe closure before starting any work, including a failed spawn or early exit. */
function serviceClosure(child: ChildProcess, failures: ReturnType<typeof failureChannel>) {
  child.on("error", failures.report);

  child.stdin?.on("error", failures.report);

  return new Promise<void>(
    /** Complete on stream closure even when an earlier error already reached the owner. */
    function observeClose(resolve) {
      child.once(
        "close",
        /** Release the caller after Node has finished closing the service streams. */
        function closed() {
          resolve();
        },
      );
    },
  );
}

/** Own the child from spawn through shutdown, while the provider still accepts requests. */
async function useService<Server extends ChildProcess>(
  driver: Driver<Server>,
  run: (service: Service) => Promise<void>,
  installation: ReturnType<typeof environment>,
  model: ReturnType<typeof modelEndpoint>,
  failures: ReturnType<typeof failureChannel>,
) {
  const directory = join(installation.HOME, "workspace");

  mkdirSync(directory);

  checkExecutable(directory, installation);

  const config = await listen(model.provider);

  const cwd = driver.setup(installation.HOME, directory, config);

  const child = driver.start(cwd, installation);

  const closed = serviceClosure(child, failures);

  try {
    const baseUrl = await serviceUrl(child, failures);

    const credentials = Buffer.from("opencode:" + installation.OPENCODE_PASSWORD);

    /** Attach a client to the workspace and the provider bound to this child. */
    async function runScenario() {
      await run({
        baseUrl,
        directory: cwd,
        headers: {
          authorization: "Basic " + credentials.toString("base64"),
        },
        calls: model.calls,
        waitForRequest: model.waitForRequest,
      });
    }

    await failures.watch(runScenario);
  } finally {
    // OpenCode can still contact the provider while it flushes its last session.
    if (running(child)) {
      await driver.stop(child, closed);
    } else {
      await closed;
    }
  }
}

/** Stop accepting requests before disconnecting clients and waiting for their cleanup. */
async function closeProvider(
  provider: ReturnType<typeof createServer>,
  failures: ReturnType<typeof failureChannel>,
) {
  try {
    provider.close();

    provider.closeAllConnections();
  } finally {
    // A provider error can win the race while the client still needs its workspace.
    await failures.settle();
  }
}

/**
 * Give a real OpenCode client a private home, provider, process and request counters.
 * @param driver - Workspace, response and process policies bound to this scenario.
 * @param run - Client operations to run once the server announces its address.
 * @returns Completion after shutdown; setup, HTTP, client and cleanup failures reject.
 */
export async function withLoopbackService<Server extends ChildProcess>(
  driver: Driver<Server>,
  run: (service: Service) => Promise<void>,
) {
  const temporary = mkdtempSync(join(tmpdir(), "tessera-"));

  try {
    const installation = environment(driver.homePath(temporary));

    const failures = failureChannel();

    const model = modelEndpoint(driver.respond, failures);

    try {
      await useService(driver, run, installation, model, failures);
    } finally {
      await closeProvider(model.provider, failures);
    }

    failures.check();
  } finally {
    rmSync(temporary, {
      recursive: true,
      force: true,
    });
  }
}
