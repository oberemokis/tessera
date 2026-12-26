import { execFile, type ExecFileException } from "node:child_process";
import { Effect, Schema as S } from "effect";
import { OperationId } from "../core/vocabulary.ts";
import { uncertain, unknownOperationOutcome } from "./operations.ts";
import { decideRecovery, type RecoveryFact, type SavedBinding } from "./recovery.ts";
import type { RuntimeFailure } from "./runtime.ts";
import type { NewWork } from "./work-store.ts";
import type { WorkDecision, WorkObservation, WorkUnit } from "./work.ts";

/** Supply an identity of Orca. A blank one could not find the worker again. */
const identity = S.String.check(S.isPattern(/\S/u));

/** The identities of one dispatch, taken from the first answer of Orca about it. */
export const OrcaWorker = S.Struct({
  /** Identify the run of Orca that holds the task. */
  runId: identity,

  /** Identify the task. */
  taskId: identity,

  /** Identify this one attempt at the task. */
  dispatchId: identity,

  /** Name the worktree of the worker as Orca does. */
  workspace: identity,

  /** Identify the terminal of the worker. */
  terminal: identity,
});

/** Receive the identities of one dispatch. */
export type OrcaWorker = typeof OrcaWorker.Type;

/** How one command of Orca ended. */
export type OrcaAnswer = {
  /** Receive the exit code. Orca also answers with a receipt when it is not 0. */
  readonly exitCode: number;

  /** Receive everything that the command wrote to its standard output. */
  readonly stdout: string;
};

/** Run one command of Orca. It fails only if there is no answer at all. */
export type OrcaCommand = (args: readonly string[]) => Effect.Effect<OrcaAnswer, RuntimeFailure>;

/** Say which Orca runs the commands, and with which directories. */
export type OrcaInstallation = {
  /** Supply the absolute path of the command line. */
  readonly binary: string;

  /** Supply the home directory for the command. */
  readonly home: string;

  /** Supply the search path for the command. */
  readonly path: string;

  /** Supply the directory in which Orca keeps its data. */
  readonly userData: string;
};

/** End a command after this time, in milliseconds. */
const commandTimeout = 20_000;

/** Accept at most this much output of a command, in bytes. */
const outputLimit = 1024 * 1024;

/** How Node reports the end of a process. */
type ProcessEnd =
  /** The process did not exit with 0, or it never started. */
  | ExecFileException
  /** The process exited with 0. */
  | null;

/** Read the exit code, or nothing if the process did not end with an ordinary exit. */
function exitCodeOf(end: ProcessEnd) {
  if (end === null) {
    return 0;
  }

  // A signal leaves no number. A failed start, an abort and too much output leave a text.
  return typeof end.code === "number" ? end.code : undefined;
}

/**
 * Run a binary once, without a shell.
 * @param binary Absolute path of the binary.
 * @param args Arguments, which reach the binary as they are.
 * @param environment All variables that the process receives.
 * @param signal Ends the process when it aborts.
 * @returns The exit code and the output. The promise rejects if there is no ordinary exit.
 */
function runBinary(
  binary: string,
  args: readonly string[],
  environment: Readonly<Record<string, string>>,
  signal: AbortSignal,
) {
  return new Promise<OrcaAnswer>(
    /** Start the process and settle the promise at its end. */
    function startProcess(resolve, reject) {
      /** Accept only an ordinary exit, because any other end may have cut the output. */
      function conclude(end: ProcessEnd, stdout: string) {
        const exitCode = exitCodeOf(end);

        if (exitCode === undefined) {
          reject(uncertain);

          return;
        }

        resolve({
          exitCode,
          stdout,
        });
      }

      execFile(
        binary,
        args,
        {
          env: environment,
          timeout: commandTimeout,
          maxBuffer: outputLimit,
          // A process could ignore any other signal and outlive its limit.
          killSignal: "SIGKILL",
          encoding: "utf8",
          windowsHide: true,
          signal,
        },
        conclude,
      );
    },
  );
}

/**
 * Bind the command line of one installation, without any credential of Tessera.
 * @param installation Binary and directories that the commands use.
 * @returns A function that runs one command.
 */
export function orcaCommand(installation: OrcaInstallation): OrcaCommand {
  const { binary, home, path, userData } = installation;

  // Any further variable could hand a credential or the terminal of the caller to Orca.
  const environment = {
    HOME: home,
    PATH: path,
    ORCA_USER_DATA_PATH: userData,
  };

  /** Run one command. The error of Node names the binary and its arguments, so it is dropped. */
  function runCommand(args: readonly string[]) {
    /** Start the process when the effect runs, and end it when the effect is interrupted. */
    function start(signal: AbortSignal) {
      return runBinary(binary, args, environment, signal);
    }

    return Effect.tryPromise({
      try: start,
      catch: unknownOperationOutcome,
    });
  }

  return runCommand;
}

/**
 * Describe one dispatch as native work of an attempt.
 * @param worker Identities of the dispatch.
 * @param needs What the stage needs from the worker.
 * @returns The unit to enroll. Its native identities decode back to the same worker.
 */
export function workerUnit(worker: OrcaWorker, needs: WorkUnit["needs"]): NewWork {
  return {
    // A second attempt at the same task is other work, so the task cannot be the key.
    key: worker.dispatchId,
    kind: "worker",
    needs,
    native: {
      runId: worker.runId,
      taskId: worker.taskId,
      dispatchId: worker.dispatchId,
      workspace: worker.workspace,
      terminal: worker.terminal,
    },
  };
}

/** What Orca says about one dispatch, in its own words. */
const WorkerFacts = S.Struct({
  /** Receive the ID of the dispatch. */
  dispatchId: S.String,

  /** Receive the ID of the task. */
  taskId: S.String,

  /** Receive the ID of the run. */
  runId: S.String,

  /** Receive the state of the dispatch, which says nothing about its process. */
  state: S.String,

  /** Receive the step that the dispatch has reached. No fact is taken from it. */
  stage: S.String,

  /** Receive what Orca knows about the process. Details can follow in parentheses. */
  liveness: S.String,

  /** Receive the ID of the terminal. It is absent after a handover or a release. */
  terminal: S.optionalKey(S.String),

  /** Receive what became of the terminal. An absent key says nothing about it. */
  terminalState: S.optionalKey(S.String),

  /** Receive the worktree. Without one the worker cannot be the enrolled one. */
  workspace: S.optionalKey(S.String),
});

/** Receive the checked words of Orca about one dispatch. */
type WorkerFacts = typeof WorkerFacts.Type;

/** Refuse output that is no successful answer. Further fields pass, because Orca adds some. */
const decodeAnswer = S.decodeUnknownEffect(
  S.fromJsonString(
    S.Struct({
      /** Orca sets this to true only for a successful command. */
      ok: S.Literal(true),

      /** Receive the facts about the dispatch. */
      result: WorkerFacts,
    }),
  ),
);

/** Translate the state of a dispatch. An unconfirmed start or stop is left to the fallback. */
const outcomes = new Map<string, WorkObservation["outcome"]>([
  ["succeeded", "succeeded"],
  ["failed", "failed"],
  ["stopped", "cancelled"],
  ["abandoned", "cancelled"],
  ["starting", "pending"],
  ["ready", "pending"],
  ["stopping", "pending"],
]);

/** Translate the liveness. Only these exact words prove something about the process. */
const processes = new Map<string, WorkObservation["process"]>([
  ["exited", "exited"],
  ["live", "running"],
]);

/** Translate the state of the terminal. An unconfirmed release is left to the fallback. */
const releases = new Map<string, NonNullable<WorkObservation["release"]>>([
  ["active", "held"],
  ["reclaimable", "held"],
  ["retained", "held"],
  ["release_pending", "pending"],
  ["released", "released"],
]);

/** Read the outcome. A state that Tessera does not know is unknown. */
function outcomeOf({ state }: WorkerFacts) {
  return outcomes.get(state) ?? "unknown";
}

/** Read whether the process can still write. The state is no proof, so it is not consulted. */
function processOf({ liveness }: WorkerFacts) {
  return processes.get(liveness) ?? "unverifiable";
}

/** Read the release. Leave the key out if Orca does not mention the terminal. */
function releaseField({ terminalState }: WorkerFacts): Pick<WorkObservation, "release"> {
  if (terminalState === undefined) {
    return {};
  }

  return {
    release: releases.get(terminalState) ?? "unknown",
  };
}

/** Translate the words of Orca. It gives no verdict of a check, so the observation has none. */
function observationOf(facts: WorkerFacts): WorkObservation {
  return {
    key: facts.dispatchId,
    outcome: outcomeOf(facts),
    process: processOf(facts),
    ...releaseField(facts),
  };
}

/** Name the change that the answer reports. A process without a proven state may still write. */
function recoveryEventOf(facts: WorkerFacts): RecoveryFact["event"] {
  return processOf(facts) === "unverifiable" ? "exit-uncertain" : "reconnect";
}

/** Read the directory. Leave the key out if Orca names no worktree. */
function directoryField({ workspace }: WorkerFacts): Pick<RecoveryFact, "directory"> {
  if (workspace === undefined) {
    return {};
  }

  return {
    directory: workspace,
  };
}

/**
 * Translate the words of Orca about one dispatch into the fields that recovery compares.
 * @param facts Checked answer of Orca.
 * @returns Only what Orca says. It knows no operation, checkout, candidate or adapter of Tessera.
 */
export function workerRecoveryFact(facts: WorkerFacts): RecoveryFact {
  return {
    source: "orca",
    event: recoveryEventOf(facts),
    session: facts.dispatchId,
    ...directoryField(facts),
  };
}

/**
 * Stand for the operation of an enrolled worker, because its identities do not include one.
 * Orca reports no operation either, so this value is only ever compared with itself.
 */
const enrolledOperation = S.decodeUnknownSync(OperationId)("OP-enrolled-worker");

/** Describe an enrolled worker as the binding that recovery compares. */
function bindingOf({ dispatchId, workspace }: OrcaWorker): SavedBinding {
  return {
    adapter: "orca",
    operationId: enrolledOperation,
    session: dispatchId,
    checkout: workspace,
    directory: workspace,
  };
}

/** Report from the enrollment what Orca cannot confirm. The session and directory stay open. */
function enrollmentFact({ operationId, checkout }: SavedBinding): RecoveryFact {
  return {
    source: "tessera",
    event: "reconnect",
    operationId,
    checkout,
  };
}

/** Count the worker as unfinished, because its identity alone must never release the lease. */
function unfinishedWork({ dispatchId }: OrcaWorker): WorkDecision {
  return {
    decision: "wait",
    keys: [dispatchId],
  };
}

/** Tell whether the shared rule takes the answer for one about the enrolled dispatch. */
function isSavedDispatch(facts: WorkerFacts, worker: OrcaWorker) {
  const saved = bindingOf(worker);

  const reports = [enrollmentFact(saved), workerRecoveryFact(facts)];

  const { attach } = decideRecovery(saved, reports, unfinishedWork(worker));

  return attach === "reattach";
}

/** Tell whether the facts are about the enrolled worker and not about somebody else's. */
function isEnrolled(facts: WorkerFacts, worker: OrcaWorker) {
  // Orca omits the terminal after a handover or a release, so only a present one has to match.
  const { terminal = worker.terminal } = facts;

  // The shared rule knows no task, run or terminal, so these identities are compared here.
  return (
    isSavedDispatch(facts, worker) &&
    facts.taskId === worker.taskId &&
    facts.runId === worker.runId &&
    terminal === worker.terminal
  );
}

/** Name a command of Orca about one dispatch. */
type CommandName =
  /** Show what Orca knows about the worker. */
  | "worker-show"
  /** Stop the worker. */
  | "worker-stop"
  /** Release the terminal of a settled worker. */
  | "worker-release";

/** Write the arguments of one command about a worker. */
function argumentsFor(name: CommandName, { dispatchId }: OrcaWorker, options: readonly string[]) {
  return [
    "orchestration",
    name,
    "--dispatch",
    dispatchId,
    ...options,
    "--environment",
    "local",
    "--json",
  ];
}

/** Read the facts about the enrolled worker once. An unusable answer is an unknown outcome. */
const readWorker = Effect.fn(function* (command: OrcaCommand, worker: OrcaWorker) {
  const { exitCode, stdout } = yield* command(argumentsFor("worker-show", worker, []));

  // The output of a failed command can still look like a whole answer.
  if (exitCode !== 0) {
    return yield* uncertain;
  }

  // The error of the schema can quote the output, so it is replaced.
  const { result } = yield* decodeAnswer(stdout).pipe(Effect.mapError(unknownOperationOutcome));

  if (!isEnrolled(result, worker)) {
    return yield* uncertain;
  }

  return result;
});

/** A request that changes a worker. */
type WorkerRequest = {
  /** Name the command that sends the request. */
  readonly name: Exclude<CommandName, "worker-show">;

  /** Tell from the current facts whether the request has to be sent. */
  readonly isDue: (facts: WorkerFacts) => boolean;
};

/** Tell whether the outcome can still change. An unknown one can, so it does not prevent a stop. */
function hasOpenOutcome(facts: WorkerFacts) {
  const outcome = outcomeOf(facts);

  return outcome === "pending" || outcome === "unknown";
}

/** Tell whether there is still something to stop. */
function isStoppable(facts: WorkerFacts) {
  return processOf(facts) !== "exited" && hasOpenOutcome(facts);
}

/** Every documented word about the process, alone or with details in parentheses. */
const documentedLiveness = /^(?:live|unverifiable|exited)(?: \(.*\))?$/su;

/** Tell whether Orca describes the process in a word that Tessera knows. */
function hasDocumentedLiveness({ liveness }: WorkerFacts) {
  return documentedLiveness.test(liveness);
}

/** Tell whether the terminal waits for its release. The neutral word also covers one in use. */
function isReclaimable({ terminalState }: WorkerFacts) {
  return terminalState === "reclaimable";
}

/** Tell whether the terminal of a settled worker waits for its release. */
function isReleasable(facts: WorkerFacts) {
  // A process that is not proven to have exited is no obstacle here, but it still holds the lease.
  return isReclaimable(facts) && !hasOpenOutcome(facts) && hasDocumentedLiveness(facts);
}

/** Stop a worker unless it has exited or settled. */
const stopRequest: WorkerRequest = {
  name: "worker-stop",
  isDue: isStoppable,
};

/** Release the terminal of a settled worker unless it is in use, kept or already requested. */
const releaseRequest: WorkerRequest = {
  name: "worker-release",
  isDue: isReleasable,
};

/** Send a request at most once, only if it is due, and report the last facts about the worker. */
const requestOnce = Effect.fn(function* (
  command: OrcaCommand,
  worker: OrcaWorker,
  request: WorkerRequest,
  requestId: string,
) {
  // Read first, so that the worker of somebody else never receives a request.
  const before = yield* readWorker(command, worker);

  if (!request.isDue(before)) {
    return observationOf(before);
  }

  // The receipt stays unread, because it proves neither an exit nor a release.
  yield* command(argumentsFor(request.name, worker, ["--retry-request", requestId]));

  const after = yield* readWorker(command, worker);

  return observationOf(after);
});

/**
 * Report what Orca says about one enrolled worker. It starts and changes nothing.
 * @param command Runs a command of Orca.
 * @param worker Identities that the answer has to carry.
 * @returns The separate facts about the worker, or an unknown outcome without a usable answer.
 */
export function observeWorker(
  command: OrcaCommand,
  worker: OrcaWorker,
): Effect.Effect<WorkObservation, RuntimeFailure> {
  return readWorker(command, worker).pipe(Effect.map(observationOf));
}

/**
 * Ask Orca to stop one worker that is not settled, and report what is known afterwards.
 * @param command Runs a command of Orca.
 * @param worker Identities that the answer has to carry.
 * @param requestId Names the request. Orca replays the answer to a repeated name.
 * @returns The facts after the request, or the current ones if there is nothing to stop.
 * A receipt alone never proves an exit.
 */
export function stopWorker(
  command: OrcaCommand,
  worker: OrcaWorker,
  requestId: string,
): Effect.Effect<WorkObservation, RuntimeFailure> {
  return requestOnce(command, worker, stopRequest, requestId);
}

/**
 * Ask Orca to release the terminal of one worker, and report what is known afterwards.
 * It needs a reclaimable terminal, a final outcome and a documented word about the process.
 * @param command Runs a command of Orca.
 * @param worker Identities that the answer has to carry.
 * @param requestId Names the request. Orca replays the answer to a repeated name.
 * @returns The facts after the request, or the current ones if no release is due.
 * A receipt alone never proves a release.
 */
export function releaseWorker(
  command: OrcaCommand,
  worker: OrcaWorker,
  requestId: string,
): Effect.Effect<WorkObservation, RuntimeFailure> {
  return requestOnce(command, worker, releaseRequest, requestId);
}
