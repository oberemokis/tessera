import { randomUUID } from "node:crypto";
import { Effect, Schedule } from "effect";
import {
  type Installation,
  type Kept,
  type Step,
  stoppedAt,
  type StopReason,
} from "./acceptance-contract.ts";
import { sortedJson } from "./acceptance-evidence.ts";
import { HarnessBlocked, type HarnessKey, type Leaf, type Output } from "./core/harness.ts";
import { type HarnessHost, readHarness, startHarness, stepHarness } from "./harness.ts";
import { agentContract } from "./runtime/adapters.ts";
import { startExecution } from "./state/postgres.ts";
import type { Reference } from "./state/postgres-artifacts.ts";
import { progressHead } from "./state/postgres-progress.ts";

/** Wait this long before the program asks again for an agent that still works. */
const AGENT_POLL_MS = 250;

/** Give up after this many steps in a row without a new cursor, which takes ten minutes. */
const MAX_IDLE_STEPS = 2400;

/** Repeat an observation without a clear state this many times, which takes ten seconds. */
const MAX_UNKNOWN_STEPS = 40;

/** Stop a harness that only stores an artifact after one minute. */
const STORING_TIMEOUT_MS = 60000;

/**
 * Limit the brief of a harness and the input of a tool to this many characters, because
 * `core/harness.ts` refuses a longer text. It does so only after the execution has started.
 */
export const MAX_TEXT_LENGTH = 4096;

/** Supply the settings of a leaf that is the whole plan: it has no parent, input or second attempt. */
export const onlyLeaf = {
  parent: null,
  input: null,
  when: "always",
  failure: "block",
  units: 1,
  maxAttempts: 1,
} as const;

/** Say where a new execution belongs and what it rests on. */
export type ExecutionStart = {
  /** Name the project and the run. A run without a record begins with this execution. */
  readonly run: Pick<
    HarnessKey,
    /** Name the project. */
    | "projectId"
    /** Name the run. */
    | "runId"
  >;

  /** Name the task that the execution works on. */
  readonly taskId: string;

  /** List the evidence that the operator must still be able to read when the execution starts. */
  readonly evidence: readonly Reference[];
};

/** Describe a harness with one leaf. */
export type LeafWork = {
  /** Name the revision that the leaf works on. */
  readonly revision: string;

  /** State the purpose in at most 4,096 characters. */
  readonly brief: string;

  /** Stop the harness after this many milliseconds. */
  readonly timeoutMs: number;

  /** Supply the check or the agent. Spread `onlyLeaf` into it. */
  readonly leaf: Leaf;
};

/**
 * Write the input of a storing tool. The tool stores the exact bytes of `content`.
 * @param artifact JSON data.
 * @returns JSON text whose `content` is the sorted JSON text of the artifact.
 */
function storingInput(artifact: unknown) {
  return JSON.stringify({
    content: sortedJson(artifact),
  });
}

/**
 * Tell whether a storing tool accepts an artifact. Ask before an execution starts, because the
 * harness refuses a longer input only after that.
 * @param artifact JSON data.
 * @returns Whether the whole input of the tool has at most 4,096 characters.
 */
export function fitsStorage(artifact: unknown): boolean {
  return storingInput(artifact).length <= MAX_TEXT_LENGTH;
}

/** Name the steps for which the host registers a storing tool. */
type StoringStep = Extract<
  Step,
  /** Store the requirements. */
  | "requirements"
  /** Store the candidate. */
  | "development"
  /** Store the check results. */
  | "testing"
  /** Store the answer of the reviewer. */
  | "review"
  /** Store the findings of the study. */
  | "study"
>;

/**
 * Describe the harness whose only check stores an artifact through the tool `acceptance-<step>`.
 * @param step Step of the host program that produced the artifact and has a storing tool.
 * @param request Producer and revision that the workflow expects in the checked output.
 * @param artifact JSON data that `fitsStorage` accepts.
 * @returns The work for `runLeaf`.
 */
export function storingWork(
  step: StoringStep,
  {
    producer,
    revision,
  }: Pick<
    Output,
    /** Name the stage as the workflow identifies it. */
    | "producer"
    /** Name the revision that the stage works on. */
    | "revision"
  >,
  artifact: unknown,
): LeafWork {
  return {
    revision,
    brief: `Store the artifact of the step ${step}.`,
    timeoutMs: STORING_TIMEOUT_MS,
    leaf: {
      ...onlyLeaf,
      _tag: "check",
      id: producer,
      grants: ["check"],
      rule: "stored",
      tool: {
        contract: {
          id: `acceptance-${step}`,
          version: agentContract.version,
        },

        // The digest of the stored bytes is the reference that the workflow expects.
        input: storingInput(artifact),
      },
    },
  };
}

/**
 * Hand one item to the host, which has to store it before the program goes on.
 * @param installation Host that stores the item.
 * @param item Matter that the program can leave open.
 * @returns Nothing. A rejection fails like the one of a client.
 */
export function keepItem(installation: Installation, item: Kept) {
  /** Let the host store the item. */
  function store() {
    return installation.keep(item);
  }

  return Effect.tryPromise(store);
}

/** Start one execution as the operator, at the present version of the run. */
const startWork = Effect.fn(function* (
  installation: Installation,
  { run, taskId, evidence }: ExecutionStart,
) {
  const { guided, accounts } = installation;
  const { projectId, runId } = run;

  const head = yield* progressHead({
    projectId,
    runId,
  });

  const key = {
    projectId,
    runId,
    executionId: `EXEC-${randomUUID()}`,
  };

  const command = {
    _tag: "StartExecution",
    schemaVersion: 1,
    ...key,
    requestId: `REQUEST-${randomUUID()}`,
    actorId: accounts.operatorId,
    expectedVersion: head?.sequence ?? 0,
    taskId,
  };

  // An execution can start although its answer is lost, so the host must know the key before.
  yield* keepItem(installation, {
    _tag: "Harness",
    key,
  });

  yield* startExecution(command, guided.authorize, evidence);

  return key;
});

/**
 * Repeat a step that could not tell the state of an agent. An agent that ends between two reads of
 * one step has neither an activity nor an outcome there, and the next step finds its end.
 * @param step Step that only observes an agent, because every repetition runs it again.
 * @param isUnknown Recognizes the failure of a step that read no clear state.
 * @returns The result of the first clear step, or the last failure after ten seconds.
 */
export function observeAgain<A, E, R>(
  step: Effect.Effect<A, E, R>,
  isUnknown: (error: E) => boolean,
) {
  return step.pipe(
    Effect.retry({
      while: isUnknown,
      schedule: Schedule.spaced(AGENT_POLL_MS),
      times: MAX_UNKNOWN_STEPS,
    }),
  );
}

/** Require the ticket of a run, whose cursor changes with every saved step. */
type Polled = {
  /** Supply the ticket of the last saved step. */
  readonly ticket: {
    /** Supply the number of this step. */
    readonly cursor: number;
  };
};

/** Supply what differs between the kinds of runs that wait for an agent. */
export type Polling<Run extends Polled, E, R> = {
  /** Take one step and read the run after it. Wrap a step that only observes in `observeAgain`. */
  readonly advance: (run: Run) => Effect.Effect<Run, E, R>;

  /** Recognize a run that has not ended. */
  readonly isOpen: (run: Run) => boolean;

  /** Recognize a run that keeps its cursor because an agent works or stops. */
  readonly awaitsAgent: (run: Run) => boolean;
};

/** Recognize a step that saved nothing new. */
function keptCursor(run: Polled, next: Polled) {
  return next.ticket.cursor === run.ticket.cursor;
}

/** Recognize a run that kept its cursor although no agent explains it, or for too long. */
function isStuck(awaitsAgent: boolean, idleSteps: number) {
  return idleSteps > 0 && (!awaitsAgent || idleSteps >= MAX_IDLE_STEPS);
}

/**
 * Advance a run until it ends or nothing can move it. The program pauses only after a step that
 * kept the cursor.
 * @param first Run as it is stored now.
 * @param polling How this kind of run is advanced and recognized.
 * @returns The run as it was read last. If it is still open, the program only stopped waiting: no
 * agent explains the unchanged cursor, or an agent has worked on one step for ten minutes.
 */
export const pollRun = Effect.fn(function* <Run extends Polled, E, R>(
  first: Run,
  { advance, isOpen, awaitsAgent }: Polling<Run, E, R>,
) {
  let run = first;
  let idleSteps = 0;

  while (isOpen(run)) {
    const next = yield* advance(run);

    idleSteps = keptCursor(run, next) ? idleSteps + 1 : 0;

    if (isStuck(awaitsAgent(next), idleSteps)) {
      return next;
    }

    if (idleSteps > 0) {
      yield* Effect.sleep(AGENT_POLL_MS);
    }

    run = next;
  }

  return run;
});

/** Receive the stored harness with its derived status. */
type HarnessView = Effect.Success<ReturnType<typeof readHarness>>;

/** Recognize a harness that can still move. */
function isOpen({ status }: HarnessView) {
  return status === "active" || status === "waiting" || status === "stopping";
}

/** Name what the next step of a harness does, or nothing if no step is pending. */
type HarnessPhase = NonNullable<HarnessView["pending"]>["_tag"] | undefined;

/**
 * Recognize the phases whose step only observes an agent. Every other step can dispatch or save. The
 * guided run and the harness give these two phases the same names.
 * @param phase Name of the phase, or nothing if no step is pending.
 * @returns Whether the step changes nothing, so that it may be repeated.
 */
export function onlyObserves(phase: string | undefined): boolean {
  return phase === "observe" || phase === "draining";
}

/** Recognize a harness that keeps its cursor because an agent works or stops. */
function awaitsAgent({ pending }: HarnessView) {
  return onlyObserves(pending?._tag);
}

/**
 * Tell whether the program may repeat a failed step of a harness. A step that dispatches is never
 * repeated, because its first call can have taken effect.
 * @param phase Phase in which the step was taken.
 * @param error Failure of the step.
 * @returns Whether the step only observed an agent and could not tell its state.
 */
export function mayRepeatHarness(phase: HarnessPhase, error: unknown): boolean {
  return onlyObserves(phase) && error instanceof HarnessBlocked && error.reason === "Uncertain";
}

/** Take one step, then read the harness, because a step returns only a cursor. */
const advanceHarness = Effect.fn(function* (host: HarnessHost, run: HarnessView) {
  /** Judge the failure by the phase in which this step was taken. */
  function isUnknown(error: unknown) {
    return mayRepeatHarness(run.pending?._tag, error);
  }

  const ticket = yield* observeAgain(stepHarness(host, run.ticket), isUnknown);

  return yield* readHarness(host, ticket);
});

/** Tell how the harness of one leaf stands when the program stops advancing it. */
export type LeafResult =
  /** The leaf passed. */
  | {
      /** Select the success. */
      readonly _tag: "Succeeded";

      /** Supply the checked output. */
      readonly output: Output;
    }
  /** The harness ended in any other way. */
  | {
      /** Select this end. */
      readonly _tag: "Ended";
    }
  /** The harness is still open, and only the operator cancels it. */
  | {
      /** Select the open harness. */
      readonly _tag: "StillActive";
    };

/** Report a leaf that passed. */
function leafSucceeded(output: Output) {
  return {
    _tag: "Succeeded",
    output,
  } as const;
}

/** Report a harness that ended without a checked output. */
function leafEnded() {
  return {
    _tag: "Ended",
  } as const;
}

/** Report a harness that the operator still has to cancel. */
function leafActive() {
  return {
    _tag: "StillActive",
  } as const;
}

/** Describe the last state of a harness. */
function leafResult(run: HarnessView): LeafResult {
  if (isOpen(run)) {
    return leafActive();
  }

  const output = run.status === "succeeded" ? run.output : null;

  return output ? leafSucceeded(output) : leafEnded();
}

/** Advance a started harness until it ends or nothing can move it. */
const finishHarness = Effect.fn(function* (host: HarnessHost, key: unknown) {
  /** Take one step on this host. */
  function advance(run: HarnessView) {
    return advanceHarness(host, run);
  }

  const last = yield* pollRun(yield* readHarness(host, key), {
    advance,
    isOpen,
    awaitsAgent,
  });

  return leafResult(last);
});

/**
 * Start one execution in a run and drive one harness with one leaf to its end. `Installation.keep`
 * receives the key of the harness before the execution starts.
 * @param installation Trusted hosts and accounts.
 * @param start Run, task and evidence of the execution.
 * @param work Objective and leaf of the harness.
 * @returns The checked output, or whether the harness ended without one or is still open.
 */
export const runLeaf = Effect.fn(function* (
  installation: Installation,
  start: ExecutionStart,
  { revision, brief, timeoutMs, leaf }: LeafWork,
) {
  const { harness } = installation;

  const key = yield* startWork(installation, start);

  yield* startHarness(harness, {
    schemaVersion: 1,
    ...key,
    objective: {
      revision,
      brief,
      selected: [],
    },
    bounds: {
      depth: 0,
      children: 0,
      concurrency: 1,
      timeoutMs,
      retries: 0,
    },
    stages: [leaf],
  });

  return yield* finishHarness(harness, key);
});

/**
 * Take the output of a leaf, or stop the step that needs it.
 * @param result Result of `runLeaf`.
 * @param at Step that needs the output.
 * @param ended Reason to report for a harness that ended without an output.
 * @returns The checked output. An open harness stops the step with `StillActive`.
 */
export const requireOutput = Effect.fn(function* (result: LeafResult, at: Step, ended: StopReason) {
  switch (result._tag) {
    case "Succeeded":
      return result.output;
    case "Ended":
      return yield* stoppedAt(at, ended);
    case "StillActive":
      return yield* stoppedAt(at, "StillActive");
  }
});
