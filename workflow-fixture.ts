import { spawn, type ChildProcess, type StdioOptions } from "node:child_process";
import type { Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { PgClient } from "@effect/sql-pg";
import { ManagedRuntime, Redacted, Schema as S } from "effect";
import type { Ticket } from "./core/guided.ts";
import type { HarnessTicket } from "./core/harness.ts";
import { launchArguments } from "./launch.ts";

/** Both restart workers use an isolated OpenCode endpoint and an explicit fixture model. */
export const WorkerService = S.Struct({
  /** Supply the service base URL with hostname 127.0.0.1. */
  baseUrl: S.String,

  /** Supply request headers as string names paired with string values. */
  headers: S.Record(S.String, S.String),

  /** Start the worker in the fixture checkout, with its parent as the isolated home. */
  directory: S.String,

  /** Scope runtime grants to this fixture workspace. */
  workspace: S.String,

  /** Supply both the model identifier and its provider identifier. */
  model: S.Struct({
    /** Supply the identifier of the model the service uses. */
    id: S.String,
    /** Supply the identifier of the selected model's provider. */
    providerID: S.String,
  }),
});

/** Exit points for guided session creation, prompt dispatch and cancellation. */
export const GuidedCrash = S.Literals([
  /** Exit with code 75 after fully reading the successful reply to a session creation. */
  "created",
  /** Exit with code 71 before allowing the resume action. */
  "before",
  /** Exit with code 72 after fully reading a successful prompt response. */
  "after",
  /** Exit with code 73 before allowing a cancellation request. */
  "interrupt",
  /** Run the worker without inducing a crash. */
  "never",
]);

/** Coordination protocol between a harness child and its parent test. */
export const HarnessMode = S.Literals([
  /** Exit with code 74 after reading a successful prompt response. */
  "crash",
  /** Run the workflow without simulating a crash or pausing for a message. */
  "run",
  /** Signal readiness after the first response and wait for a message. */
  "race",
]);

/** A restart uses the original ticket and only its workflow's fault injection settings. */
type RestartRequest =
  /** Guided can interrupt an individual session creation, prompt or cancellation request. */
  | {
      /** Resume this guided execution. */
      ticket: Ticket;
      /** Select the response boundary at which the guided worker exits. */
      directive: {
        /** Corresponds to a crash point in the guided worker's input schema. */
        crash: typeof GuidedCrash.Type;
      };
    }
  /** Harness can simulate a lost reply or pause for a competing action. */
  | {
      /** Resume this harness and its outstanding child operations. */
      ticket: HarnessTicket;
      /** Select the child workflow's response to the first service reply. */
      directive: {
        /** Corresponds to a coordination mode in the harness worker's input schema. */
        mode: typeof HarnessMode.Type;
      };
    };

/** Write a complete stdin payload and observe both process exit and stream failure. */
async function monitorDelivery(
  child: ChildProcess,
  input: Writable,
  exited: ReturnType<typeof once>,
  payload: string,
) {
  const written = finished(input, {
    readable: false,
  });

  try {
    input.end(payload);

    const [event] = await Promise.all([exited, written]);

    return event;
  } catch (error) {
    child.kill();

    // The first failure belongs to the caller; drain the other operation before returning it.
    await Promise.allSettled([exited, written]);

    throw error;
  }
}

/**
 * Bind the worker entry point and stdio channels while keeping credentials off the command line.
 * @param entry - Module URL of the restart worker.
 * @param stdio - Channels for stdin, logging and optional child coordination.
 * @returns A launcher whose caller owns the child and its exit promise.
 */
export function bindRestartWorker(entry: URL, stdio: StdioOptions) {
  const script = fileURLToPath(entry);

  /** Start an isolated worker and expose its exit event to the test that owns it. */
  function start(
    service: typeof WorkerService.Type,
    readConnection: () => Redacted.Redacted<string>,
    signal: AbortSignal,
    request: RestartRequest,
  ) {
    const child = spawn(process.execPath, [...launchArguments, script], {
      cwd: service.directory,
      env: {
        HOME: dirname(service.directory),
        PATH: process.env.PATH,
      },
      stdio,
      signal,
    });

    // A worker can exit during serialization or while stdin is still flushing.
    const exited = once(child, "exit");

    try {
      if (!child.stdin) {
        throw Error("Missing worker input");
      }

      const payload = JSON.stringify({
        ticket: request.ticket,
        url: Redacted.value(readConnection()),
        service,
        ...request.directive,
      });

      return {
        child,
        exited: monitorDelivery(child, child.stdin, exited, payload),
      };
    } catch (error) {
      // A synchronous setup failure leaves no caller to reap the worker.
      child.kill();

      void Promise.allSettled([exited]);

      throw error;
    }
  }

  return start;
}

const startGuided = bindRestartWorker(new URL("./guided-worker.ts", import.meta.url), [
  "pipe",
  "ignore",
  "ignore",
]);

/**
 * Start a Guided restart and leave signal handling to the calling scenario.
 * @param service The isolated OpenCode endpoint and workspace.
 * @param readConnection Supply the database address only when writing the worker's input.
 * @param ticket Resume the execution at this journal cursor.
 * @param crash Select the fault boundary in the worker.
 * @param signal Abort the child if the test ends early.
 * @returns The exit event registered before the worker received its ticket.
 */
export function guidedWorkerExit(
  service: typeof WorkerService.Type,
  readConnection: () => Redacted.Redacted<string>,
  ticket: Ticket,
  crash: typeof GuidedCrash.Type,
  signal: AbortSignal,
) {
  const { exited } = startGuided(service, readConnection, signal, {
    ticket,
    directive: {
      crash,
    },
  });

  return exited;
}

/**
 * Distinguish an intentional crash exit from termination by a signal.
 * @param exited Exit event subscribed before the worker received its ticket.
 * @param scenario Fault injection point to identify in the termination error.
 * @returns The numeric exit code, including expected nonzero crash codes.
 */
export async function workerExit(exited: Promise<readonly unknown[]>, scenario: string) {
  const [code, reason] = await exited;
  if (typeof code !== "number") {
    throw Error(`Worker ${scenario} terminated by ${reason}`);
  }

  return code;
}

/** Endpoints supplied by the test that owns the database and service. */
type Endpoints = {
  /** Connect DBOS and the step runtime to this disposable database. */
  readonly url: string;
  /** Send requests to this test's local OpenCode service. */
  readonly service: typeof WorkerService.Type;
};

/** Reject non-loopback hosts before a worker can send a request or open a database. */
function hasExternalEndpoint({ url, service }: Endpoints) {
  /** Flag hostnames other than 127.0.0.1 or throw on invalid URLs. */
  function hasUnexpectedFixtureHost(value: string) {
    return new URL(value).hostname !== "127.0.0.1";
  }

  return [url, service.baseUrl].some(hasUnexpectedFixtureHost);
}

/**
 * Decode stdin and reject nonlocal endpoints before creating the host.
 * @param schema - The worker's expected ticket and fault-injection contract.
 * @returns A validated request scoped to the local test service and database.
 */
export function readWorkerInput<Input extends Endpoints>(schema: S.Decoder<Input>) {
  const input = S.decodeUnknownSync(schema)(JSON.parse(readFileSync(0, "utf8")));

  if (hasExternalEndpoint(input)) {
    throw Error("Expected local fixtures");
  }

  return input;
}

/** Give each worker its own PostgreSQL runtime for all steps of the resumed workflow. */
function openDatabase(url: string) {
  return ManagedRuntime.make(
    PgClient.layer({
      url: Redacted.make(url),
    }),
  );
}

/** Select the persisted application namespace without starting an admin server in the child. */
function configureWorker(name: string, url: string) {
  DBOS.setConfig({
    name,
    applicationVersion: "v1",
    systemDatabaseUrl: url,
    enableOTLP: false,
    runAdminServer: false,
    logLevel: "error",
  });
}

/** Bind the original DBOS identity to the matching workflow and ticket type. */
type Restart<Ticket> = {
  /** Name of the test application recorded by DBOS. */
  name: string;
  /** Reuse this workflow ID across child processes to resume the same execution. */
  workflowID: string;
  /** Database shared by DBOS and the step runtime. */
  url: string;
  /** The original ticket supplied to the registered workflow. */
  ticket: Ticket;
  /** Register the domain workflow with the child process's step executor. */
  register: (
    runStep: ReturnType<typeof openDatabase>["runPromise"],
  ) => (ticket: Ticket) => Promise<void>;
};

/** Register before recovery, await durable completion and shut down DBOS before releasing its step runtime. */
export async function runRestart<Ticket>({
  name,
  workflowID,
  url,
  ticket,
  register,
}: Restart<Ticket>) {
  const database = openDatabase(url);

  try {
    configureWorker(name, url);

    // DBOS may start recovering an interrupted workflow as soon as launch begins.
    const workflow = register(database.runPromise.bind(database));

    try {
      await DBOS.launch();

      const handle = await DBOS.startWorkflow(workflow, {
        workflowID,
      })(ticket);

      await handle.getResult();
    } finally {
      // Recovery can still run steps until shutdown has been attempted.
      await DBOS.shutdown();
    }
  } finally {
    // A failed registration or shutdown must not strand the step connection pool.
    await database.dispose();
  }
}

/** Signal an unexpected failure without disclosing the worker's input or service credentials. */
export function markWorkerFailure() {
  process.exitCode = 1;
}
