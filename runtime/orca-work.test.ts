import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { inspect } from "node:util";
import { Effect, Fiber, Schema as S } from "effect";
import { expect, test, vi } from "vitest";
import { AttemptId, OperationId } from "../core/vocabulary.ts";
import {
  observeWorker,
  orcaCommand,
  OrcaWorker,
  releaseWorker,
  stopWorker,
  workerRecoveryFact,
  workerUnit,
  type OrcaAnswer,
  type OrcaCommand,
  type OrcaInstallation,
} from "./orca-work.ts";
import { sessionRecoveryFact } from "./opencode.ts";
import {
  decideRecovery,
  type RecoveryDecision,
  type RecoveryFact,
  type SavedBinding,
} from "./recovery.ts";
import { RuntimeFailure } from "./runtime.ts";
import {
  decideWork,
  releasesLease,
  type WorkDecision,
  type WorkObservation,
  type WorkUnit,
} from "./work.ts";

/** The dispatch of the one worker of these tests. */
const dispatch = "ctx_f6e07d36ee3c";

/** Name a request of the caller. */
const requestId = "22222222-2222-4222-8222-222222222222";

/** Stand for any text of Orca that must not reach a failure. */
const marker = "SECRET-OF-ORCA";

/** The one worker of these tests. */
const worker: OrcaWorker = {
  runId: "run_3cff49f06981",
  taskId: "task_f67ebe56a83e",
  dispatchId: dispatch,
  workspace: "aefbb420-c958-4c26-807e-ae5bdcc2a632::/repo",
  terminal: "term_3c39a67f-220d-42cd-b4a9-01c11ea39ae3",
};

/** The recorded result of `worker-show` before a report. */
const beforeReport = {
  dispatchId: dispatch,
  taskId: "task_f67ebe56a83e",
  runId: "run_3cff49f06981",
  state: "ready",
  stage: "input_accepted",
  liveness: "unverifiable",
  terminal: "term_3c39a67f-220d-42cd-b4a9-01c11ea39ae3",
  terminalState: "active",
  workspace: "aefbb420-c958-4c26-807e-ae5bdcc2a632::/repo",
  attention: ["unverifiable"],
};

/** Change fields of the recorded result. A field with `undefined` is left out. */
type Changes = Readonly<Record<string, unknown>>;

/** Write an answer with the given exit code and JSON body. */
function answered(exitCode: number, body: unknown): OrcaAnswer {
  return {
    exitCode,
    stdout: JSON.stringify(body),
  };
}

/** Write the answer of `worker-show`, built from the recorded one. */
function shown(changes: Changes = {}): OrcaAnswer {
  return answered(0, {
    ok: true,
    result: {
      ...beforeReport,
      ...changes,
    },
  });
}

/** Turn the worker into one that reported a failure and still runs. */
const settledFailure: Changes = {
  state: "failed",
  stage: "settled",
  terminalState: "reclaimable",
  autoReleaseAt: "2026-12-24T09:30:00.000Z",
  attention: undefined,
};

/** Turn the worker into a released one that reported a success. */
const releasedSuccess: Changes = {
  state: "succeeded",
  stage: "settled",
  liveness: "exited",
  terminalState: "released",
  attention: undefined,
};

/** Turn the worker into a released one that reported a failure. */
const releasedFailure: Changes = {
  state: "failed",
  stage: "settled",
  liveness: "exited",
  terminalState: "released",
  attention: undefined,
};

/** Turn the worker into a stopped one. */
const stoppedWorker: Changes = {
  state: "stopped",
  stage: "process_stopped",
  liveness: "exited",
  terminalState: "released",
  waitingOnHuman: "unknown",
  attention: undefined,
};

/** Say what one scripted call of Orca gives. */
type Step =
  /** Orca answers. */
  | OrcaAnswer
  /** The command gives no answer. */
  | RuntimeFailure;

/** Stand in for Orca. It records every call and dies on a call without a scripted step. */
function controlledOrca(steps: readonly Step[]) {
  const pending = [...steps];

  const calls: (readonly string[])[] = [];

  /** Record one call and give the next step. */
  function command(args: readonly string[]) {
    return Effect.suspend(
      /** Record at the time of the run, not when the effect is built. */
      function answerCall(): Effect.Effect<OrcaAnswer, RuntimeFailure> {
        calls.push([...args]);

        const step = pending.shift();

        if (step === undefined) {
          return Effect.die(new Error(`Unexpected call of Orca: ${args.join(" ")}`));
        }

        return step instanceof RuntimeFailure ? Effect.fail(step) : Effect.succeed(step);
      },
    );
  }

  return {
    command,
    calls,
  };
}

/** Describe a failed call. */
type Refusal = {
  /** The stable reason of the failure. */
  readonly failure: RuntimeFailure["reason"];

  /** Tell whether the failure carries text of Orca. */
  readonly quotesOrca: boolean;
};

/** Write out an expected failure without any text of Orca. */
function refused(failure: RuntimeFailure["reason"] = "UnknownOutcome"): Refusal {
  return {
    failure,
    quotesOrca: false,
  };
}

/** Describe a failure as it is compared. */
function refusalOf(failure: RuntimeFailure): Refusal {
  const whole = inspect(failure, {
    depth: 10,
  });

  return {
    failure: failure.reason,
    quotesOrca: whole.includes(marker),
  };
}

/** Keep an observation as it is. */
function keepObservation(observation: WorkObservation) {
  return observation;
}

/** Keep an answer of a command as it is. */
function keepAnswer(answer: OrcaAnswer) {
  return answer;
}

/** Call one operation of the observer on the given command. */
type Operation = (command: OrcaCommand) => Effect.Effect<WorkObservation, RuntimeFailure>;

/** Observe the worker. */
function observe(command: OrcaCommand) {
  return observeWorker(command, worker);
}

/** Stop the worker. */
function stop(command: OrcaCommand) {
  return stopWorker(command, worker, requestId);
}

/** Release the worker. */
function release(command: OrcaCommand) {
  return releaseWorker(command, worker, requestId);
}

/** Run one operation on a scripted Orca and return its result with all calls. */
async function performed(operation: Operation, ...steps: readonly Step[]) {
  const orca = controlledOrca(steps);

  const observed = await Effect.runPromise(
    Effect.match(operation(orca.command), {
      onFailure: refusalOf,
      onSuccess: keepObservation,
    }),
  );

  return {
    observed,
    calls: orca.calls,
  };
}

/** Observe one scripted answer that has to be usable. */
function observationOf(changes: Changes = {}): Promise<WorkObservation> {
  const orca = controlledOrca([shown(changes)]);

  return Effect.runPromise(observeWorker(orca.command, worker));
}

/** Fail unless the observed value is exactly the written one. */
function expectExactly(observed: unknown, expected: unknown) {
  expect(observed).toStrictEqual(expected);
}

const showCall = [
  "orchestration",
  "worker-show",
  "--dispatch",
  "ctx_f6e07d36ee3c",
  "--environment",
  "local",
  "--json",
];

const stopCall = [
  "orchestration",
  "worker-stop",
  "--dispatch",
  "ctx_f6e07d36ee3c",
  "--retry-request",
  "22222222-2222-4222-8222-222222222222",
  "--environment",
  "local",
  "--json",
];

const releaseCall = [
  "orchestration",
  "worker-release",
  "--dispatch",
  "ctx_f6e07d36ee3c",
  "--retry-request",
  "22222222-2222-4222-8222-222222222222",
  "--environment",
  "local",
  "--json",
];

/** The observation of the recorded answer before a report. */
const pendingHeld: WorkObservation = {
  key: dispatch,
  outcome: "pending",
  process: "unverifiable",
  release: "held",
};

/** The observation of a stopped worker. */
const cancelledReleased: WorkObservation = {
  key: dispatch,
  outcome: "cancelled",
  process: "exited",
  release: "released",
};

test.each<WorkUnit["needs"]>(["outcome", "check"])(
  "describe a dispatch as a worker unit that needs %s",
  /** The saved identities lead back to the same worker. */
  function describeUnit(needs) {
    const unit = workerUnit(worker, needs);

    expectExactly(unit, {
      key: dispatch,
      kind: "worker",
      needs,
      native: {
        runId: "run_3cff49f06981",
        taskId: "task_f67ebe56a83e",
        dispatchId: "ctx_f6e07d36ee3c",
        workspace: "aefbb420-c958-4c26-807e-ae5bdcc2a632::/repo",
        terminal: "term_3c39a67f-220d-42cd-b4a9-01c11ea39ae3",
      },
    });

    expectExactly(S.decodeUnknownSync(OrcaWorker)(unit.native), worker);
  },
);

test(
  "give a second attempt at the same task its own key",
  /** Only the dispatch differs between the attempts. */
  function separateAttempts() {
    const second: OrcaWorker = {
      ...worker,
      dispatchId: "ctx_second",
    };

    expectExactly(
      {
        first: workerUnit(worker, "outcome").key,
        second: workerUnit(second, "outcome").key,
      },
      {
        first: "ctx_f6e07d36ee3c",
        second: "ctx_second",
      },
    );
  },
);

test.each<keyof OrcaWorker>(["runId", "taskId", "dispatchId", "workspace", "terminal"])(
  "refuse a saved worker with a blank %s",
  /** The control is the same saved identity without the blank field. */
  function refuseBlank(field) {
    const { native } = workerUnit(worker, "outcome");

    /** Tell whether a saved identity is accepted. */
    function isWorker(saved: unknown) {
      return S.is(OrcaWorker)(saved);
    }

    expectExactly(
      {
        intact: isWorker(native),
        blank: isWorker({
          ...native,
          [field]: "  ",
        }),
      },
      {
        intact: true,
        blank: false,
      },
    );
  },
);

/** One recorded answer and everything that it says. */
type AnswerRow = {
  /** Name the recorded situation. */
  readonly name: string;

  /** Turn the answer before a report into this one. */
  readonly changes: Changes;

  /** Write the whole observation. */
  readonly expected: WorkObservation;
};

test.each<AnswerRow>([
  {
    name: "before a report",
    changes: {},
    expected: pendingHeld,
  },
  {
    name: "settled as failed with a living process",
    changes: settledFailure,
    expected: {
      key: dispatch,
      outcome: "failed",
      process: "unverifiable",
      release: "held",
    },
  },
  {
    name: "released",
    changes: releasedFailure,
    expected: {
      key: dispatch,
      outcome: "failed",
      process: "exited",
      release: "released",
    },
  },
  {
    name: "stopped",
    changes: stoppedWorker,
    expected: cancelledReleased,
  },
  {
    name: "a released success",
    changes: releasedSuccess,
    expected: {
      key: dispatch,
      outcome: "succeeded",
      process: "exited",
      release: "released",
    },
  },
  {
    name: "a success whose last report names a failed test",
    changes: {
      ...releasedSuccess,
      lastReport: "A test failed.",
    },
    expected: {
      key: dispatch,
      outcome: "succeeded",
      process: "exited",
      release: "released",
    },
  },
])(
  "observe a worker: $name",
  /** One call reads the facts, and no verdict is taken from prose. */
  async function observeRecorded({ changes, expected }) {
    expectExactly(await performed(observe, shown(changes)), {
      observed: expected,
      calls: [showCall],
    });
  },
);

/** One value of a field of Orca and the fact that it gives. */
type FieldRow<Fact> = {
  /** Supply the text of Orca. */
  readonly text: string;

  /** Name the fact that the observation carries. */
  readonly fact: Fact;
};

test.each<FieldRow<WorkObservation["outcome"]>>([
  {
    text: "succeeded",
    fact: "succeeded",
  },
  {
    text: "failed",
    fact: "failed",
  },
  {
    text: "stopped",
    fact: "cancelled",
  },
  {
    text: "abandoned",
    fact: "cancelled",
  },
  {
    text: "starting",
    fact: "pending",
  },
  {
    text: "ready",
    fact: "pending",
  },
  {
    text: "stopping",
    fact: "pending",
  },
  {
    text: "start_unknown",
    fact: "unknown",
  },
  {
    text: "stop_unknown",
    fact: "unknown",
  },
  {
    text: "paused",
    fact: "unknown",
  },
])(
  "read the state $text as the outcome $fact",
  /** All other fields stay as recorded. */
  async function readState({ text, fact }) {
    const changes: Changes = {
      state: text,
    };

    expectExactly(await observationOf(changes), {
      key: dispatch,
      outcome: fact,
      process: "unverifiable",
      release: "held",
    });
  },
);

test.each<FieldRow<WorkObservation["process"]>>([
  {
    text: "live",
    fact: "running",
  },
  {
    text: "exited",
    fact: "exited",
  },
  {
    text: "unverifiable",
    fact: "unverifiable",
  },
  {
    text: "unverifiable (host unreachable)",
    fact: "unverifiable",
  },
  {
    text: "exited (guess)",
    fact: "unverifiable",
  },
  {
    text: "zombie",
    fact: "unverifiable",
  },
])(
  "read the liveness $text as the process $fact",
  /** All other fields stay as recorded. */
  async function readLiveness({ text, fact }) {
    const changes: Changes = {
      liveness: text,
    };

    expectExactly(await observationOf(changes), {
      key: dispatch,
      outcome: "pending",
      process: fact,
      release: "held",
    });
  },
);

test.each(["abandoned", "stop_unknown"])(
  "keep the exit unproven when the state is %s",
  /** A state never proves the end of a process. */
  async function ignoreStateForProcess(state) {
    const changes: Changes = {
      state,
    };

    const observed = await observationOf(changes);

    expectExactly(observed.process, "unverifiable");
  },
);

test.each<FieldRow<NonNullable<WorkObservation["release"]>>>([
  {
    text: "active",
    fact: "held",
  },
  {
    text: "reclaimable",
    fact: "held",
  },
  {
    text: "retained",
    fact: "held",
  },
  {
    text: "release_pending",
    fact: "pending",
  },
  {
    text: "released",
    fact: "released",
  },
  {
    text: "release_unknown",
    fact: "unknown",
  },
  {
    text: "detached",
    fact: "unknown",
  },
])(
  "read the terminal state $text as the release $fact",
  /** All other fields stay as recorded. */
  async function readTerminalState({ text, fact }) {
    const changes: Changes = {
      terminalState: text,
    };

    expectExactly(await observationOf(changes), {
      key: dispatch,
      outcome: "pending",
      process: "unverifiable",
      release: fact,
    });
  },
);

test(
  "leave out the release without a terminal state",
  /** The key is absent, not undefined. */
  async function omitRelease() {
    const changes: Changes = {
      terminalState: undefined,
    };

    expectExactly(await observationOf(changes), {
      key: dispatch,
      outcome: "pending",
      process: "unverifiable",
    });
  },
);

/** One changed identity and what the observer makes of it. */
type IdentityRow = {
  /** Name the change. */
  readonly name: string;

  /** Turn the recorded answer into this one. */
  readonly changes: Changes;

  /** Write the observation or the failure. */
  readonly expected: WorkObservation | Refusal;
};

test.each<IdentityRow>([
  {
    name: "another dispatch",
    changes: {
      dispatchId: "ctx_other",
    },
    expected: refused(),
  },
  {
    name: "another task",
    changes: {
      taskId: "task_other",
    },
    expected: refused(),
  },
  {
    name: "another run",
    changes: {
      runId: "run_other",
    },
    expected: refused(),
  },
  {
    name: "another workspace",
    changes: {
      workspace: "aefbb420-c958-4c26-807e-ae5bdcc2a632::/other",
    },
    expected: refused(),
  },
  {
    name: "another terminal",
    changes: {
      terminal: "term_other",
    },
    expected: refused(),
  },
  {
    name: "no workspace",
    changes: {
      workspace: undefined,
    },
    expected: refused(),
  },
  {
    name: "nothing changed",
    changes: {},
    expected: pendingHeld,
  },
  {
    name: "no terminal",
    changes: {
      terminal: undefined,
    },
    expected: pendingHeld,
  },
])(
  "accept only the enrolled worker: $name",
  /** The control observes the unchanged answer. */
  async function checkIdentity({ changes, expected }) {
    const row = await performed(observe, shown(changes));

    const control = await performed(observe, shown());

    expectExactly(
      {
        row,
        control,
      },
      {
        row: {
          observed: expected,
          calls: [showCall],
        },
        control: {
          observed: pendingHeld,
          calls: [showCall],
        },
      },
    );
  },
);

/** The binding that Tessera saved for the worker before a restart. */
const savedWork: SavedBinding = {
  adapter: "orca",
  operationId: S.decodeUnknownSync(OperationId)("OP-one"),
  session: dispatch,
  checkout: "/repo",
  directory: beforeReport.workspace,
};

/** What Tessera reports from its own records, which no host knows. */
const ownRecord: RecoveryFact = {
  source: "tessera",
  event: "reconnect",
  operationId: savedWork.operationId,
  checkout: savedWork.checkout,
};

/** Native work that ended, so that only the identity decides about the lease. */
const completedWork: WorkDecision = {
  decision: "advance",
  result: "completed",
  check: "none",
};

/** Fields that only Tessera reports. A translator must not copy them from a host. */
const foreignFields = {
  checkout: "/foreign/checkout",
  candidate: "CHECKPOINT-foreign",
  adapter: "foreign-adapter",
};

test(
  "send no stop to another dispatch in a restored pane",
  /** The pane keeps its terminal, so only the dispatch tells that the work is another one. */
  async function refuseRestoredPane() {
    const restored: Changes = {
      dispatchId: "ctx_restored",
    };

    const row = await performed(stop, shown(restored));

    const receipt = answered(0, {
      ok: true,
    });

    const control = await performed(stop, shown(), receipt, shown(stoppedWorker));

    expectExactly(
      {
        row,
        control,
      },
      {
        row: {
          observed: refused(),
          calls: [showCall],
        },
        control: {
          observed: cancelledReleased,
          calls: [showCall, stopCall, showCall],
        },
      },
    );
  },
);

test(
  "refuse the recovery of another dispatch in a restored pane",
  /** The control is the answer about the enrolled dispatch in the same terminal. */
  function refuseRestoredRecovery() {
    const enrolled = {
      ...beforeReport,
      liveness: "exited",
    };

    const restored = {
      ...enrolled,
      dispatchId: "ctx_restored",
    };

    /** Decide from the own record and the translated answer. */
    function recover(answer: typeof enrolled) {
      return decideRecovery(savedWork, [ownRecord, workerRecoveryFact(answer)], completedWork);
    }

    expectExactly(
      {
        row: recover(restored),
        control: recover(enrolled),
      },
      {
        row: {
          attach: "refuse",
          reason: "other-session",
          candidate: "unproven",
          release: false,
        },
        control: {
          attach: "reattach",
          candidate: "unproven",
          release: true,
        },
      },
    );
  },
);

/** One run of an Orca automation, in the words of `automations runs`. */
type AutomationRun = {
  /** Say what became of the run. */
  readonly status:
    /** The precheck failed, so nothing was started. */
    | "skipped_precheck"
    /** The session to reuse was busy. */
    | "skipped_unavailable"
    /** The prompt reached a terminal. */
    | "dispatched"
    /** The run ended, which says nothing about a dispatch. */
    | "completed";

  /** Name what started the run. */
  readonly trigger: "scheduled";

  /** Explain a skipped run. It is null otherwise. */
  readonly error: string | null;

  /** Identify the terminal session, or null if the run got none. */
  readonly terminalSessionId: string | null;

  /** Identify the pane, or null if the run got none. */
  readonly terminalPaneKey: string | null;
};

test.each<AutomationRun>([
  {
    status: "skipped_precheck",
    trigger: "scheduled",
    error: "Precheck exited with code 3.",
    terminalSessionId: null,
    terminalPaneKey: null,
  },
  {
    status: "skipped_unavailable",
    trigger: "scheduled",
    error: "Session busy",
    terminalSessionId: null,
    terminalPaneKey: null,
  },
  {
    status: "dispatched",
    trigger: "scheduled",
    error: null,
    terminalSessionId: "session-of-schedule",
    terminalPaneKey: "pane-of-schedule",
  },
  {
    status: "completed",
    trigger: "scheduled",
    error: null,
    terminalSessionId: "session-of-schedule",
    terminalPaneKey: "pane-of-schedule",
  },
])(
  "take no answer about a dispatch from an automation run that is $status",
  /** A run of a schedule names no dispatch, so even a completed one proves nothing. */
  async function refuseAutomationRun(run) {
    const answer = answered(0, {
      ok: true,
      result: {
        runs: [run],
      },
    });

    const row = await performed(observe, answer);

    const control = await performed(observe, shown());

    expectExactly(
      {
        row,
        control,
      },
      {
        row: {
          observed: refused(),
          calls: [showCall],
        },
        control: {
          observed: pendingHeld,
          calls: [showCall],
        },
      },
    );
  },
);

/** What Orca says about a process and what recovery may take from it. */
type LivenessRow = {
  /** Supply the word of Orca. */
  readonly liveness: string;

  /** Name the change that the fact reports. */
  readonly event: RecoveryFact["event"];
};

test.each<LivenessRow>([
  {
    liveness: "exited",
    event: "reconnect",
  },
  {
    liveness: "live",
    event: "reconnect",
  },
  {
    liveness: "unverifiable",
    event: "exit-uncertain",
  },
])(
  "translate a worker that is $liveness into the fields that Orca gives",
  /** The answer also holds names of fields that only Tessera may report. */
  function translateWorker({ liveness, event }) {
    const answer = {
      ...beforeReport,
      ...foreignFields,
      liveness,
    };

    expectExactly(workerRecoveryFact(answer), {
      source: "orca",
      event,
      session: dispatch,
      directory: beforeReport.workspace,
    });
  },
);

test(
  "leave the directory out of the fact about a worker without a workspace",
  /** The key is absent, not empty. */
  function translateUnplacedWorker() {
    const answer = {
      dispatchId: dispatch,
      taskId: worker.taskId,
      runId: worker.runId,
      state: "ready",
      stage: "input_accepted",
      liveness: "exited",
    };

    expectExactly(workerRecoveryFact(answer), {
      source: "orca",
      event: "reconnect",
      session: dispatch,
    });
  },
);

/** One place of the work, as both hosts report it, and the decision that follows. */
type SharedRow = {
  /** Name the change. */
  readonly name: string;

  /** Supply the session that both hosts name. */
  readonly session: string;

  /** Supply the directory that both hosts name. */
  readonly directory: string;

  /** Write the decision for either host. */
  readonly expected: RecoveryDecision;
};

test.each<SharedRow>([
  {
    name: "the saved work",
    session: dispatch,
    directory: savedWork.directory,
    expected: {
      attach: "reattach",
      candidate: "unproven",
      release: true,
    },
  },
  {
    name: "another session",
    session: "ctx_other",
    directory: savedWork.directory,
    expected: {
      attach: "refuse",
      reason: "other-session",
      candidate: "unproven",
      release: false,
    },
  },
  {
    name: "a moved session",
    session: dispatch,
    directory: "/elsewhere",
    expected: {
      attach: "refuse",
      reason: "moved",
      candidate: "unproven",
      release: false,
    },
  },
])(
  "decide alike from equal facts of OpenCode and Orca: $name",
  /** Neither host names the operation here, so the own record supplies it to both. */
  function decideAlike({ session, directory, expected }) {
    const orca = workerRecoveryFact({
      ...beforeReport,
      liveness: "exited",
      dispatchId: session,
      workspace: directory,
    });

    const openCode = sessionRecoveryFact({
      id: session,
      location: {
        directory,
      },
    });

    /** Decide from the own record and one fact of a host. */
    function recover(fact: RecoveryFact) {
      return decideRecovery(savedWork, [ownRecord, fact], completedWork);
    }

    expectExactly(
      {
        orca: recover(orca),
        openCode: recover(openCode),
      },
      {
        orca: expected,
        openCode: expected,
      },
    );
  },
);

/** One command without a usable answer. */
type UnusableRow = {
  /** Name the defect. */
  readonly name: string;

  /** Supply what the command gives. */
  readonly step: Step;

  /** Name the reason of the failure. */
  readonly reason: RuntimeFailure["reason"];
};

test.each<UnusableRow>([
  {
    name: "exit code 1 with a valid body",
    step: {
      ...shown({
        note: marker,
      }),
      exitCode: 1,
    },
    reason: "UnknownOutcome",
  },
  {
    name: "ok is false",
    step: answered(0, {
      ok: false,
      error: {
        message: marker,
      },
      result: beforeReport,
    }),
    reason: "UnknownOutcome",
  },
  {
    name: "empty output",
    step: {
      exitCode: 0,
      stdout: "",
    },
    reason: "UnknownOutcome",
  },
  {
    name: "text that is no JSON",
    step: {
      exitCode: 0,
      stdout: `${marker}: no such worker`,
    },
    reason: "UnknownOutcome",
  },
  {
    name: "a missing state",
    step: shown({
      state: undefined,
      note: marker,
    }),
    reason: "UnknownOutcome",
  },
  {
    name: "a missing liveness",
    step: shown({
      liveness: undefined,
      note: marker,
    }),
    reason: "UnknownOutcome",
  },
  {
    name: "a failing command",
    step: new RuntimeFailure({
      reason: "Unavailable",
    }),
    reason: "Unavailable",
  },
])(
  "fail without the text of Orca on $name",
  /** The control observes the unchanged answer. */
  async function refuseUnusable({ step, reason }) {
    const row = await performed(observe, step);

    const control = await performed(observe, shown());

    expectExactly(
      {
        row,
        control,
      },
      {
        row: {
          observed: refused(reason),
          calls: [showCall],
        },
        control: {
          observed: pendingHeld,
          calls: [showCall],
        },
      },
    );
  },
);

const stopReceipt = answered(0, {
  ok: true,
  result: {
    dispatchId: dispatch,
    state: "stopped",
    alreadySettled: false,
    processAction: "closed_agent_terminal",
    close: {
      handle: "term_3c39a67f-220d-42cd-b4a9-01c11ea39ae3",
      tabId: "14a8d287-ac6d-4692-b2fc-c23ab635429f",
      ptyKilled: true,
    },
    mutation: {
      requestId,
      replayed: false,
    },
  },
});

const unconfirmedStop = answered(1, {
  ok: false,
  result: {
    dispatchId: dispatch,
    state: "stop_unknown",
    processAction: "closed_agent_terminal",
    lastError: "Stop is unconfirmed.",
  },
});

/** One receipt of a request and the answer that follows it. */
type ReceiptRow = {
  /** Name the case. */
  readonly name: string;

  /** Supply the receipt of the request. */
  readonly receipt: OrcaAnswer;

  /** Turn the recorded answer into the one after the request. */
  readonly after: Changes;

  /** Write the second observation. */
  readonly expected: WorkObservation;
};

test.each<ReceiptRow>([
  {
    name: "a receipt of a stop",
    receipt: stopReceipt,
    after: stoppedWorker,
    expected: cancelledReleased,
  },
  {
    name: "an unconfirmed stop that stays unconfirmed",
    receipt: unconfirmedStop,
    after: {
      state: "stop_unknown",
    },
    expected: {
      key: dispatch,
      outcome: "unknown",
      process: "unverifiable",
      release: "held",
    },
  },
  {
    name: "an unconfirmed stop of a worker that did exit",
    receipt: unconfirmedStop,
    after: stoppedWorker,
    expected: cancelledReleased,
  },
  {
    name: "a receipt that is no JSON",
    receipt: {
      exitCode: 0,
      stdout: "Stopping the worker",
    },
    after: stoppedWorker,
    expected: cancelledReleased,
  },
])(
  "report the second observation after $name",
  /** The receipt never decides on the result. */
  async function stopWorking({ receipt, after, expected }) {
    expectExactly(await performed(stop, shown(), receipt, shown(after)), {
      observed: expected,
      calls: [showCall, stopCall, showCall],
    });
  },
);

test.each<AnswerRow>([
  {
    name: "succeeded",
    changes: {
      state: "succeeded",
    },
    expected: {
      key: dispatch,
      outcome: "succeeded",
      process: "unverifiable",
      release: "held",
    },
  },
  {
    name: "failed",
    changes: {
      state: "failed",
    },
    expected: {
      key: dispatch,
      outcome: "failed",
      process: "unverifiable",
      release: "held",
    },
  },
  {
    name: "stopped",
    changes: {
      state: "stopped",
    },
    expected: {
      key: dispatch,
      outcome: "cancelled",
      process: "unverifiable",
      release: "held",
    },
  },
  {
    name: "abandoned",
    changes: {
      state: "abandoned",
    },
    expected: {
      key: dispatch,
      outcome: "cancelled",
      process: "unverifiable",
      release: "held",
    },
  },
  {
    name: "exited while ready",
    changes: {
      liveness: "exited",
    },
    expected: {
      key: dispatch,
      outcome: "pending",
      process: "exited",
      release: "held",
    },
  },
])(
  "send no stop to a worker that is $name",
  /** The first observation is the result. */
  async function keepSettled({ changes, expected }) {
    expectExactly(await performed(stop, shown(changes)), {
      observed: expected,
      calls: [showCall],
    });
  },
);

test(
  "send no stop to the worker of somebody else",
  /** The observation fails before any command with an effect. */
  async function refuseForeignStop() {
    const foreign = shown({
      taskId: "task_other",
    });

    expectExactly(await performed(stop, foreign), {
      observed: refused(),
      calls: [showCall],
    });
  },
);

/** One answer after a release and the facts that it gives. */
type ReleaseRow = {
  /** Name the case. */
  readonly name: string;

  /** Supply the receipt of the request. */
  readonly receipt: OrcaAnswer;

  /** Supply the terminal state after the request. */
  readonly terminalState: string;

  /** Supply the liveness after the request. */
  readonly liveness: string;

  /** Name the process of the second observation. */
  readonly process: WorkObservation["process"];

  /** Name the release of the second observation. */
  readonly release: NonNullable<WorkObservation["release"]>;
};

const releaseReceipt = answered(0, {
  ok: true,
  result: {
    dispatchId: dispatch,
    state: "released",
    processAction: "closed_agent_terminal",
  },
});

const unconfirmedRelease = answered(1, {
  ok: false,
  result: {
    dispatchId: dispatch,
    state: "release_unknown",
    lastError: "Release is unconfirmed.",
  },
});

/** Release a reclaimable worker with the given outcome and follow one row. */
function releasedFrom(state: string, row: ReleaseRow) {
  const before: Changes = {
    ...settledFailure,
    state,
  };

  const after: Changes = {
    ...before,
    terminalState: row.terminalState,
    liveness: row.liveness,
  };

  return performed(release, shown(before), row.receipt, shown(after));
}

test.each<ReleaseRow>([
  {
    name: "released",
    receipt: releaseReceipt,
    terminalState: "released",
    liveness: "exited",
    process: "exited",
    release: "released",
  },
  {
    name: "pending",
    receipt: releaseReceipt,
    terminalState: "release_pending",
    liveness: "unverifiable",
    process: "unverifiable",
    release: "pending",
  },
  {
    name: "unconfirmed",
    receipt: unconfirmedRelease,
    terminalState: "release_unknown",
    liveness: "unverifiable",
    process: "unverifiable",
    release: "unknown",
  },
])(
  "release a reclaimable worker and report it as $name",
  /** A success and a failure are released in the same way. */
  async function releaseSettled(row) {
    const calls = [showCall, releaseCall, showCall];

    expectExactly(
      {
        succeeded: await releasedFrom("succeeded", row),
        failed: await releasedFrom("failed", row),
      },
      {
        succeeded: {
          observed: {
            key: dispatch,
            outcome: "succeeded",
            process: row.process,
            release: row.release,
          },
          calls,
        },
        failed: {
          observed: {
            key: dispatch,
            outcome: "failed",
            process: row.process,
            release: row.release,
          },
          calls,
        },
      },
    );
  },
);

test.each<AnswerRow>([
  {
    name: "active",
    changes: {
      terminalState: "active",
    },
    expected: {
      key: dispatch,
      outcome: "failed",
      process: "unverifiable",
      release: "held",
    },
  },
  {
    name: "retained",
    changes: {
      terminalState: "retained",
    },
    expected: {
      key: dispatch,
      outcome: "failed",
      process: "unverifiable",
      release: "held",
    },
  },
  {
    name: "release_pending",
    changes: {
      terminalState: "release_pending",
    },
    expected: {
      key: dispatch,
      outcome: "failed",
      process: "unverifiable",
      release: "pending",
    },
  },
  {
    name: "release_unknown",
    changes: {
      terminalState: "release_unknown",
    },
    expected: {
      key: dispatch,
      outcome: "failed",
      process: "unverifiable",
      release: "unknown",
    },
  },
  {
    name: "released",
    changes: {
      terminalState: "released",
    },
    expected: {
      key: dispatch,
      outcome: "failed",
      process: "unverifiable",
      release: "released",
    },
  },
  {
    name: "absent",
    changes: {
      terminalState: undefined,
    },
    expected: {
      key: dispatch,
      outcome: "failed",
      process: "unverifiable",
    },
  },
])(
  "send no release when the terminal state is $name",
  /** The first observation is the result. */
  async function keepTerminal({ changes, expected }) {
    const answer = shown({
      ...settledFailure,
      ...changes,
    });

    expectExactly(await performed(release, answer), {
      observed: expected,
      calls: [showCall],
    });
  },
);

/** A release which Orca confirms, followed by an exited process. */
const confirmedRelease: ReleaseRow = {
  name: "released",
  receipt: releaseReceipt,
  terminalState: "released",
  liveness: "exited",
  process: "exited",
  release: "released",
};

test.each<FieldRow<WorkObservation["outcome"]>>([
  {
    text: "succeeded",
    fact: "succeeded",
  },
  {
    text: "failed",
    fact: "failed",
  },
  {
    text: "stopped",
    fact: "cancelled",
  },
  {
    text: "abandoned",
    fact: "cancelled",
  },
])(
  "release a reclaimable worker whose state is $text",
  /** Each final state allows the release. */
  async function releaseFinalState({ text, fact }) {
    expectExactly(await releasedFrom(text, confirmedRelease), {
      observed: {
        key: dispatch,
        outcome: fact,
        process: "exited",
        release: "released",
      },
      calls: [showCall, releaseCall, showCall],
    });
  },
);

test.each<FieldRow<WorkObservation["process"]>>([
  {
    text: "live",
    fact: "running",
  },
  {
    text: "unverifiable",
    fact: "unverifiable",
  },
  {
    text: "exited",
    fact: "exited",
  },
  {
    text: "unverifiable (host unreachable)",
    fact: "unverifiable",
  },
  {
    text: "live (details)",
    fact: "unverifiable",
  },
])(
  "release a settled worker whose liveness is $text",
  /** Each documented word allows the release, also with details. */
  async function releaseKnownLiveness({ text, fact }) {
    const before: Changes = {
      ...settledFailure,
      liveness: text,
    };

    const after: Changes = {
      ...before,
      terminalState: "released",
    };

    expectExactly(await performed(release, shown(before), releaseReceipt, shown(after)), {
      observed: {
        key: dispatch,
        outcome: "failed",
        process: fact,
        release: "released",
      },
      calls: [showCall, releaseCall, showCall],
    });
  },
);

test.each<FieldRow<WorkObservation["outcome"]>>([
  {
    text: "starting",
    fact: "pending",
  },
  {
    text: "ready",
    fact: "pending",
  },
  {
    text: "stopping",
    fact: "pending",
  },
  {
    text: "start_unknown",
    fact: "unknown",
  },
  {
    text: "stop_unknown",
    fact: "unknown",
  },
  {
    text: "paused",
    fact: "unknown",
  },
])(
  "send no release for a reclaimable terminal while the state is $text",
  /** Only a final state allows the release. */
  async function keepUnsettled({ text, fact }) {
    const answer = shown({
      ...settledFailure,
      state: text,
    });

    expectExactly(await performed(release, answer), {
      observed: {
        key: dispatch,
        outcome: fact,
        process: "unverifiable",
        release: "held",
      },
      calls: [showCall],
    });
  },
);

test.each(["lost", "lost (host unreachable)", "zombie", "lively", "exited-maybe"])(
  "send no release for a settled worker whose liveness is %s",
  /** An undocumented word says nothing that would allow the release. */
  async function keepUnknownLiveness(liveness) {
    const answer = shown({
      ...settledFailure,
      liveness,
    });

    expectExactly(await performed(release, answer), {
      observed: {
        key: dispatch,
        outcome: "failed",
        process: "unverifiable",
        release: "held",
      },
      calls: [showCall],
    });
  },
);

test(
  "send no release for the worker of somebody else",
  /** The observation fails before any command with an effect. */
  async function refuseForeignRelease() {
    const foreign = shown({
      ...settledFailure,
      runId: "run_other",
    });

    expectExactly(await performed(release, foreign), {
      observed: refused(),
      calls: [showCall],
    });
  },
);

const lost = new RuntimeFailure({
  reason: "Unavailable",
});

/** One command that fails during a request. */
type LostRow = {
  /** Name the failing command. */
  readonly name: string;

  /** Call the operation. */
  readonly operation: Operation;

  /** Script all steps, ending with the failure. */
  readonly steps: readonly Step[];

  /** Write all calls, ending with the failing one. */
  readonly calls: readonly (readonly string[])[];
};

test.each<LostRow>([
  {
    name: "the stop",
    operation: stop,
    steps: [shown(), lost],
    calls: [showCall, stopCall],
  },
  {
    name: "the release",
    operation: release,
    steps: [shown(settledFailure), lost],
    calls: [showCall, releaseCall],
  },
  {
    name: "the observation after a stop",
    operation: stop,
    steps: [shown(), stopReceipt, lost],
    calls: [showCall, stopCall, showCall],
  },
  {
    name: "the observation after a release",
    operation: release,
    steps: [shown(settledFailure), releaseReceipt, lost],
    calls: [showCall, releaseCall, showCall],
  },
])(
  "pass on the failure of $name",
  /** No further call follows the failure. */
  async function passFailure({ operation, steps, calls }) {
    expectExactly(await performed(operation, ...steps), {
      observed: refused("Unavailable"),
      calls,
    });
  },
);

/** Enroll the worker as the one unit of an attempt. */
function enrolledUnit(): WorkUnit {
  const { key, kind, needs } = workerUnit(worker, "outcome");

  return {
    operationId: S.decodeUnknownSync(OperationId)("OP-1"),
    attemptId: S.decodeUnknownSync(AttemptId)("ATTEMPT-1"),
    key,
    kind,
    needs,
  };
}

/** Decide about the worker from the given observations of an attempt that nobody cancelled. */
function decisionAbout(observations: readonly WorkObservation[]) {
  return decideWork({
    units: [enrolledUnit()],
    observations,
    cancelled: false,
  });
}

const exitUnproven: WorkDecision = {
  decision: "block",
  key: dispatch,
  reason: "exit-unproven",
  next: "confirm-exit",
};

const completed: WorkDecision = {
  decision: "advance",
  result: "completed",
  check: "none",
};

/** One answer of Orca and the decision that follows from it. */
type DecisionRow = {
  /** Name the situation. */
  readonly name: string;

  /** Turn the recorded answer into this one. */
  readonly changes: Changes;

  /** Write the whole decision. */
  readonly decision: WorkDecision;

  /** Tell whether the checkout may be given to other work. */
  readonly releases: boolean;
};

test.each<DecisionRow>([
  {
    name: "a failed worker with an unproven exit",
    changes: settledFailure,
    decision: exitUnproven,
    releases: false,
  },
  {
    name: "a failed worker that still runs",
    changes: {
      ...settledFailure,
      liveness: "live",
    },
    decision: {
      decision: "wait",
      keys: [dispatch],
    },
    releases: false,
  },
  {
    name: "an unconfirmed stop",
    changes: {
      state: "stop_unknown",
    },
    decision: exitUnproven,
    releases: false,
  },
  {
    name: "an exited worker with an unconfirmed release",
    changes: {
      ...releasedFailure,
      terminalState: "release_unknown",
    },
    decision: {
      decision: "block",
      key: dispatch,
      reason: "release-unknown",
      next: "confirm-release",
    },
    releases: false,
  },
  {
    name: "a released success",
    changes: releasedSuccess,
    decision: completed,
    releases: true,
  },
  {
    name: "a released failure",
    changes: releasedFailure,
    decision: {
      decision: "advance",
      result: "failed",
      check: "none",
    },
    releases: true,
  },
])(
  "decide about $name",
  /** The observation comes from the observer, as it does for a real worker. */
  async function decideObserved({ changes, decision, releases }) {
    const observed = decisionAbout([await observationOf(changes)]);

    expectExactly(
      {
        decision: observed,
        releases: releasesLease(observed),
      },
      {
        decision,
        releases,
      },
    );
  },
);

test(
  "keep the decision on late and repeated observations",
  /** An older answer never undoes a proven end. */
  async function replayObservations() {
    const before = await observationOf();

    const after = await observationOf(releasedSuccess);

    expectExactly(
      {
        late: decisionAbout([after, before]),
        repeatedEnd: decisionAbout([after, after]),
        repeatedOpen: decisionAbout([before, before]),
      },
      {
        late: completed,
        repeatedEnd: completed,
        repeatedOpen: exitUnproven,
      },
    );
  },
);

/** Run a test in a fresh directory and remove it afterwards. */
async function withDirectory(use: (directory: string) => Promise<void>) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "tessera-orca-"));

  try {
    await use(directory);
  } finally {
    rmSync(directory, {
      recursive: true,
      force: true,
    });
  }
}

/** Write an executable shell script and return its path. */
function scriptIn(directory: string, name: string, body: string) {
  const file = join(directory, name);

  writeFileSync(file, `#!/bin/sh\n${body}\n`, {
    mode: 0o755,
  });

  return file;
}

/** Describe an installation around one binary. */
function installationOf(binary: string): OrcaInstallation {
  return {
    binary,
    home: "/orca/home",
    path: "/usr/bin:/bin",
    userData: "/orca/data",
  };
}

/** Run one command of a binary and return its answer or its failure. */
function commandAnswer(binary: string, args: readonly string[] = []) {
  return Effect.runPromise(
    Effect.match(orcaCommand(installationOf(binary))(args), {
      onFailure: refusalOf,
      onSuccess: keepAnswer,
    }),
  );
}

test(
  "give the binary each argument as it is",
  /** No shell reads the arguments on the way. */
  async function passArguments() {
    await withDirectory(
      /** The script prints one argument per line. */
      async function printArguments(directory) {
        const binary = scriptIn(
          directory,
          "orca",
          `for argument in "$@"; do printf '%s\\n' "$argument"; done`,
        );

        const args = ["one", "with a space", "$HOME", 'a"quote', "semi;colon"];

        expectExactly(await commandAnswer(binary, args), {
          exitCode: 0,
          stdout: 'one\nwith a space\n$HOME\na"quote\nsemi;colon\n',
        });
      },
    );
  },
);

/** The names that the shell adds on its own. */
const shellNames = new Set(["PWD", "SHLVL", "_"]);

/** Split one line of `env` into its name and its value. */
function variableOf(line: string): [string, string] {
  const end = line.indexOf("=");

  return [line.slice(0, end), line.slice(end + 1)];
}

/** Tell whether a variable is set by the caller and not by the shell. */
function isGiven([name]: [string, string]) {
  return !shellNames.has(name);
}

/** Read the environment from the output of `env`, without the names of the shell. */
function environmentIn(stdout: string) {
  return Object.fromEntries(stdout.trimEnd().split("\n").map(variableOf).filter(isGiven));
}

test(
  "give the binary only the environment of the installation",
  /** Neither a credential nor a terminal handle of the caller passes. */
  async function restrictEnvironment() {
    vi.stubEnv("TESSERA_TOKEN", "token-of-tessera");

    vi.stubEnv("ORCA_TERMINAL_HANDLE", "term_of_the_caller");

    try {
      await withDirectory(
        /** The script prints its environment. */
        async function printEnvironment(directory) {
          const binary = scriptIn(directory, "orca", "/usr/bin/env");

          const answer = await commandAnswer(binary);

          expectExactly("stdout" in answer ? environmentIn(answer.stdout) : answer, {
            HOME: "/orca/home",
            PATH: "/usr/bin:/bin",
            ORCA_USER_DATA_PATH: "/orca/data",
          });
        },
      );
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

test(
  "return an exit code other than 0 as an answer",
  /** The standard error output is not part of the answer. */
  async function keepExitCode() {
    await withDirectory(
      /** The script writes to both outputs and fails. */
      async function failWithOutput(directory) {
        const binary = scriptIn(directory, "orca", "echo receipt\necho warning >&2\nexit 1");

        expectExactly(await commandAnswer(binary), {
          exitCode: 1,
          stdout: "receipt\n",
        });
      },
    );
  },
);

/** Replace the output of an answer by its size, so that a large one stays readable. */
function sized(answer: OrcaAnswer | Refusal) {
  if ("stdout" in answer) {
    return {
      exitCode: answer.exitCode,
      size: answer.stdout.length,
    };
  }

  return answer;
}

test(
  "fail with an unknown outcome without a whole answer",
  /** The control answers with exactly 1 MiB, which is still accepted. */
  async function refusePartialAnswers() {
    await withDirectory(
      /** Each script ends in its own way. */
      async function runBrokenBinaries(directory) {
        const full = scriptIn(directory, "full", "/usr/bin/head -c 1048576 /dev/zero");

        const excessive = scriptIn(directory, "excessive", "/usr/bin/head -c 1048577 /dev/zero");

        const killed = scriptIn(directory, "killed", "echo partial\nkill -9 $$");

        expectExactly(
          {
            full: sized(await commandAnswer(full)),
            excessive: sized(await commandAnswer(excessive)),
            killed: await commandAnswer(killed),
            absent: await commandAnswer(join(directory, "absent")),
          },
          {
            full: {
              exitCode: 0,
              size: 1048576,
            },
            excessive: refused(),
            killed: refused(),
            absent: refused(),
          },
        );
      },
    );
  },
);

/** Look until the wanted text appears, and fail after a bound with the last one seen. */
async function seenEventually(look: () => string, isWanted: (seen: string) => boolean) {
  let seen = look();

  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (isWanted(seen)) {
      return seen;
    }

    await setTimeout(20);

    seen = look();
  }

  throw new Error(`Still seeing: ${seen}`);
}

/** Read the written process ID, or say that there is none. */
function pidIn(file: string) {
  return existsSync(file) ? readFileSync(file, "utf8").trim() : "no PID file";
}

/** Tell whether a text is a process ID. */
function isPid(text: string) {
  return /^\d+$/u.test(text);
}

/** Tell whether a process still exists. */
function stateOf(pid: number) {
  try {
    process.kill(pid, 0);

    return "alive";
  } catch {
    return "gone";
  }
}

/** Tell whether a process has ended. */
function isGone(state: string) {
  return state === "gone";
}

/** Start a command, interrupt it once it runs, and return what became of its process. */
function interruptRunning(command: OrcaCommand, pidFile: string) {
  return Effect.gen(
    /** The command stays in a child fiber until the interruption. */
    function* interruptOnceStarted() {
      const fiber = yield* Effect.forkChild(command([]));

      /** Wait for the script to write its process ID. */
      function started() {
        /** Read the file again. */
        function look() {
          return pidIn(pidFile);
        }

        return seenEventually(look, isPid);
      }

      const pid = Number(yield* Effect.promise(started));

      yield* Fiber.interrupt(fiber);

      /** Wait for the process to end. */
      function ended() {
        /** Ask for the process again. */
        function look() {
          return stateOf(pid);
        }

        return seenEventually(look, isGone);
      }

      return yield* Effect.promise(ended);
    },
  );
}

/** End a process that a failed test left behind. */
function killLeftover(pidFile: string) {
  const text = pidIn(pidFile);

  if (!isPid(text)) {
    return;
  }

  const pid = Number(text);

  if (stateOf(pid) === "alive") {
    process.kill(pid, "SIGKILL");
  }
}

// The limit of 20 seconds is not tested, because it would need that long in real time.
test(
  "end the process when the command is interrupted",
  /** The script replaces itself by a long sleep with the same process ID. */
  async function interruptCommand() {
    await withDirectory(
      /** The ID is moved into place, so that the test never reads half of it. */
      async function interruptSleeper(directory) {
        const pidFile = join(directory, "pid");

        const binary = scriptIn(
          directory,
          "orca",
          `echo $$ > '${pidFile}.new'\n/bin/mv '${pidFile}.new' '${pidFile}'\nexec /bin/sleep 60`,
        );

        const installation = installationOf(binary);

        try {
          const ended = interruptRunning(orcaCommand(installation), pidFile);

          expectExactly(await Effect.runPromise(ended), "gone");
        } finally {
          killLeftover(pidFile);
        }
      },
    );
  },
  15_000,
);
