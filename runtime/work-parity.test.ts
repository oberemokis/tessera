import { Effect, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import { migrate } from "../state/migrations.ts";
import { type DatabaseFixture, postgresSuite } from "../state/postgres-fixture.ts";
import { startExecution } from "../state/postgres.ts";
import { allowTestStart } from "../state/start-fixture.ts";
import { type CommandReport, workReports, type WorkSnapshot, workUnits } from "./opencode-work.ts";
import { migrateOperations } from "./operations.ts";
import { observeWorker, type OrcaCommand, type OrcaWorker, workerUnit } from "./orca-work.ts";
import { type ObservationResult, Target } from "./runtime.ts";
import type { StartedWork, WorkHistory, WorkResult } from "./work-history.ts";
import { type NewWork, type SavedWork, type WorkStore, workStore } from "./work-store.ts";
import {
  type BlockReason,
  decideWork,
  type NextAction,
  releasesLease,
  stageObservation,
  type WorkDecision,
  type WorkRecord,
  type WorkUnit,
} from "./work.ts";

const target = S.decodeUnknownSync(Target)({
  projectId: "PROJECT-a",
  runId: "RUN-one",
  executionId: "EXEC-one",
  stageId: "STAGE-build",
  attemptId: "ATTEMPT-a",
  operationId: "OP-one",
  workspace: "left",
  snapshot: "tree",
});

const start = startExecution(
  {
    projectId: target.projectId,
    actorId: "ACTOR-owner",
    runId: target.runId,
    executionId: target.executionId,
    taskId: "TASK-a",
    requestId: "REQUEST-one",
    expectedVersion: 0,
    schemaVersion: 1,
    _tag: "StartExecution",
  },

  allowTestStart,
);

/** The reference that both hosts use for the completion of their stage. */
const reference = "completion-1";

/** The one Orca worker of these tests. */
const worker: OrcaWorker = {
  runId: "run_3cff49f06981",
  taskId: "task_f67ebe56a83e",
  dispatchId: "ctx_f6e07d36ee3c",
  workspace: "aefbb420-c958-4c26-807e-ae5bdcc2a632::/repo",
  terminal: "term_3c39a67f-220d-42cd-b4a9-01c11ea39ae3",
};

/** A further worker, which asks for a place after the first one. */
const secondWorker: OrcaWorker = {
  ...worker,
  taskId: "task_second",
  dispatchId: "ctx_second",
  terminal: "term_second",
};

/** The recorded result of `worker-show` before a report. */
const recordedAnswer = {
  dispatchId: "ctx_f6e07d36ee3c",
  taskId: "task_f67ebe56a83e",
  runId: "run_3cff49f06981",
  state: "ready",
  stage: "input_accepted",
  liveness: "unverifiable",
  terminal: "term_3c39a67f-220d-42cd-b4a9-01c11ea39ae3",
  terminalState: "active",
  workspace: "aefbb420-c958-4c26-807e-ae5bdcc2a632::/repo",
};

/** Change fields of the recorded result of `worker-show`. */
type Changes = Readonly<Record<string, unknown>>;

const runningAnswer: Changes = {
  liveness: "live",
};

const succeededLiveAnswer: Changes = {
  state: "succeeded",
  stage: "settled",
  liveness: "live",
  terminalState: "reclaimable",
};

const failedLiveAnswer: Changes = {
  state: "failed",
  stage: "settled",
  liveness: "live",
  terminalState: "reclaimable",
};

const succeededAnswer: Changes = {
  state: "succeeded",
  stage: "settled",
  liveness: "exited",
  terminalState: "released",
};

const failedAnswer: Changes = {
  state: "failed",
  stage: "settled",
  liveness: "exited",
  terminalState: "released",
};

const stoppedAnswer: Changes = {
  state: "stopped",
  stage: "process_stopped",
  liveness: "exited",
  terminalState: "released",
};

const unconfirmedStopAnswer: Changes = {
  state: "stop_unknown",
  liveness: "unverifiable",
};

const childStart: StartedWork = {
  key: "msg_2/call_1",
  kind: "child",
  native: "ses_a",
};

const commandStart: StartedWork = {
  key: "msg_2/call_2",
  kind: "command",
  native: "sh_a",
};

const cancelledResult: WorkResult = {
  kind: "command",
  native: "sh_a",
  state: "cancelled",
};

/** Describe the history of a session with one round and no background work. */
function turnHistory(outcome: WorkHistory["rounds"][number]["outcome"]): WorkHistory {
  return {
    ids: ["msg_1"],
    rounds: [
      {
        prompt: "msg_1",
        outcome,
      },
    ],
    rests: outcome === "pending" ? 0 : 1,
    started: [],
    results: [],
  };
}

/** Describe the history of a succeeded turn that started one piece of background work. */
function startingHistory(work: StartedWork, results: readonly WorkResult[] = []): WorkHistory {
  return {
    ...turnHistory("succeeded"),
    started: [work],
    results,
  };
}

/** Describe an inactive parent session, changed only where stated. */
function snapshot(history: WorkHistory, differences: Partial<WorkSnapshot> = {}): WorkSnapshot {
  return {
    session: "ses_parent",
    histories: new Map([["ses_parent", history]]),
    commands: new Map<string, CommandReport>(),
    jobs: [],
    below: new Map<string, string>(),
    active: new Set<string>(),
    ended: new Set<string>(),
    strays: new Map(),
    latestStrays: new Map(),
    ...differences,
  };
}

/** Describe a parent session that can still write. */
function activeSnapshot(history: WorkHistory) {
  return snapshot(history, {
    active: new Set(["ses_parent"]),
  });
}

/** Describe a parent whose command got the given answer of the service. */
function commandSnapshot(answer: CommandReport, results: readonly WorkResult[] = []) {
  return snapshot(startingHistory(commandStart, results), {
    commands: new Map([["sh_a", answer]]),
  });
}

const succeededSnapshot = snapshot(turnHistory("succeeded"));

const forgottenSnapshot = commandSnapshot({
  status: "missing",
});

/** A decision without the names that the host gave to its work. */
type KeylessDecision =
  /** An advance names no work. */
  | Extract<
      WorkDecision,
      {
        /** Select the decision that ends an attempt. */
        readonly decision: "advance";
      }
    >
  /** A wait without the keys of the unfinished units. */
  | {
      /** The attempt cannot end yet. */
      readonly decision: "wait";
    }
  /** A block without the key of its cause. */
  | {
      /** The state of the work is uncertain. */
      readonly decision: "block";

      /** The cause. */
      readonly reason: BlockReason;

      /** The next safe step. */
      readonly next: NextAction;
    };

/** What a stage does with one decision. */
type Outcome = {
  /** The decision without native keys. */
  readonly decision: KeylessDecision;

  /** The state of the stage. */
  readonly stage: ObservationResult;

  /** Tell whether the lease of the checkout ends. */
  readonly released: boolean;
};

const waiting: Outcome = {
  decision: {
    decision: "wait",
  },
  stage: {
    state: "running",
  },
  released: false,
};

const completed: Outcome = {
  decision: {
    decision: "advance",
    result: "completed",
    check: "none",
  },
  stage: {
    state: "completed",
    reference: "completion-1",
  },
  released: true,
};

const failed: Outcome = {
  decision: {
    decision: "advance",
    result: "failed",
    check: "none",
  },
  stage: {
    state: "failed",
  },
  released: true,
};

const cancelled: Outcome = {
  decision: {
    decision: "advance",
    result: "cancelled",
    check: "none",
  },
  stage: {
    state: "cancelled",
  },
  released: true,
};

const unproven: Outcome = {
  decision: {
    decision: "block",
    reason: "exit-unproven",
    next: "confirm-exit",
  },
  stage: {
    state: "unknown",
  },
  released: false,
};

/** Equivalent observations of both hosts and what has to follow from each of them. */
type ParityRow = {
  /** Name the state of the work. */
  readonly work: string;

  /** The reads of OpenCode in their order. */
  readonly snapshots: readonly WorkSnapshot[];

  /** The answers of Orca in their order. */
  readonly answers: readonly Changes[];

  /** What the stage does, for each host alike. */
  readonly outcome: Outcome;

  /** The keys that the decision names at OpenCode. */
  readonly openCodeNames: readonly string[];

  /** The keys that the decision names at Orca. */
  readonly orcaNames: readonly string[];
};

const parityRows: readonly ParityRow[] = [
  {
    work: "running work",
    snapshots: [activeSnapshot(turnHistory("pending"))],
    answers: [runningAnswer],
    outcome: waiting,
    openCodeNames: ["ses_parent"],
    orcaNames: ["ctx_f6e07d36ee3c"],
  },
  {
    work: "a succeeded task that can still write",
    snapshots: [activeSnapshot(turnHistory("succeeded"))],
    answers: [succeededLiveAnswer],
    outcome: waiting,
    openCodeNames: ["ses_parent"],
    orcaNames: ["ctx_f6e07d36ee3c"],
  },
  {
    work: "a failed task that can still write",
    snapshots: [activeSnapshot(turnHistory("failed"))],
    answers: [failedLiveAnswer],
    outcome: waiting,
    openCodeNames: ["ses_parent"],
    orcaNames: ["ctx_f6e07d36ee3c"],
  },
  {
    work: "a success with an exited process",
    snapshots: [succeededSnapshot],
    answers: [succeededAnswer],
    outcome: completed,
    openCodeNames: [],
    orcaNames: [],
  },
  {
    work: "a failure with an exited process",
    snapshots: [snapshot(turnHistory("failed"))],
    answers: [failedAnswer],
    outcome: failed,
    openCodeNames: [],
    orcaNames: [],
  },
  {
    work: "the same final report twice",
    snapshots: [succeededSnapshot, succeededSnapshot],
    answers: [succeededAnswer, succeededAnswer],
    outcome: completed,
    openCodeNames: [],
    orcaNames: [],
  },
  {
    work: "an old running report after the final one",
    snapshots: [succeededSnapshot, activeSnapshot(turnHistory("pending"))],
    answers: [succeededAnswer, runningAnswer],
    outcome: completed,
    openCodeNames: [],
    orcaNames: [],
  },
  {
    work: "a confirmed stop",
    snapshots: [snapshot(turnHistory("interrupted"))],
    answers: [stoppedAnswer],
    outcome: cancelled,
    openCodeNames: [],
    orcaNames: [],
  },
  {
    work: "an unconfirmed stop",
    snapshots: [snapshot(turnHistory("pending"))],
    answers: [unconfirmedStopAnswer],
    outcome: unproven,
    openCodeNames: ["ses_parent"],
    orcaNames: ["ctx_f6e07d36ee3c"],
  },
  {
    work: "an unproven end of a forgotten command or a stop",
    snapshots: [forgottenSnapshot],
    answers: [unconfirmedStopAnswer],
    outcome: unproven,
    openCodeNames: ["msg_2/call_2"],
    orcaNames: ["ctx_f6e07d36ee3c"],
  },
];

/** Add the attempt to a unit, as the store does at its enrollment. */
function enrolled({ key, kind, needs }: NewWork): WorkUnit {
  return {
    operationId: target.operationId,
    attemptId: target.attemptId,
    key,
    kind,
    needs,
  };
}

/** Pass the reads of OpenCode through its adapter. */
function openCodeRecord(snapshots: readonly WorkSnapshot[]): WorkRecord {
  return {
    units: snapshots.slice(0, 1).flatMap(workUnits).map(enrolled),
    observations: snapshots.flatMap(workReports),
    cancelled: false,
  };
}

/** Stand in for Orca with one answer of `worker-show`. */
function answeringOrca(changes: Changes): OrcaCommand {
  /** Give the recorded answer with its changes. */
  function command() {
    return Effect.succeed({
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        result: {
          ...recordedAnswer,
          ...changes,
        },
      }),
    });
  }

  return command;
}

/** Pass one answer of Orca through its adapter. */
function observeAnswer(changes: Changes) {
  return Effect.runPromise(observeWorker(answeringOrca(changes), worker));
}

/** Pass all answers of Orca through its adapter. */
async function orcaRecord(answers: readonly Changes[]): Promise<WorkRecord> {
  return {
    units: [enrolled(workerUnit(worker, "outcome"))],
    observations: await Promise.all(answers.map(observeAnswer)),
    cancelled: false,
  };
}

/** What each host's adapter leaves to decide on. */
type HostRecords = {
  /** The record from the reads of OpenCode. */
  readonly openCode: WorkRecord;

  /** The record from the answers of Orca. */
  readonly orca: WorkRecord;
};

/** Pass both sides of a row through their adapters. */
async function recordsOf({ snapshots, answers }: ParityRow): Promise<HostRecords> {
  return {
    openCode: openCodeRecord(snapshots),
    orca: await orcaRecord(answers),
  };
}

/** Remove the native keys from a decision. */
function withoutKeys(work: WorkDecision): KeylessDecision {
  switch (work.decision) {
    case "wait":
      return {
        decision: "wait",
      };

    case "block":
      return {
        decision: "block",
        reason: work.reason,
        next: work.next,
      };

    case "advance":
      return work;
  }
}

/** List the native keys that a decision names. */
function namesIn(work: WorkDecision): readonly string[] {
  switch (work.decision) {
    case "wait":
      return work.keys;

    case "block":
      return [work.key];

    case "advance":
      return [];
  }
}

/** Describe what a stage does with a record. */
function outcomeOf(record: WorkRecord): Outcome {
  const work = decideWork(record);

  return {
    decision: withoutKeys(work),
    stage: stageObservation(work, reference),
    released: releasesLease(work),
  };
}

/** Describe what the stage of each host does. */
function outcomesOf({ openCode, orca }: HostRecords) {
  return {
    openCode: outcomeOf(openCode),
    orca: outcomeOf(orca),
  };
}

/** List the keys that the decision of each host names. */
function namesOf({ openCode, orca }: HostRecords) {
  return {
    openCode: namesIn(decideWork(openCode)),
    orca: namesIn(decideWork(orca)),
  };
}

/** Give every unit of a record another kind. */
function withKind(record: WorkRecord, kind: WorkUnit["kind"]): WorkRecord {
  /** Keep everything of a unit except its kind. */
  function changeKind(unit: WorkUnit): WorkUnit {
    return {
      ...unit,
      kind,
    };
  }

  return {
    ...record,
    units: record.units.map(changeKind),
  };
}

/** Give the units of each host a kind of the other one. */
function swapKinds({ openCode, orca }: HostRecords): HostRecords {
  return {
    openCode: withKind(openCode, "worker"),
    orca: withKind(orca, "turn"),
  };
}

/** The observed facts are exactly the written ones. */
function expectExactly(observed: unknown, expected: unknown) {
  expect(observed).toStrictEqual(expected);
}

/** Each host shows the same written outcome. */
function expectBothHosts(observed: unknown, expected: Outcome) {
  expect(observed).toStrictEqual({
    openCode: expected,
    orca: expected,
  });
}

test.each(parityRows)(
  "decide alike on $work",
  /** Compare the decision, the stage and the lease of each host with the written ones. */
  async function decideAlike(row) {
    const records = await recordsOf(row);

    expectBothHosts(outcomesOf(records), row.outcome);
  },
);

test.each(parityRows)(
  "name only the own work of each host on $work",
  /** A decision that waits or blocks uses the key of its host. */
  async function nameOwnWork(row) {
    const records = await recordsOf(row);

    expectExactly(namesOf(records), {
      openCode: row.openCodeNames,
      orca: row.orcaNames,
    });
  },
);

test.each(parityRows)(
  "decide alike on $work after the hosts swap the kinds of their units",
  /** The kind of a unit does not take part in the transition of a stage. */
  async function ignoreKind(row) {
    const records = await recordsOf(row);

    expectBothHosts(outcomesOf(swapKinds(records)), row.outcome);
  },
);

test(
  "keep the native identities of both hosts apart",
  /** Each unit keeps the key, the kind and the IDs of its own host. */
  function keepIdentities() {
    expectExactly(
      {
        openCode: workUnits(forgottenSnapshot),
        orca: workerUnit(worker, "outcome"),
      },
      {
        openCode: [
          {
            key: "ses_parent",
            kind: "turn",
            needs: "outcome",
            native: {
              session: "ses_parent",
            },
          },
          {
            key: "msg_2/call_2",
            kind: "command",
            needs: "check",
            native: {
              shell: "sh_a",
              session: "ses_parent",
            },
          },
        ],
        orca: {
          key: "ctx_f6e07d36ee3c",
          kind: "worker",
          needs: "outcome",
          native: {
            runId: "run_3cff49f06981",
            taskId: "task_f67ebe56a83e",
            dispatchId: "ctx_f6e07d36ee3c",
            workspace: "aefbb420-c958-4c26-807e-ae5bdcc2a632::/repo",
            terminal: "term_3c39a67f-220d-42cd-b4a9-01c11ea39ae3",
          },
        },
      },
    );
  },
);

/** One answer about a cancelled command and what has to follow from it. */
type CommandStopRow = {
  /** Say what is known about the end. */
  readonly end: string;

  /** Supply the answer of the service. */
  readonly answer: CommandReport;

  /** What the stage does. */
  readonly outcome: Outcome;
};

test.each<CommandStopRow>([
  {
    end: "forgot",
    answer: {
      status: "missing",
    },
    outcome: unproven,
  },
  {
    end: "confirms the end of",
    answer: {
      status: "killed",
    },
    outcome: {
      decision: {
        decision: "advance",
        result: "cancelled",
        check: "inconclusive",
      },
      stage: {
        state: "cancelled",
      },
      released: true,
    },
  },
])(
  "decide on a cancelled command when OpenCode $end it",
  /** The cancelled job is the same in both cases. Only the answer about its process differs. */
  function settleCancelledCommand({ answer, outcome }) {
    const record = openCodeRecord([commandSnapshot(answer, [cancelledResult])]);

    expectExactly(outcomeOf(record), outcome);
  },
);

/** List the units of the background work, without the turn that takes no place. */
function backgroundUnits(observed: WorkSnapshot): readonly NewWork[] {
  return workUnits(observed).slice(1);
}

const childUnits = backgroundUnits(snapshot(startingHistory(childStart)));

const commandUnits = backgroundUnits(forgottenSnapshot);

const workerUnits: readonly NewWork[] = [workerUnit(worker, "outcome")];

const secondWorkerUnits: readonly NewWork[] = [workerUnit(secondWorker, "outcome")];

/** One holder of the first place and the units that ask for a place after it. */
type BudgetRow = {
  /** Name the unit that takes the first place. */
  readonly holder: string;

  /** The number of places. */
  readonly limit: number;

  /** The unit that is enrolled twice. */
  readonly first: readonly NewWork[];

  /** A further unit of each host. */
  readonly others: readonly NewWork[];

  /** The answers to the four requests. */
  readonly answers: readonly string[];

  /** The keys of the saved units. */
  readonly keys: readonly string[];
};

const budgetRows: readonly BudgetRow[] = [
  {
    holder: "an OpenCode child",
    limit: 1,
    first: childUnits,
    others: [...commandUnits, ...workerUnits],
    answers: ["enrolled", "enrolled", "refused", "refused"],
    keys: ["msg_2/call_1"],
  },
  {
    holder: "an OpenCode child",
    limit: 3,
    first: childUnits,
    others: [...commandUnits, ...workerUnits],
    answers: ["enrolled", "enrolled", "enrolled", "enrolled"],
    keys: ["msg_2/call_1", "msg_2/call_2", "ctx_f6e07d36ee3c"],
  },
  {
    holder: "an Orca worker",
    limit: 1,
    first: workerUnits,
    others: [...childUnits, ...secondWorkerUnits],
    answers: ["enrolled", "enrolled", "refused", "refused"],
    keys: ["ctx_f6e07d36ee3c"],
  },
  {
    holder: "an Orca worker",
    limit: 3,
    first: workerUnits,
    others: [...childUnits, ...secondWorkerUnits],
    answers: ["enrolled", "enrolled", "enrolled", "enrolled"],
    keys: ["ctx_f6e07d36ee3c", "msg_2/call_1", "ctx_second"],
  },
];

/** List the enrolled units of one attempt. */
function unitsOf({ record }: SavedWork) {
  return record.units;
}

/** Name a unit as its host does. */
function keyOf({ key }: WorkUnit) {
  return key;
}

postgresSuite(
  "work budget of both hosts",
  /** Units of OpenCode and of Orca share the places of one attempt. */
  function shareBudget({ database }: DatabaseFixture) {
    /** Give one test the execution and the tables it needs. */
    async function prepare() {
      await database().runPromise(migrate);

      await database().runPromise(start);

      await database().runPromise(migrateOperations);
    }

    /** Run one program with a store on the current database. */
    function withStore<Answer, Failure>(use: (store: WorkStore) => Effect.Effect<Answer, Failure>) {
      return database().runPromise(
        Effect.gen(
          /** Bind the store to the database client before the program runs. */
          function* useStore() {
            const sql = yield* SqlClient.SqlClient;

            return yield* use(workStore(sql));
          },
        ),
      );
    }

    test.each(budgetRows)(
      "give $holder a place once with a limit of $limit",
      /** Repeat the first unit and then ask for a further unit of each kind. */
      async function takePlaces({ limit, first, others, answers, keys }) {
        await prepare();

        const observed = await withStore(
          /** Ask for the places one after another. */
          function enrollInTurn(store) {
            /** Ask for one place. */
            function enrollOne(work: NewWork) {
              return store.enroll(target, work, limit);
            }

            return Effect.forEach([...first, ...first, ...others], enrollOne);
          },
        );

        const saved = await withStore(
          /** Read what the attempt accounts for. */
          function readAttempt(store) {
            return store.read(target);
          },
        );

        expectExactly(
          {
            answers: observed,
            keys: saved.flatMap(unitsOf).map(keyOf),
          },
          {
            answers,
            keys,
          },
        );
      },
      60000,
    );
  },
);
