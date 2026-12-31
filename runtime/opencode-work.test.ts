import { Effect, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import { migrate } from "../state/migrations.ts";
import { type DatabaseFixture, postgresSuite } from "../state/postgres-fixture.ts";
import { startExecution } from "../state/postgres.ts";
import { allowTestStart } from "../state/start-fixture.ts";
import {
  type CommandReport,
  hasSavedEnd,
  type ObservedAttempt,
  observeWork,
  provesEnd,
  type RunningJob,
  turnUnit,
  type WorkReader,
  workReports,
  type WorkSnapshot,
  workUnits,
} from "./opencode-work.ts";
import { migrateOperations, uncertain } from "./operations.ts";
import { RuntimeFailure, Target } from "./runtime.ts";
import {
  finalRest,
  type StartedWork,
  type WorkHistory,
  workHistory,
  type WorkResult,
} from "./work-history.ts";
import { type NewWork, type SavedWork, workStore } from "./work-store.ts";
import {
  decideWork,
  releasesLease,
  stageObservation,
  type WorkDecision,
  type WorkObservation,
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

/** A result of a command, with the exit code that OpenCode reports for it. */
type CommandResult = WorkResult & {
  /** Receive the exit code. A process that a signal ended has none. */
  readonly exit?: number;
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

const secondChildStart: StartedWork = {
  key: "msg_5/call_3",
  kind: "child",
  native: "ses_a",
};

const childCommandStart: StartedWork = {
  key: "msg_a2/call_1",
  kind: "command",
  native: "sh_b",
};

const grandchildStart: StartedWork = {
  key: "msg_a2/call_2",
  kind: "child",
  native: "ses_b",
};

const childResult: WorkResult = {
  kind: "child",
  native: "ses_a",
  state: "completed",
};

const cleanResult: CommandResult = {
  kind: "command",
  native: "sh_a",
  state: "completed",
  exit: 0,
};

const failingResult: CommandResult = {
  kind: "command",
  native: "sh_a",
  state: "completed",
  exit: 3,
};

const signalResult: WorkResult = {
  kind: "command",
  native: "sh_a",
  state: "completed",
};

const cancelledResult: WorkResult = {
  kind: "command",
  native: "sh_a",
  state: "cancelled",
};

const childCommandResult: CommandResult = {
  kind: "command",
  native: "sh_b",
  state: "completed",
  exit: 0,
};

const strangerResult: CommandResult = {
  kind: "command",
  native: "sh_z",
  state: "completed",
  exit: 0,
};

const quietParent: WorkHistory = {
  ids: ["msg_1"],
  rounds: [
    {
      prompt: "msg_1",
      outcome: "succeeded",
    },
  ],
  rests: 2,
  started: [childStart, commandStart],
  results: [childResult, cleanResult],
};

const quietChild: WorkHistory = {
  ids: ["msg_a1"],
  rounds: [
    {
      prompt: "msg_a1",
      outcome: "succeeded",
    },
  ],
  rests: 1,
  started: [],
  results: [],
};

const cleanExit: CommandReport = {
  status: "exited",
  exit: 0,
};

const stillRunning: CommandReport = {
  status: "running",
};

const forgotten: CommandReport = {
  status: "missing",
};

const runningTurn: WorkObservation = {
  key: "ses_parent",
  outcome: "pending",
  process: "running",
};

const succeededTurn: WorkObservation = {
  key: "ses_parent",
  outcome: "succeeded",
  process: "exited",
};

const unprovenTurn = {
  key: "ses_parent",
  outcome: "unknown",
  process: "unverifiable",
};

const passedAdvance = {
  decision: "advance",
  result: "completed",
  check: "passed",
};

/** Hold the histories of the parent and of its child by their session IDs. */
function historiesOf(parent: WorkHistory, child: WorkHistory = quietChild) {
  return new Map<string, WorkHistory>([
    ["ses_parent", parent],
    ["ses_a", child],
  ]);
}

/** Answer for the command of the parent and, if given, for the command of the child. */
function commandsOf(own: CommandReport, childs: CommandReport = cleanExit) {
  return new Map<string, CommandReport>([
    ["sh_a", own],
    ["sh_b", childs],
  ]);
}

/** Place the child of the parent directly below it, as every usual scene does. */
const directlyBelow: ReadonlyMap<string, string> = new Map([["ses_a", "ses_parent"]]);

/** Describe a quiet parent with one child and one command, changed only where stated. */
function snapshot(differences: Partial<WorkSnapshot>): WorkSnapshot {
  return {
    session: "ses_parent",
    histories: historiesOf(quietParent),
    commands: commandsOf(cleanExit),
    jobs: [],
    active: new Set<string>(),
    ended: new Set<string>(),
    below: directlyBelow,
    strays: new Map(),
    ...differences,
  };
}

/** Find the report under one key. */
function reportOf(reports: readonly WorkObservation[], key: string) {
  /** Tell whether a report has the wanted key. */
  function hasKey(report: WorkObservation) {
    return report.key === key;
  }

  return reports.find(hasKey);
}

/** Read the report about the turn of a changed snapshot. */
function turnReport(differences: Partial<WorkSnapshot>) {
  return reportOf(workReports(snapshot(differences)), "ses_parent");
}

/** Order two reports by their keys. */
function byKey(left: WorkObservation, right: WorkObservation) {
  return left.key.localeCompare(right.key);
}

/** List all reports by key, because their order is not promised. */
function sortedReports(differences: Partial<WorkSnapshot>) {
  return workReports(snapshot(differences)).toSorted(byKey);
}

/** Describe an enrolled unit of the attempt as the store would return it. */
function enrollByHand({ key, kind, needs }: NewWork): WorkUnit {
  return {
    operationId: target.operationId,
    attemptId: target.attemptId,
    key,
    kind,
    needs,
  };
}

/** Enroll every unit of a snapshot by hand. */
function enrolledUnits(observed: WorkSnapshot) {
  return workUnits(observed).map(enrollByHand);
}

/** Decide on a changed snapshot without a store. */
function decide(differences: Partial<WorkSnapshot>) {
  const observed = snapshot(differences);

  return decideWork({
    units: enrolledUnits(observed),
    observations: workReports(observed),
    cancelled: false,
  });
}

/** The observed facts are exactly the written ones. */
function expectFacts(observed: unknown, expected: unknown) {
  expect(observed).toStrictEqual(expected);
}

test(
  "list the turn, the work of the parent and then the commands of its child",
  /** Each start is a unit of its own, and a child of the child is none. */
  function listUnits() {
    const parent: WorkHistory = {
      ...quietParent,
      started: [childStart, commandStart, secondChildStart],
      results: [childResult, childResult, cleanResult],
    };

    const child: WorkHistory = {
      ...quietChild,
      rounds: [
        {
          prompt: "msg_a1",
          outcome: "succeeded",
        },
        {
          prompt: "msg_a4",
          outcome: "succeeded",
        },
      ],
      rests: 2,
      started: [childCommandStart, grandchildStart],
      results: [childCommandResult],
    };

    const observed = snapshot({
      histories: historiesOf(parent, child),
    });

    expectFacts(workUnits(observed), [
      {
        key: "ses_parent",
        kind: "turn",
        needs: "outcome",
        native: {
          session: "ses_parent",
        },
      },
      {
        key: "msg_2/call_1",
        kind: "child",
        needs: "outcome",
        native: {
          session: "ses_a",
          parent: "ses_parent",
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
      {
        key: "msg_5/call_3",
        kind: "child",
        needs: "outcome",
        native: {
          session: "ses_a",
          parent: "ses_parent",
        },
      },
      {
        key: "msg_a2/call_1",
        kind: "command",
        needs: "check",
        native: {
          shell: "sh_b",
          session: "ses_a",
        },
      },
    ]);
  },
);

/** One answer of the service about a command and the report that follows from it. */
type AnswerRow = {
  /** Name the answer. */
  readonly state: string;

  /** Supply the answer of the service. */
  readonly answer: CommandReport;

  /** Write the report about the command. */
  readonly report: object;
};

test.each<AnswerRow>([
  {
    state: "a running process",
    answer: stillRunning,
    report: {
      key: "msg_2/call_2",
      outcome: "pending",
      process: "running",
    },
  },
  {
    state: "exit code 0",
    answer: cleanExit,
    report: {
      key: "msg_2/call_2",
      outcome: "succeeded",
      check: "passed",
      process: "exited",
    },
  },
  {
    state: "exit code 3",
    answer: {
      status: "exited",
      exit: 3,
    },
    report: {
      key: "msg_2/call_2",
      outcome: "succeeded",
      check: "failed",
      process: "exited",
    },
  },
  {
    state: "an end by a signal",
    answer: {
      status: "exited",
    },
    report: {
      key: "msg_2/call_2",
      outcome: "failed",
      check: "inconclusive",
      process: "exited",
    },
  },
  {
    state: "a timeout",
    answer: {
      status: "timeout",
    },
    report: {
      key: "msg_2/call_2",
      outcome: "failed",
      check: "inconclusive",
      process: "exited",
    },
  },
  {
    state: "a kill",
    answer: {
      status: "killed",
    },
    report: {
      key: "msg_2/call_2",
      outcome: "cancelled",
      process: "exited",
    },
  },
])(
  "report $state of a command",
  /** The answer of the service alone decides about a command that it knows. */
  function reportKnownCommand({ answer, report }) {
    const reports = workReports(
      snapshot({
        commands: commandsOf(answer),
      }),
    );

    expectFacts(reportOf(reports, "msg_2/call_2"), report);
  },
);

/** What the history holds about a command that the service forgot. */
type ForgottenRow = {
  /** Name the result in the history. */
  readonly result: string;

  /** Supply all results of the parent. */
  readonly results: readonly WorkResult[];

  /** Write the report about the command. */
  readonly report: object;
};

test.each<ForgottenRow>([
  {
    result: "a completed result with exit code 0",
    results: [childResult, cleanResult],
    report: {
      key: "msg_2/call_2",
      outcome: "succeeded",
      check: "passed",
      process: "exited",
    },
  },
  {
    result: "a completed result with exit code 3",
    results: [childResult, failingResult],
    report: {
      key: "msg_2/call_2",
      outcome: "succeeded",
      check: "failed",
      process: "exited",
    },
  },
  {
    result: "a completed result without an exit code",
    results: [childResult, signalResult],
    report: {
      key: "msg_2/call_2",
      outcome: "failed",
      check: "inconclusive",
      process: "exited",
    },
  },
  {
    result: "a cancelled result",
    results: [childResult, cancelledResult],
    report: {
      key: "msg_2/call_2",
      outcome: "unknown",
      process: "unverifiable",
    },
  },
  {
    result: "no result",
    results: [childResult],
    report: {
      key: "msg_2/call_2",
      outcome: "unknown",
      process: "unverifiable",
    },
  },
])(
  "report a forgotten command from $result",
  /** Only a completed result proves the end of a process that the service no longer knows. */
  function reportForgottenCommand({ results, report }) {
    const reports = workReports(
      snapshot({
        histories: historiesOf({
          ...quietParent,
          results,
        }),
        commands: commandsOf(forgotten),
      }),
    );

    expectFacts(reportOf(reports, "msg_2/call_2"), report);
  },
);

const restingChildWithCommand: WorkHistory = {
  ...quietChild,
  started: [childCommandStart],
};

const childAfterCommand: WorkHistory = {
  ...quietChild,
  rests: 2,
  started: [childCommandStart],
  results: [childCommandResult],
};

const parentWithTwoChildResults: WorkHistory = {
  ...quietParent,
  results: [childResult, childResult, cleanResult],
};

const parentWithoutCommandResult: WorkHistory = {
  ...quietParent,
  results: [childResult],
};

const parentWithCancelledResult: WorkHistory = {
  ...quietParent,
  results: [childResult, cancelledResult],
};

/** One snapshot with work in progress and the same snapshot after all of it ended. */
type BusyRow = {
  /** Name the work in progress. */
  readonly scene: string;

  /** Change the snapshot so that work goes on. */
  readonly busy: Partial<WorkSnapshot>;

  /** Change the snapshot so that the same work is over. */
  readonly finished: Partial<WorkSnapshot>;
};

test.each<BusyRow>([
  {
    scene: "the parent is active",
    busy: {
      active: new Set(["ses_parent"]),
    },
    finished: {},
  },
  {
    scene: "its command runs",
    busy: {
      histories: historiesOf(parentWithoutCommandResult),
      commands: commandsOf(stillRunning),
    },
    finished: {},
  },
  {
    scene: "its command runs after a cancelled result",
    busy: {
      histories: historiesOf(parentWithCancelledResult),
      commands: commandsOf(stillRunning),
    },
    finished: {
      histories: historiesOf(parentWithCancelledResult),
      commands: commandsOf({
        status: "killed",
      }),
    },
  },
  {
    scene: "its child is active",
    busy: {
      active: new Set(["ses_a"]),
    },
    finished: {},
  },
  {
    scene: "the command of its resting child runs",
    busy: {
      histories: historiesOf(quietParent, restingChildWithCommand),
      commands: commandsOf(cleanExit, stillRunning),
    },
    finished: {
      histories: historiesOf(parentWithTwoChildResults, childAfterCommand),
    },
  },
])(
  "keep the turn running while $scene",
  /** The turn succeeds as soon as the same work is over. */
  function holdBusyTurn({ busy, finished }) {
    expectFacts(
      {
        busy: turnReport(busy),
        finished: turnReport(finished),
      },
      {
        busy: runningTurn,
        finished: succeededTurn,
      },
    );
  },
);

/** One snapshot of a turn that OpenCode has not finished and the finished one. */
type OwedRow = {
  /** Name what is missing or unexplained. */
  readonly scene: string;

  /** Change the snapshot so that the end of the turn is not proven. */
  readonly unproven: Partial<WorkSnapshot>;

  /** Change the snapshot so that nothing is owed. */
  readonly settled: Partial<WorkSnapshot>;
};

test.each<OwedRow>([
  {
    scene: "a result of its command is missing",
    unproven: {
      histories: historiesOf(parentWithoutCommandResult),
    },
    settled: {},
  },
  {
    scene: "its child rested twice and returned one result",
    unproven: {
      histories: historiesOf(quietParent, {
        ...quietChild,
        rests: 2,
      }),
    },
    settled: {
      histories: historiesOf(parentWithTwoChildResults, {
        ...quietChild,
        rests: 2,
      }),
    },
  },
  {
    scene: "it holds a result of work that nobody started",
    unproven: {
      histories: historiesOf({
        ...quietParent,
        results: [childResult, cleanResult, strangerResult],
      }),
    },
    settled: {},
  },
  {
    scene: "its last round is pending",
    unproven: {
      histories: historiesOf({
        ...quietParent,
        rounds: [
          {
            prompt: "msg_1",
            outcome: "pending",
          },
        ],
      }),
    },
    settled: {},
  },
])(
  "leave the turn unproven when $scene",
  /** An inactive session with ended work can still wait for OpenCode. */
  function holdUnprovenTurn({ unproven, settled }) {
    expectFacts(
      {
        unproven: turnReport(unproven),
        settled: turnReport(settled),
      },
      {
        unproven: unprovenTurn,
        settled: succeededTurn,
      },
    );
  },
);

/** The outcome of a round and the outcome that the turn reports for it. */
type RoundRow = {
  /** Supply the outcome in the history. */
  readonly round:
    /** A reply of the round failed. */
    | "failed"
    /** A reply of the round was interrupted. */
    | "interrupted";

  /** Write the outcome of the report. */
  readonly outcome: string;
};

test.each<RoundRow>([
  {
    round: "failed",
    outcome: "failed",
  },
  {
    round: "interrupted",
    outcome: "cancelled",
  },
])(
  "report the turn as $outcome after a round that $round",
  /** A quiet session takes the outcome of its round. */
  function reportEndedRound({ round, outcome }) {
    const report = turnReport({
      histories: historiesOf({
        ...quietParent,
        rounds: [
          {
            prompt: "msg_1",
            outcome: round,
          },
        ],
      }),
    });

    expectFacts(report, {
      key: "ses_parent",
      outcome,
      process: "exited",
    });
  },
);

const parentWithTwoStarts: WorkHistory = {
  ...quietParent,
  started: [childStart, secondChildStart],
  results: [childResult, childResult],
};

const childWithTwoRounds: WorkHistory = {
  ...quietChild,
  rounds: [
    {
      prompt: "msg_a1",
      outcome: "succeeded",
    },
    {
      prompt: "msg_a4",
      outcome: "failed",
    },
  ],
  rests: 2,
};

const runningStarts = [
  {
    key: "msg_2/call_1",
    outcome: "pending",
    process: "running",
  },
  {
    key: "msg_5/call_3",
    outcome: "pending",
    process: "running",
  },
  runningTurn,
];

/** One child with two starts and the reports about its units and about the turn. */
type StartsRow = {
  /** Name the rounds and the activity of the child. */
  readonly scene: string;

  /** Change the snapshot. */
  readonly changes: Partial<WorkSnapshot>;

  /** Write all reports in the order of their keys. */
  readonly reports: readonly object[];
};

test.each<StartsRow>([
  {
    scene: "two rounds while it is active",
    changes: {
      histories: historiesOf(parentWithTwoStarts, childWithTwoRounds),
      active: new Set(["ses_a"]),
    },
    reports: runningStarts,
  },
  {
    scene: "two rounds when it is quiet",
    changes: {
      histories: historiesOf(parentWithTwoStarts, childWithTwoRounds),
    },
    reports: [
      {
        key: "msg_2/call_1",
        outcome: "succeeded",
        process: "exited",
      },
      {
        key: "msg_5/call_3",
        outcome: "failed",
        process: "exited",
      },
      succeededTurn,
    ],
  },
  {
    scene: "one round while it is active",
    changes: {
      histories: historiesOf({
        ...parentWithTwoStarts,
        results: [childResult],
      }),
      active: new Set(["ses_a"]),
    },
    reports: runningStarts,
  },
  {
    scene: "one round when it is quiet",
    changes: {
      histories: historiesOf({
        ...parentWithTwoStarts,
        results: [childResult],
      }),
    },
    reports: [
      {
        key: "msg_2/call_1",
        outcome: "succeeded",
        process: "exited",
      },
      {
        key: "msg_5/call_3",
        outcome: "unknown",
        process: "unverifiable",
      },
      succeededTurn,
    ],
  },
])(
  "report two starts of a child with $scene",
  /** The k-th start takes the k-th round of the child. */
  function reportEachStart({ changes, reports }) {
    expectFacts(sortedReports(changes), reports);
  },
);

/** Work without a unit, and a control snapshot in which it does not block. */
type StrangeRow = {
  /** Name the work that has no unit. */
  readonly work: string;

  /** Name the key under which it is reported. */
  readonly key: string;

  /** Change the snapshot so that the work appears. */
  readonly strange: Partial<WorkSnapshot>;

  /** Change the snapshot so that the work does not block yet or does not exist. */
  readonly control: Partial<WorkSnapshot>;

  /** Write the decision on the control. */
  readonly decision: object;
};

const unknownShellJob: RunningJob = {
  id: "job_x",
  session: "ses_a",
  native: "sh_z",
};

const namelessJob: RunningJob = {
  id: "job_y",
  session: "ses_parent",
};

const childPromptedTwice: WorkHistory = {
  ...quietChild,
  rounds: [
    {
      prompt: "msg_a1",
      outcome: "succeeded",
    },
    {
      prompt: "msg_a7",
      outcome: "succeeded",
    },
  ],
  rests: 2,
};

/** Place a session without a start beside the child, directly below the parent. */
const besideChild: ReadonlyMap<string, string> = new Map([
  ["ses_a", "ses_parent"],
  ["ses_c", "ses_parent"],
]);

/** Place a session without a start below the child. */
const underChild: ReadonlyMap<string, string> = new Map([
  ["ses_a", "ses_parent"],
  ["ses_c", "ses_a"],
]);

const strangeSessionJob: RunningJob = {
  id: "job_x",
  session: "ses_c",
  native: "sh_z",
};

test.each<StrangeRow>([
  {
    work: "an active session directly below the parent",
    key: "ses_c",
    strange: {
      below: besideChild,
      active: new Set(["ses_c"]),
    },
    control: {
      below: besideChild,
      active: new Set(["ses_parent", "ses_c"]),
    },
    decision: {
      decision: "wait",
      keys: ["ses_parent"],
    },
  },
  {
    work: "an active session below a resting child",
    key: "ses_c",
    strange: {
      below: underChild,
      active: new Set(["ses_c"]),
    },
    control: {
      below: underChild,
      active: new Set(["ses_a", "ses_c"]),
    },
    decision: {
      decision: "wait",
      keys: ["ses_parent", "msg_2/call_1"],
    },
  },
  {
    work: "a running job of an active session without a history",
    key: "job_x",
    strange: {
      below: underChild,
      jobs: [strangeSessionJob],
      active: new Set(["ses_c"]),
    },
    control: {
      below: underChild,
      jobs: [unknownShellJob],
      active: new Set(["ses_a"]),
    },
    decision: {
      decision: "wait",
      keys: ["ses_parent", "msg_2/call_1"],
    },
  },
  {
    work: "a child of a child",
    key: "msg_a2/call_2",
    strange: {
      histories: historiesOf(quietParent, {
        ...quietChild,
        started: [grandchildStart],
      }),
    },
    control: {},
    decision: passedAdvance,
  },
  {
    work: "a running job with an unknown shell",
    key: "job_x",
    strange: {
      jobs: [unknownShellJob],
    },
    control: {
      jobs: [unknownShellJob],
      active: new Set(["ses_a"]),
    },
    decision: {
      decision: "wait",
      keys: ["ses_parent", "msg_2/call_1"],
    },
  },
  {
    work: "a running job without a shell or a child",
    key: "job_y",
    strange: {
      jobs: [namelessJob],
    },
    control: {
      jobs: [namelessJob],
      active: new Set(["ses_parent"]),
    },
    decision: {
      decision: "wait",
      keys: ["ses_parent"],
    },
  },
  {
    work: "a round of a child that the parent did not start",
    key: "msg_a7",
    strange: {
      histories: historiesOf(parentWithTwoChildResults, childPromptedTwice),
    },
    control: {
      histories: historiesOf(parentWithTwoChildResults, childPromptedTwice),
      active: new Set(["ses_parent"]),
    },
    decision: {
      decision: "wait",
      keys: ["ses_parent"],
    },
  },
])(
  "block on $work",
  /** The control shows that only the unexplained work blocks the attempt. */
  function blockStrangeWork({ key, strange, control, decision }) {
    expectFacts(
      {
        report: reportOf(workReports(snapshot(strange)), key),
        strange: decide(strange),
        control: decide(control),
      },
      {
        report: {
          key,
          outcome: "pending",
          process: "running",
        },
        strange: {
          decision: "block",
          key,
          reason: "unassociated",
          next: "inspect-host",
        },
        control: decision,
      },
    );
  },
);

/** The report about a session that works directly below the child. */
const runningGrandchild = {
  key: "ses_c",
  outcome: "pending",
  process: "running",
};

/** The report about a session that works two levels below the child. */
const runningDescendant = {
  key: "ses_d",
  outcome: "pending",
  process: "running",
};

/** The activity around two sessions without a history and the reports about them. */
type DeepRow = {
  /** Name the state of the child above both sessions. */
  readonly child: string;

  /** Hold the IDs of the active sessions. */
  readonly active: ReadonlySet<string>;

  /** Write the report about the upper session, if it gets one. */
  readonly upper:
    /** The upper session is reported. */
    | object
    /** The history above the upper session can still explain it. */
    | undefined;
};

test.each<DeepRow>([
  {
    child: "resting",
    active: new Set(["ses_c", "ses_d"]),
    upper: runningGrandchild,
  },
  {
    child: "active",
    active: new Set(["ses_a", "ses_c", "ses_d"]),
    upper: undefined,
  },
])(
  "report sessions without a history below a child that is $child",
  /** The lower session has no history above it that could still name it. */
  function reportDeepSessions({ active, upper }) {
    const reports = workReports(
      snapshot({
        below: new Map([...underChild, ["ses_d", "ses_c"]]),
        active,
      }),
    );

    expectFacts(
      {
        upper: reportOf(reports, "ses_c"),
        lower: reportOf(reports, "ses_d"),
      },
      {
        upper,
        lower: runningDescendant,
      },
    );
  },
);

test(
  "ignore an active session that is not below the prompted one",
  /** Activity elsewhere in the service says nothing about this attempt. */
  function ignoreOtherSession() {
    const elsewhere: Partial<WorkSnapshot> = {
      active: new Set(["ses_other"]),
    };

    expectFacts(
      {
        reports: workReports(snapshot(elsewhere)),
        decision: decide(elsewhere),
      },
      {
        reports: workReports(snapshot({})),
        decision: passedAdvance,
      },
    );
  },
);

const strayKey = "msg_c2/call_1";

const strayStart: StartedWork = {
  key: strayKey,
  kind: "command",
  native: "sh_c",
};

const strayChildStart: StartedWork = {
  key: "msg_c2/call_2",
  kind: "child",
  native: "ses_d",
};

const strayResult: CommandResult = {
  kind: "command",
  native: "sh_c",
  state: "completed",
  exit: 0,
};

const strayChildResult: WorkResult = {
  kind: "child",
  native: "ses_d",
  state: "completed",
};

/** A session without a start which came to rest and started nothing. */
const quietStray: WorkHistory = {
  ids: ["msg_c1"],
  rounds: [
    {
      prompt: "msg_c1",
      outcome: "succeeded",
    },
  ],
  rests: 1,
  started: [],
  results: [],
};

const strayAwaiting: WorkHistory = {
  ...quietStray,
  started: [strayStart],
};

const strayAnswered: WorkHistory = {
  ...strayAwaiting,
  rests: 2,
  results: [strayResult],
};

const strayInterrupted: WorkHistory = {
  ...quietStray,
  rounds: [
    {
      prompt: "msg_c1",
      outcome: "interrupted",
    },
  ],
  started: [
    {
      ...strayStart,
      foreground: true,
    },
  ],
};

/** Show the session without a start and what the service says about its command. */
function withStray(stray: WorkHistory, answer: CommandReport = cleanExit): Partial<WorkSnapshot> {
  return {
    below: besideChild,
    strays: new Map([["ses_c", stray]]),
    commands: new Map([...commandsOf(cleanExit), ["sh_c", answer]]),
  };
}

/** Show the same session after it started a child which rested once. */
function withStrayChild(results: readonly WorkResult[]): Partial<WorkSnapshot> {
  const stray: WorkHistory = {
    ...quietStray,
    started: [strayChildStart],
    results,
  };

  return {
    below: new Map([...besideChild, ["ses_d", "ses_c"]]),
    strays: new Map([
      ["ses_c", stray],
      ["ses_d", quietStray],
    ]),
  };
}

/** Write the decision that blocks on work without a unit. */
function unassociated(key: string) {
  return {
    decision: "block",
    key,
    reason: "unassociated",
    next: "inspect-host",
  };
}

const strayJob: RunningJob = {
  id: "job_c",
  session: "ses_c",
  native: "sh_c",
  kind: "command",
};

const waitingForStray = {
  decision: "wait",
  keys: [strayKey],
};

/** One state of a session without a start and the decision that follows from it. */
type StrayDecisionRow = {
  /** Name the state. */
  readonly scene: string;

  /** Change the snapshot. */
  readonly changes: Partial<WorkSnapshot>;

  /** Write the decision. */
  readonly decision: object;
};

test.each<StrayDecisionRow>([
  {
    scene: "its command runs without a listed job",
    changes: withStray(strayAwaiting, stillRunning),
    decision: waitingForStray,
  },
  {
    scene: "its command ended with exit code 1 and returned a result",
    changes: withStray(
      {
        ...strayAnswered,
        results: [
          {
            ...strayResult,
            exit: 1,
          },
        ],
      },
      {
        status: "exited",
        exit: 1,
      },
    ),
    decision: passedAdvance,
  },
  {
    scene: "the command that an interrupt left behind runs",
    changes: withStray(strayInterrupted, stillRunning),
    decision: waitingForStray,
  },
  {
    scene: "the command that an interrupt left behind was killed",
    changes: withStray(strayInterrupted, {
      status: "killed",
    }),
    decision: passedAdvance,
  },
  {
    scene: "the service forgot its command without a result",
    changes: withStray(strayAwaiting, forgotten),
    decision: {
      decision: "block",
      key: strayKey,
      reason: "exit-unproven",
      next: "confirm-exit",
    },
  },
  {
    scene: "the service forgot its command after a completed result",
    changes: withStray(strayAnswered, forgotten),
    decision: passedAdvance,
  },
  {
    scene: "its command exited and no result came back",
    changes: withStray(strayAwaiting),
    decision: unassociated("ses_c"),
  },
  {
    scene: "its command exited and returned a result",
    changes: withStray(strayAnswered),
    decision: passedAdvance,
  },
  {
    scene: "its child returned one result",
    changes: withStrayChild([strayChildResult]),
    decision: passedAdvance,
  },
  {
    scene: "its child returned no result",
    changes: withStrayChild([]),
    decision: unassociated("ses_c"),
  },
  {
    scene: "the job of its command is listed",
    changes: {
      ...withStray(strayAwaiting, stillRunning),
      jobs: [strayJob],
    },
    decision: unassociated("job_c"),
  },
])(
  "decide about a session without a start when $scene",
  /** Its commands and owed results hold the attempt, its exit codes do not decide. */
  function decideStray({ changes, decision }) {
    expectFacts(decide(changes), decision);
  },
);

test(
  "enroll the command of a session without a start behind all other units",
  /** The command of a child comes before it. */
  function listStrayUnit() {
    const units = workUnits(
      snapshot({
        ...withStray(strayAwaiting, stillRunning),
        histories: historiesOf(parentWithTwoChildResults, childAfterCommand),
      }),
    );

    expectFacts(units.slice(3), [
      {
        key: "msg_a2/call_1",
        kind: "command",
        needs: "check",
        native: {
          shell: "sh_b",
          session: "ses_a",
        },
      },
      {
        key: strayKey,
        kind: "command",
        needs: "nothing",
        native: {
          shell: "sh_c",
          session: "ses_c",
        },
      },
    ]);
  },
);

test(
  "accept a saved end of the command of a session without a start",
  /** A cancelled result alone proves nothing, but the saved end of the key does. */
  function trustSavedStrayEnd() {
    const observed = snapshot({
      ...withStray(
        {
          ...strayAnswered,
          results: [
            {
              ...strayResult,
              state: "cancelled",
            },
          ],
        },
        forgotten,
      ),
      ended: new Set([strayKey]),
    });

    const saved: WorkObservation = {
      key: strayKey,
      outcome: "cancelled",
      process: "exited",
    };

    const decision = decideWork({
      units: enrolledUnits(observed),
      observations: [saved, ...workReports(observed)],
      cancelled: false,
    });

    expectFacts(decision, passedAdvance);
  },
);

test(
  "report an owed result under the ID of the session without a start",
  /** The result can still wake the session, so its end is not proven. */
  function reportOwedResult() {
    const reports = workReports(snapshot(withStray(strayAwaiting)));

    expectFacts(reportOf(reports, "ses_c"), {
      key: "ses_c",
      outcome: "unknown",
      process: "unverifiable",
    });
  },
);

/** Tell whether a unit is that of the command of the session without a start. */
function isStrayUnit({ key }: NewWork) {
  return key === strayKey;
}

/** Collect the unit of the command and the reports about it and about its session. */
function strayTraces(changes: Partial<WorkSnapshot>) {
  const observed = snapshot(changes);

  const reports = workReports(observed);

  return {
    unit: workUnits(observed).find(isStrayUnit),
    command: reportOf(reports, strayKey),
    session: reportOf(reports, "ses_c"),
  };
}

/** Place the session without a start, whose command has not returned a result. */
function placedStray(
  below: ReadonlyMap<string, string>,
  active: ReadonlySet<string>,
  answer: CommandReport = cleanExit,
): Partial<WorkSnapshot> {
  return {
    ...withStray(strayAwaiting, answer),
    below,
    active,
  };
}

/** Nothing shows up of a session that the history above it can still name. */
const heldBack = {
  unit: undefined,
  command: undefined,
  session: undefined,
};

/** The unit of the command of the session without a start. */
const strayUnit: NewWork = {
  key: strayKey,
  kind: "command",
  needs: "nothing",
  native: {
    shell: "sh_c",
    session: "ses_c",
  },
};

/** One place of the session without a start. */
type StrayPlaceRow = {
  /** Identify the session directly above it. */
  readonly above: string;

  /** Place every session below the prompted one. */
  readonly below: ReadonlyMap<string, string>;
};

test.each<StrayPlaceRow>([
  {
    above: "ses_parent",
    below: besideChild,
  },
  {
    above: "ses_a",
    below: underChild,
  },
])(
  "hold back a session without a start while $above above it is active",
  /** The control has nobody active, so no history can name the session any more. */
  function holdBackStray({ above, below }) {
    const busy = new Set([above]);

    const idle = new Set<string>();

    expectFacts(
      {
        runningBelowActive: strayTraces(placedStray(below, busy, stillRunning)),
        exitedBelowActive: strayTraces(placedStray(below, busy)),
        runningBelowIdle: strayTraces(placedStray(below, idle, stillRunning)),
        exitedBelowIdle: strayTraces(placedStray(below, idle)),
      },
      {
        runningBelowActive: heldBack,
        exitedBelowActive: heldBack,
        runningBelowIdle: {
          unit: strayUnit,
          command: {
            key: strayKey,
            outcome: "pending",
            process: "running",
          },
          session: undefined,
        },
        exitedBelowIdle: {
          unit: strayUnit,
          command: {
            key: strayKey,
            outcome: "succeeded",
            check: "passed",
            process: "exited",
          },
          session: {
            key: "ses_c",
            outcome: "unknown",
            process: "unverifiable",
          },
        },
      },
    );
  },
);

test(
  "hold back a session without a start while the history above it has no rest",
  /** The session above can name it and come to rest after its history was read. */
  function holdBackBeforeRest() {
    const working: WorkHistory = {
      ...quietParent,
      rounds: [
        {
          prompt: "msg_1",
          outcome: "pending",
        },
      ],
    };

    const observed: Partial<WorkSnapshot> = {
      ...withStray(strayAwaiting),
      histories: historiesOf(working),
    };

    expectFacts(
      {
        beforeRest: strayTraces(observed),
        afterRest: strayTraces(withStray(strayAwaiting)).unit,
      },
      {
        beforeRest: heldBack,
        afterRest: strayUnit,
      },
    );
  },
);

/** Tell whether a report is about the session without a start. */
function isAboutStray({ key }: WorkObservation) {
  return key === "ses_c";
}

test(
  "report an active session without a start once, although a result is owed",
  /** The running report alone counts while the session is active. */
  function reportActiveStray() {
    const reports = workReports(
      snapshot({
        ...withStray(strayAwaiting),
        active: new Set(["ses_c"]),
      }),
    );

    expectFacts(reports.filter(isAboutStray), [
      {
        key: "ses_c",
        outcome: "pending",
        process: "running",
      },
    ]);
  },
);

/** One last round of a session which owes and started nothing. */
type SilentRow = {
  /** Name the end of the round, which the history reports. */
  readonly outcome: WorkHistory["rounds"][number]["outcome"];
};

test.each<SilentRow>([
  {
    outcome: "succeeded",
  },
  {
    outcome: "interrupted",
  },
  {
    outcome: "pending",
  },
])(
  "say nothing about an inactive session without work whose round is $outcome",
  /** Only an active session can go on with an open round. */
  function ignoreSilentStray({ outcome }) {
    const stray: WorkHistory = {
      ...quietStray,
      rounds: [
        {
          prompt: "msg_c1",
          outcome,
        },
      ],
    };

    const reports = workReports(
      snapshot({
        below: besideChild,
        strays: new Map([["ses_c", stray]]),
      }),
    );

    expectFacts(reports, workReports(snapshot({})));
  },
);

const foregroundStart: StartedWork = {
  key: "msg_2/call_2",
  kind: "command",
  native: "sh_a",
  foreground: true,
};

/** A parent that was interrupted while it waited for its command, so no result exists. */
const interruptedParent: WorkHistory = {
  ...quietParent,
  rounds: [
    {
      prompt: "msg_1",
      outcome: "interrupted",
    },
  ],
  rests: 1,
  started: [foregroundStart],
  results: [],
};

test(
  "end an interrupted turn once its foreground command is gone",
  /** The control expects a result, so the same kill does not settle its turn. */
  function followForegroundCommand() {
    const running: Partial<WorkSnapshot> = {
      histories: historiesOf(interruptedParent),
      commands: commandsOf(stillRunning),
    };

    const killed: Partial<WorkSnapshot> = {
      histories: historiesOf(interruptedParent),
      commands: commandsOf({
        status: "killed",
      }),
    };

    const background: Partial<WorkSnapshot> = {
      ...killed,
      histories: historiesOf({
        ...interruptedParent,
        started: [commandStart],
      }),
    };

    expectFacts(
      {
        units: workUnits(snapshot(running)),
        turn: turnReport(running),
        command: reportOf(workReports(snapshot(running)), "msg_2/call_2"),
        ended: decide(killed),
        control: turnReport(background),
      },
      {
        units: [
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
            needs: "nothing",
            native: {
              shell: "sh_a",
              session: "ses_parent",
            },
          },
        ],
        turn: runningTurn,
        command: {
          key: "msg_2/call_2",
          outcome: "pending",
          process: "running",
        },
        ended: {
          decision: "advance",
          result: "cancelled",
          check: "none",
        },
        control: unprovenTurn,
      },
    );
  },
);

test(
  "accept an end of a command that was saved earlier",
  /** A forgotten command with a cancelled result is over only if its end is already known. */
  function trustSavedEnd() {
    const restarted: Partial<WorkSnapshot> = {
      histories: historiesOf(parentWithCancelledResult),
      commands: commandsOf(forgotten),
    };

    expectFacts(
      {
        saved: turnReport({
          ...restarted,
          ended: new Set(["msg_2/call_2"]),
        }),
        unsaved: turnReport(restarted),
      },
      {
        saved: succeededTurn,
        unsaved: runningTurn,
      },
    );
  },
);

const savedChild: NewWork = {
  key: "msg_2/call_1",
  kind: "child",
  needs: "outcome",
  native: {
    session: "ses_a",
    parent: "ses_parent",
  },
};

const savedCommand: NewWork = {
  key: "msg_2/call_2",
  kind: "command",
  needs: "check",
  native: {
    shell: "sh_a",
    session: "ses_parent",
  },
};

const savedChildCommand: NewWork = {
  key: "msg_a2/call_1",
  kind: "command",
  needs: "check",
  native: {
    shell: "sh_b",
    session: "ses_a",
  },
};

/** A command of a session that only a child of the prompted session started. */
const savedGrandchildCommand: NewWork = {
  key: "msg_b2/call_1",
  kind: "command",
  needs: "check",
  native: {
    shell: "sh_d",
    session: "ses_b",
  },
};

/** Report a saved unit whose work still runs. */
function savedRunning({ key }: NewWork): WorkObservation {
  return {
    key,
    outcome: "pending",
    process: "running",
  };
}

/** Report a saved unit whose work ended well. */
function savedSuccess({ key }: NewWork): WorkObservation {
  return {
    key,
    outcome: "succeeded",
    check: "passed",
    process: "exited",
  };
}

/** Report a saved unit whose end nothing proves. */
function savedUnproven({ key }: NewWork): WorkObservation {
  return {
    key,
    outcome: "unknown",
    process: "unverifiable",
  };
}

/** Pair the key of a unit with its identities at the host. */
function identityByKey({ key, native }: NewWork): [string, NewWork["native"]] {
  return [key, native];
}

/** Describe what the store returns about these units and their reports. */
function savedWork(units: readonly NewWork[], observations: readonly WorkObservation[]): SavedWork {
  return {
    attemptId: target.attemptId,
    record: {
      units: units.map(enrollByHand),
      observations,
      cancelled: false,
    },
    native: new Map(units.map(identityByKey)),
  };
}

/** One saved record and whether it alone proves the end of its attempt. */
type SavedEndRow = {
  /** Name what the record holds. */
  readonly record: string;

  /** Hold the enrolled units with their identities. */
  readonly units: readonly NewWork[];

  /** Hold the saved reports. */
  readonly observations: readonly WorkObservation[];

  /** Write the expected judgement. */
  readonly ended: boolean;
};

const ownUnits: readonly NewWork[] = [turnUnit("ses_parent"), savedChild, savedCommand];

const ownEnds: readonly WorkObservation[] = [
  succeededTurn,
  savedSuccess(savedChild),
  savedSuccess(savedCommand),
];

test.each<SavedEndRow>([
  {
    record: "a running command of another session",
    units: [...ownUnits, strayUnit],
    observations: [...ownEnds, savedRunning(strayUnit)],
    ended: true,
  },
  {
    record: "an unproven command of another session",
    units: [...ownUnits, strayUnit],
    observations: [...ownEnds, savedUnproven(strayUnit)],
    ended: true,
  },
  {
    record: "a running command of a grandchild",
    units: [...ownUnits, savedGrandchildCommand],
    observations: [...ownEnds, savedRunning(savedGrandchildCommand)],
    ended: true,
  },
  {
    record: "a running command of the prompted session",
    units: [turnUnit("ses_parent"), savedCommand, strayUnit],
    observations: [succeededTurn, savedRunning(savedCommand), savedSuccess(strayUnit)],
    ended: false,
  },
  {
    record: "a running command of an enrolled child",
    units: [turnUnit("ses_parent"), savedChild, savedChildCommand],
    observations: [succeededTurn, savedSuccess(savedChild), savedRunning(savedChildCommand)],
    ended: false,
  },
  {
    record: "an open turn and an ended command of another session",
    units: [turnUnit("ses_parent"), strayUnit],
    observations: [runningTurn, savedSuccess(strayUnit)],
    ended: false,
  },
  {
    record: "a command of the prompted session without any report",
    units: [turnUnit("ses_parent"), savedCommand],
    observations: [succeededTurn],
    ended: false,
  },
  {
    record: "no unit",
    units: [],
    observations: [],
    ended: false,
  },
])(
  "judge the saved end as $ended with $record",
  /** Only a command of another session is left out of the judgement. */
  function judgeSavedEnd({ units, observations, ended }) {
    expectFacts(provesEnd(savedWork(units, observations)), ended);
  },
);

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

/** Write the prompt that Tessera sent to the parent. */
function prompt(id: string) {
  return {
    id,
    type: "user",
    text: "GO",
    metadata: {
      execution: "EXEC-one",
      attempt: "ATTEMPT-a",
      operation: "OP-one",
    },
  };
}

/** Write the prompt that the parent sent to its child. */
function task(id: string) {
  return {
    id,
    type: "user",
    text: "work",
  };
}

/** Write a reply with the given tool calls. */
function reply(id: string, ...calls: readonly object[]) {
  return {
    id,
    type: "assistant",
    content: calls,
  };
}

/** Write a completed tool call with the given metadata. */
function toolCall(id: string, name: string, metadata: object) {
  return {
    type: "tool",
    id,
    name,
    state: {
      status: "completed",
      input: {},
      content: [],
      metadata,
    },
  };
}

/** Write a call which started a round of a child. */
function childCall(id: string, child = "ses_a") {
  return toolCall(id, "subagent", {
    sessionID: child,
    status: "running",
  });
}

/** Write a call which started a command in the background. */
function commandCall(id: string, shell: string) {
  return toolCall(id, "shell", {
    status: "running",
    shellID: shell,
    pid: 26567,
  });
}

/** Write a command call which still runs. It has not named its shell yet. */
function openCall(id: string) {
  return {
    type: "tool",
    id,
    name: "shell",
    state: {
      status: "running",
      input: {},
    },
  };
}

/** Write a command call which an interrupt ended after its command had got a shell. */
function interruptedCall(id: string, shell: string) {
  return {
    type: "tool",
    id,
    name: "shell",
    state: {
      status: "error",
      input: {},
      metadata: {
        shellID: shell,
      },
    },
  };
}

/** Write an entry which says that a session came to rest. */
function rest(id: string) {
  return {
    id,
    type: "idle",
    outcome: "succeeded",
  };
}

/** Write the result of one round of a child. */
function childReturn(id: string, child = "ses_a") {
  return {
    id,
    type: "synthetic",
    text: "<background-result>",
    metadata: {
      source: "subagent",
      childID: child,
      agent: "General",
      state: "completed",
    },
  };
}

/** Write the result of a command. */
function commandReturn(id: string, shell: string, exit: number, state = "completed") {
  return {
    id,
    type: "synthetic",
    text: "<background-result>",
    metadata: {
      source: "shell",
      shellID: shell,
      jobID: shell,
      state,
      exit,
    },
  };
}

/** What the service answers during one observation. */
type Scene = {
  /** Supply the messages of the parent. */
  readonly parent: readonly object[];

  /** Supply the messages of the child. */
  readonly child: readonly object[];

  /** Supply what the service knows about commands. It has forgotten every other one. */
  readonly commands: ReadonlyMap<string, CommandReport>;

  /** List the running jobs. */
  readonly jobs: readonly RunningJob[];

  /** Hold the IDs of the active sessions. */
  readonly active: ReadonlySet<string>;

  /** Hold the entries that wait in each inbox. An unlisted inbox is empty. */
  readonly inboxes?: ReadonlyMap<string, readonly object[]>;

  /** Place each session below the parent. Without it the child is directly below. */
  readonly below?: ReadonlyMap<string, string>;

  /** Supply the messages of further sessions. An unlisted one has none. */
  readonly further?: ReadonlyMap<string, readonly object[]>;
};

const parentStarted = [
  prompt("msg_1"),
  reply("msg_2", childCall("call_1"), commandCall("call_2", "sh_a")),
  rest("msg_3"),
];

const childWorking = [task("msg_a1"), reply("msg_a2")];

const childRested = [...childWorking, rest("msg_a3")];

const childJob: RunningJob = {
  id: "ses_a",
  session: "ses_parent",
  native: "ses_a",
};

const commandJob: RunningJob = {
  id: "sh_a",
  session: "ses_parent",
  native: "sh_a",
};

const startedScene: Scene = {
  parent: parentStarted,
  child: childWorking,
  commands: new Map([["sh_a", stillRunning]]),
  jobs: [childJob, commandJob],
  active: new Set(["ses_a"]),
};

/** Describe the service after the child and the command ended and returned their results. */
function finishedScene(
  answer: CommandReport,
  exit: number,
  state: WorkResult["state"] = "completed",
): Scene {
  return {
    parent: [
      ...parentStarted,
      childReturn("msg_4"),
      commandReturn("msg_7", "sh_a", exit, state),
      reply("msg_8"),
      rest("msg_9"),
    ],
    child: childRested,
    commands: new Map([["sh_a", answer]]),
    jobs: [],
    active: new Set<string>(),
  };
}

/** Stand in for the service. Its answers can be replaced, and it records the reads. */
function fakeService(first: Scene) {
  let scene = first;

  const calls: string[] = [];

  /** Replace the answers for the next reads. */
  function show(next: Scene) {
    scene = next;
  }

  /** Return the messages of the parent, of the child or of a further session. */
  function messagesOf(session: string): readonly unknown[] {
    switch (session) {
      case "ses_parent":
        return scene.parent;

      case "ses_a":
        return scene.child;

      default:
        return scene.further?.get(session) ?? [];
    }
  }

  /** Answer with the messages of one session. */
  function history(session: string) {
    return Effect.sync(
      /** Record the read of a history. */
      function readHistory() {
        calls.push(`history ${session}`);

        return messagesOf(session);
      },
    );
  }

  /** Answer with the entries that wait in the inbox of a session. */
  function inbox(session: string) {
    return Effect.sync(
      /** Record the read of an inbox. */
      function readInbox(): readonly unknown[] {
        calls.push(`inbox ${session}`);

        return scene.inboxes?.get(session) ?? [];
      },
    );
  }

  /** Answer with what the service knows about one shell. */
  function command(shell: string) {
    return Effect.sync(
      /** Record the read of a command. */
      function readCommand() {
        calls.push(`command ${shell}`);

        return scene.commands.get(shell) ?? forgotten;
      },
    );
  }

  /** Answer with the running jobs. */
  function jobs(session: string) {
    return Effect.sync(
      /** Record the read of the jobs. */
      function readJobs() {
        calls.push(`jobs ${session}`);

        return scene.jobs;
      },
    );
  }

  /** Answer with the sessions below a session. */
  function descendants(session: string) {
    return Effect.sync(
      /** Record the read of the descendants. */
      function readDescendants() {
        calls.push(`descendants ${session}`);

        return scene.below ?? directlyBelow;
      },
    );
  }

  const reader: WorkReader = {
    history,
    inbox,
    command,
    jobs,
    descendants,
    active: Effect.sync(
      /** Record the read of the activity. */
      function readActive() {
        calls.push("active");

        return scene.active;
      },
    ),
  };

  return {
    reader,
    calls,
    show,
  };
}

/** What the service says about the whole session of the parent. */
type ReportedSession = {
  /** Hold the outcome of the session, which the service can also leave out. */
  readonly outcome: unknown;
};

/** Report the outcome with which the history of the parent ends. */
function endOf(parent: readonly object[]): ReportedSession {
  return {
    outcome: finalRest(parent)?.outcome,
  };
}

/** Check the messages of a history as the adapter does, which refuses an unreadable one. */
function checkedHistory(messages: readonly unknown[]): Effect.Effect<WorkHistory, RuntimeFailure> {
  const history = workHistory(messages);

  return history === undefined ? Effect.fail(uncertain) : Effect.succeed(history);
}

/** Read the history of the parent once more, as the adapter does for an attempt that could end. */
function latestHistoryOf(reader: WorkReader) {
  return Effect.flatMap(reader.history("ses_parent"), checkedHistory);
}

/** Observe the attempt once through a new store. */
function observeAttempt(reader: WorkReader, parent: readonly object[], reported = endOf(parent)) {
  return Effect.gen(
    /** Check the history of the parent as the caller of the observation does. */
    function* observeOnce() {
      const sql = yield* SqlClient.SqlClient;

      const history = workHistory(parent);

      if (history === undefined) {
        return yield* Effect.die(new Error("The history of the parent is unreadable."));
      }

      return yield* observeWork(reader, workStore(sql), {
        target,
        session: "ses_parent",
        history,
        messages: parent,
        outcome: reported.outcome,
        latestHistory: latestHistoryOf(reader),
      });
    },
  );
}

/** Return what the attempt may do next. */
function decisionOf({ decision }: ObservedAttempt) {
  return decision;
}

/** Observe the attempt once and keep only the decision. */
function observeWith(reader: WorkReader, parent: readonly object[], reported?: ReportedSession) {
  return Effect.map(observeAttempt(reader, parent, reported), decisionOf);
}

/** Write the decision that holds an attempt until the end of the named work is confirmed. */
function unconfirmed(key: string) {
  return {
    decision: "block",
    key,
    reason: "exit-unproven",
    next: "confirm-exit",
  };
}

/** Return the running jobs and the active sessions of the returned snapshot. */
function activityOf({ snapshot: observed }: ObservedAttempt) {
  return {
    jobs: observed.jobs,
    active: observed.active,
  };
}

/** List the enrolled units of one entry. */
function unitsOf(entry: SavedWork) {
  return entry.record.units;
}

/** Name an enrolled unit. */
function keyOf(unit: WorkUnit) {
  return unit.key;
}

/** List the keys of all saved units. */
function savedKeys(saved: readonly SavedWork[]) {
  return saved.flatMap(unitsOf).map(keyOf);
}

/** Read the keys of the units that are saved for the execution. */
function readSavedKeys() {
  return Effect.gen(
    /** Read through a store that has written nothing. */
    function* readKeys() {
      const sql = yield* SqlClient.SqlClient;

      return savedKeys(yield* workStore(sql).read(target));
    },
  );
}

/** List the saved reports of one entry. */
function reportsOf(entry: SavedWork) {
  return entry.record.observations;
}

/** Tell whether a report proves an end. */
function provesExit({ process }: WorkObservation) {
  return process === "exited";
}

/** Name the unit of a report. */
function reportKey({ key }: WorkObservation) {
  return key;
}

/** Name each unit whose end a saved report proves. */
function provenKeys(saved: readonly SavedWork[]) {
  return saved.flatMap(reportsOf).filter(provesExit).map(reportKey);
}

/** Read which starts of the parent have a saved end, and what the store says about the attempt. */
function readProof() {
  return Effect.gen(
    /** Read through a store that has written nothing. */
    function* readSavedProof() {
      const sql = yield* SqlClient.SqlClient;

      const store = workStore(sql);

      const proven = provenKeys(yield* store.read(target));

      return {
        child: proven.includes(childStart.key),
        command: proven.includes(commandStart.key),
        ended: yield* hasSavedEnd(store, target),
      };
    },
  );
}

/** Answer with the value of a call, or with the reason of its failure. */
function answerOf<Services>(call: Effect.Effect<WorkDecision, RuntimeFailure, Services>) {
  /** Name the failure by its stable reason. */
  function reasonOf(failure: RuntimeFailure) {
    return failure.reason;
  }

  /** Keep a decision as it is. */
  function keepDecision(decision: WorkDecision) {
    return decision;
  }

  return Effect.match(call, {
    onFailure: reasonOf,
    onSuccess: keepDecision,
  });
}

/** Write one background call for each of the numbered commands. */
function commandCalls(count: number) {
  /** Write the call with this position. */
  function callAt(_value: unknown, index: number) {
    return commandCall(`call_${index + 1}`, `sh_${index + 1}`);
  }

  return Array.from(
    {
      length: count,
    },
    callAt,
  );
}

/** Write one result for each of the numbered commands. */
function commandReturns(count: number) {
  /** Write the result with this position. */
  function returnAt(_value: unknown, index: number) {
    return commandReturn(`msg_r${index + 1}`, `sh_${index + 1}`, 0);
  }

  return Array.from(
    {
      length: count,
    },
    returnAt,
  );
}

/** Answer for each of the numbered commands that it left with exit code 0. */
function cleanExits(count: number) {
  /** Pair the shell with this position with its answer. */
  function exitAt(_value: unknown, index: number): [string, CommandReport] {
    return [`sh_${index + 1}`, cleanExit];
  }

  return new Map(
    Array.from(
      {
        length: count,
      },
      exitAt,
    ),
  );
}

/** Describe a parent whose commands all ended and returned their results. */
function manyCommandsScene(count: number): Scene {
  return {
    parent: [
      prompt("msg_1"),
      reply("msg_2", ...commandCalls(count)),
      rest("msg_3"),
      ...commandReturns(count),
      reply("msg_4"),
      rest("msg_5"),
    ],
    child: [],
    commands: cleanExits(count),
    jobs: [],
    active: new Set<string>(),
  };
}

const childWithCommandScene: Scene = {
  parent: [
    ...parentStarted,
    childReturn("msg_4"),
    childReturn("msg_5"),
    commandReturn("msg_7", "sh_a", 0),
    reply("msg_8"),
    rest("msg_9"),
  ],
  child: [
    task("msg_a1"),
    reply("msg_a2", commandCall("call_1", "sh_b")),
    rest("msg_a3"),
    commandReturn("msg_a4", "sh_b", 0),
    reply("msg_a5"),
    rest("msg_a6"),
  ],
  commands: commandsOf(cleanExit),
  jobs: [],
  active: new Set<string>(),
};

const unavailable = new RuntimeFailure({
  reason: "Unavailable",
});

/** Fail like a service that cannot be reached. */
function failRead() {
  return Effect.fail(unavailable);
}

/** Answer with a message that no reader understands. */
function answerUnreadable() {
  return Effect.succeed([
    {
      id: "msg_a1",
      type: "mystery",
    },
  ]);
}

/** Lose the histories of the children. */
function loseHistory(reader: WorkReader): WorkReader {
  return {
    ...reader,
    history: failRead,
  };
}

/** Damage the histories of the children. */
function damageHistory(reader: WorkReader): WorkReader {
  return {
    ...reader,
    history: answerUnreadable,
  };
}

/** Lose the commands. */
function loseCommands(reader: WorkReader): WorkReader {
  return {
    ...reader,
    command: failRead,
  };
}

/** Lose the running jobs. */
function loseJobs(reader: WorkReader): WorkReader {
  return {
    ...reader,
    jobs: failRead,
  };
}

/** Lose the activity. */
function loseActivity(reader: WorkReader): WorkReader {
  return {
    ...reader,
    active: Effect.fail(unavailable),
  };
}

/** Answer with a message that somebody else put into the inbox. */
function answerUserEntry() {
  return Effect.succeed([
    {
      id: "msg_11",
      sessionID: "ses_parent",
      time: {
        created: 1798106309300,
      },
      type: "user",
      delivery: "steer",
      payload: {
        text: "continue",
      },
    },
  ]);
}

/** Lose the sessions below the parent. */
function loseDescendants(reader: WorkReader): WorkReader {
  return {
    ...reader,
    descendants: failRead,
  };
}

/** Put a message of a user into the place of the result. */
function garbleInbox(reader: WorkReader): WorkReader {
  return {
    ...reader,
    inbox: answerUserEntry,
  };
}

/** Lose the inboxes. */
function loseInbox(reader: WorkReader): WorkReader {
  return {
    ...reader,
    inbox: failRead,
  };
}

const denied = new RuntimeFailure({
  reason: "Denied",
});

/** Fail like a service that refuses the access. */
function failDenied() {
  return Effect.fail(denied);
}

/** Refuse the access to the inboxes. */
function denyInbox(reader: WorkReader): WorkReader {
  return {
    ...reader,
    inbox: failDenied,
  };
}

/** Refuse the access to the sessions below the parent. */
function denyDescendants(reader: WorkReader): WorkReader {
  return {
    ...reader,
    descendants: failDenied,
  };
}

/** Write an entry which says that a session came to rest, with its outcome and time. */
function endedRest(id: string, outcome: string) {
  return {
    ...rest(id),
    outcome,
    time: {
      created: 1798106309377,
    },
  };
}

/** Write an inbox entry with the result of a cancelled command. */
function waitingResult(shell: string, created: number) {
  return {
    id: "msg_9",
    sessionID: "ses_parent",
    time: {
      created,
    },
    type: "synthetic",
    delivery: "steer",
    payload: {
      text: "<background-result>",
      metadata: {
        source: "shell",
        shellID: shell,
        jobID: shell,
        state: "cancelled",
        truncated: false,
      },
    },
  };
}

/** Describe a parent that was interrupted and whose command was killed. */
function interruptedParentScene(inbox: readonly object[]): Scene {
  return {
    parent: [
      prompt("msg_1"),
      reply("msg_2", commandCall("call_1", "sh_a")),
      endedRest("msg_3", "interrupted"),
    ],
    child: [],
    commands: new Map<string, CommandReport>([
      [
        "sh_a",
        {
          status: "killed",
        },
      ],
    ]),
    jobs: [],
    active: new Set<string>(),
    inboxes: new Map([["ses_parent", inbox]]),
  };
}

/** Describe a child that was interrupted and whose own command was killed. */
function interruptedChildScene(inbox: readonly object[]): Scene {
  return {
    parent: [
      prompt("msg_1"),
      reply("msg_2", childCall("call_1")),
      rest("msg_3"),
      childReturn("msg_4"),
      reply("msg_5"),
      rest("msg_6"),
    ],
    child: [
      task("msg_a1"),
      reply("msg_a2", commandCall("call_1", "sh_b")),
      endedRest("msg_a3", "interrupted"),
    ],
    commands: new Map<string, CommandReport>([
      [
        "sh_b",
        {
          status: "killed",
        },
      ],
    ]),
    jobs: [],
    active: new Set<string>(),
    inboxes: new Map([["ses_a", inbox]]),
  };
}

/** The decision when the interrupted session and its killed command are accounted for. */
const cancelledAdvance = {
  decision: "advance",
  result: "cancelled",
  check: "inconclusive",
};

/** Describe the parent and the messages of its child, both with one command. */
function twoCommandScene(parentOutcome: string, child: readonly object[]): Scene {
  return {
    ...childWithCommandScene,
    parent: [
      ...parentStarted,
      childReturn("msg_4"),
      childReturn("msg_5"),
      commandReturn("msg_7", "sh_a", 0),
      reply("msg_8"),
      endedRest("msg_9", parentOutcome),
    ],
    child,
  };
}

/** Write a child that ran its command and came to rest twice with the same outcome. */
function childRestedAs(outcome: string) {
  return [
    task("msg_a1"),
    reply("msg_a2", commandCall("call_1", "sh_b")),
    endedRest("msg_a3", outcome),
    commandReturn("msg_a4", "sh_b", 0),
    reply("msg_a5"),
    endedRest("msg_a6", outcome),
  ];
}

/** The messages of a session without a start which began a command and came to rest. */
const strayMessages = [
  task("msg_c1"),
  reply("msg_c2", commandCall("call_1", "sh_c")),
  rest("msg_c3"),
];

/** Continue these messages with the result of the command. */
function strayReturned(exit: number, state = "completed") {
  return [
    ...strayMessages,
    commandReturn("msg_c4", "sh_c", exit, state),
    reply("msg_c5"),
    rest("msg_c6"),
  ];
}

/** Add the session without a start to a finished attempt. An absent answer is forgotten. */
function strayScene(messages: readonly object[], answer: CommandReport = forgotten): Scene {
  return {
    ...finishedScene(cleanExit, 0),
    below: besideChild,
    further: new Map([["ses_c", messages]]),
    commands: new Map([
      ["sh_a", cleanExit],
      ["sh_c", answer],
    ]),
  };
}

/** Add two sessions without a start, of which the first was interrupted and rests. */
function twoStrays(second: readonly object[]): Scene {
  return {
    ...strayScene([]),
    below: new Map([...besideChild, ["ses_d", "ses_parent"]]),
    further: new Map([
      ["ses_c", [task("msg_c1"), endedRest("msg_c2", "interrupted")]],
      ["ses_d", second],
    ]),
  };
}

/** One history of a session without a start that lacks its end. */
type UnendedRow = {
  /** Name the last entry of the history. */
  readonly last: string;

  /** Write the entries of the session. */
  readonly messages: readonly object[];
};

/** The histories which can be read between an interrupt and the rest that it leads to. */
const unendedStrays: readonly UnendedRow[] = [
  {
    last: "its prompt",
    messages: [task("msg_c1")],
  },
  {
    last: "a call that still runs",
    messages: [task("msg_c1"), reply("msg_c2", openCall("call_1"))],
  },
  {
    last: "a finished answer",
    messages: [task("msg_c1"), reply("msg_c2")],
  },
  {
    last: "an answer after an earlier rest",
    messages: [task("msg_c1"), reply("msg_c2"), rest("msg_c3"), reply("msg_c4")],
  },
];

/** A running parent that has not yet named the session below it, whose command runs. */
const unnamedChildScene: Scene = {
  parent: [prompt("msg_1")],
  child: [task("msg_a1"), reply("msg_a2", commandCall("call_1", "sh_b")), rest("msg_a3")],
  commands: new Map([["sh_b", stillRunning]]),
  jobs: [],
  active: new Set(["ses_parent"]),
};

/** The same attempt after all work ended, with a command of the child that exited with 1. */
const namedChildScene: Scene = {
  parent: [
    prompt("msg_1"),
    reply("msg_2", childCall("call_1")),
    rest("msg_3"),
    childReturn("msg_4"),
    childReturn("msg_5"),
    reply("msg_6"),
    rest("msg_7"),
  ],
  child: [
    ...unnamedChildScene.child,
    commandReturn("msg_a4", "sh_b", 1),
    reply("msg_a5"),
    rest("msg_a6"),
  ],
  commands: new Map<string, CommandReport>([
    [
      "sh_b",
      {
        status: "exited",
        exit: 1,
      },
    ],
  ]),
  jobs: [],
  active: new Set<string>(),
};

/** Damage the history of the session without a start and no other one. */
function damageStray(reader: WorkReader): WorkReader {
  /** Answer with an unreadable message for this session only. */
  function history(session: string) {
    return session === "ses_c" ? answerUnreadable() : reader.history(session);
  }

  return {
    ...reader,
    history,
  };
}

/** What one read of a history answers. */
type HistoryRead = ReturnType<WorkReader["history"]>;

/** What the reader answers to the reads of the history of one session. */
type ChangingReads = {
  /** Answer the first read through the reader. */
  readonly first: HistoryRead;

  /** Answer every later read. */
  readonly later: HistoryRead;
};

/**
 * Let the history of one session change after the reader has answered for it once. The caller reads
 * the prompted session first by itself, so for it the first answer here is already the second read.
 */
function changeSession(
  reader: WorkReader,
  changed: string,
  { first, later }: ChangingReads,
): WorkReader {
  let next = first;

  /** Take the answer of this read and move on to the later one. */
  function takeAnswer() {
    const answer = next;

    next = later;

    return answer;
  }

  /** Answer for this session in turn and for every other one as before. */
  function history(session: string) {
    return session === changed ? Effect.suspend(takeAnswer) : reader.history(session);
  }

  return {
    ...reader,
    history,
  };
}

/** Change the history of one session after its first read. */
function changingSession(changed: string, reads: ChangingReads) {
  /** Put the change in front of the given reader. */
  return function changeHistory(reader: WorkReader) {
    return changeSession(reader, changed, reads);
  };
}

/** What the reader answers to one read of the sessions below the parent. */
type TreeRead = ReturnType<WorkReader["descendants"]>;

/** Answer the reads of the sessions below the parent as given after the first one. */
function changeTree(reader: WorkReader, later: TreeRead): WorkReader {
  let reads = 0;

  /** Pass every read on to the reader, so that it records them all. */
  function descendants(session: string) {
    reads += 1;

    const recorded = reader.descendants(session);

    return reads === 1 ? recorded : Effect.andThen(recorded, later);
  }

  return {
    ...reader,
    descendants,
  };
}

/** Change the sessions below the parent after their first read. */
function changingTree(later: TreeRead) {
  /** Put the change in front of the given reader. */
  return function changeDescendants(reader: WorkReader) {
    return changeTree(reader, later);
  };
}

/** The messages of a session without a start which came to rest and began nothing. */
const restedStray = [task("msg_c1"), reply("msg_c2"), rest("msg_c3")];

/** A session without a start whose history grows between two reads. */
type GrowingStrayRow = {
  /** Name what the second read adds. */
  readonly added: string;

  /** Write the entries of the first read. */
  readonly first: readonly object[];

  /** Write the entries of every later read. */
  readonly later: readonly object[];

  /** Write the decision of the next observation, whose reads agree. */
  readonly next: object;
};

/** The histories that change while the other parts of an observation are read. */
const growingStrays: readonly GrowingStrayRow[] = [
  {
    added: "a prompt with a call that still runs",
    first: restedStray,
    later: [...restedStray, task("msg_c4"), reply("msg_c5", openCall("call_1"))],
    next: unconfirmed("ses_c"),
  },
  {
    added: "its first entries with a call that still runs",
    first: [],
    later: [task("msg_c1"), reply("msg_c2", openCall("call_1"))],
    next: unconfirmed("ses_c"),
  },
  {
    added: "a round that has already ended",
    first: restedStray,
    later: [...restedStray, task("msg_c4"), reply("msg_c5"), rest("msg_c6")],
    next: passedAdvance,
  },
];

/** A session with a start whose history grows between its two reads. */
type GrowingSessionRow = {
  /** Identify the session. */
  readonly session: string;

  /** Name what the second read adds. */
  readonly added: string;

  /** Answer the reads of this session through the reader. */
  readonly reads: ChangingReads;

  /** Supply the messages of the parent in the next observation. */
  readonly nextParent: readonly object[];

  /** Write the decision of the next observation, whose reads agree. */
  readonly next: object;
};

/** A prompt of another client with a call that an interrupt left without an end. */
const interruptedPrompt = [
  task("msg_10"),
  reply("msg_11", openCall("call_9")),
  endedRest("msg_12", "interrupted"),
];

/** A prompt of another client whose round has already ended well. */
const answeredPrompt = [task("msg_10"), reply("msg_11"), rest("msg_12")];

/** The same two prompts as the child would hold them. */
const interruptedChildPrompt = [
  task("msg_a4"),
  reply("msg_a5", openCall("call_1")),
  endedRest("msg_a6", "interrupted"),
];

const answeredChildPrompt = [task("msg_a4"), reply("msg_a5"), rest("msg_a6")];

/** Let the second read of the parent add these entries to its finished history. */
function grownParent(added: string, entries: readonly object[]): GrowingSessionRow {
  const finished = finishedScene(cleanExit, 0).parent;

  const grown = [...finished, ...entries];

  return {
    session: "ses_parent",
    added,
    reads: {
      first: Effect.succeed(grown),
      later: Effect.succeed(grown),
    },
    nextParent: grown,
    next: passedAdvance,
  };
}

/** Let the second read of the child add these entries. The parent never started this round. */
function grownChild(added: string, entries: readonly object[]): GrowingSessionRow {
  return {
    session: "ses_a",
    added,
    reads: {
      first: Effect.succeed(childRested),
      later: Effect.succeed([...childRested, ...entries]),
    },
    nextParent: finishedScene(cleanExit, 0).parent,
    next: unassociated("msg_a4"),
  };
}

/** The sessions with a start that go on while the other parts of an observation are read. */
const growingSessions: readonly GrowingSessionRow[] = [
  grownParent("a prompt, a call without an end and an interrupt", interruptedPrompt),
  grownParent("a round that has already ended", answeredPrompt),
  grownChild("a prompt, a call without an end and an interrupt", interruptedChildPrompt),
  grownChild("a round that has already ended", answeredChildPrompt),
];

/** Save a cancellation of the attempt. */
function cancelAttempt() {
  return Effect.gen(
    /** Write through a store of its own, as another client would. */
    function* saveCancellation() {
      const sql = yield* SqlClient.SqlClient;

      return yield* workStore(sql).cancel(target, {
        confirmAccess: Effect.void,
        hasEnded: provesEnd,
      });
    },
  );
}

/** Return the saved cancellation and the decision of an observation. */
function cancellationOf({ cancelled, decision }: ObservedAttempt) {
  return {
    cancelled,
    decision,
  };
}

/** A child that goes on after an interrupted rest, so that only its last message counts. */
const childWorkingAgain: Scene = {
  ...twoCommandScene("succeeded", [
    task("msg_a1"),
    reply("msg_a2", commandCall("call_1", "sh_b")),
    endedRest("msg_a3", "interrupted"),
    commandReturn("msg_a4", "sh_b", 0),
    reply("msg_a5"),
  ]),
  active: new Set(["ses_a"]),
};

postgresSuite(
  "observation of the work of OpenCode",
  /** Saved ends and units decide together with what the service says now. */
  function observeSavedWork({ database }: DatabaseFixture) {
    /** Give one test the execution and the tables it needs. */
    async function prepare() {
      await database().runPromise(migrate);

      await database().runPromise(start);

      await database().runPromise(migrateOperations);
    }

    /** Show one scene to the attempt and observe it through a new store. */
    function observe(
      service: ReturnType<typeof fakeService>,
      scene: Scene,
      reported?: ReportedSession,
    ) {
      service.show(scene);

      return database().runPromise(observeWith(service.reader, scene.parent, reported));
    }

    test.each([
      {
        exit: 3,
        check: "failed",
        stage: {
          state: "failed",
        },
      },
      {
        exit: 0,
        check: "passed",
        stage: {
          state: "completed",
          reference: "completion-one",
        },
      },
    ])(
      "advance an idle parent only after all work, with a command that exits $exit",
      /** The parent rests several times before its last result arrives. */
      async function followIdleParent({ exit, check, stage }) {
        await prepare();

        const answer: CommandReport = {
          status: "exited",
          exit,
        };

        const parentWithChild = [
          ...parentStarted,
          childReturn("msg_4"),
          reply("msg_5"),
          rest("msg_6"),
        ];

        const undelivered: Scene = {
          parent: parentWithChild,
          child: childRested,
          commands: new Map([["sh_a", answer]]),
          jobs: [],
          active: new Set<string>(),
        };

        const secondRound: Scene = {
          parent: [
            ...parentWithChild,
            commandReturn("msg_7", "sh_a", exit),
            reply("msg_8", childCall("call_3")),
            rest("msg_9"),
          ],
          child: [...childRested, task("msg_a4"), reply("msg_a5")],
          commands: new Map([["sh_a", answer]]),
          jobs: [childJob],
          active: new Set(["ses_a"]),
        };

        const finished: Scene = {
          parent: [...secondRound.parent, childReturn("msg_10"), reply("msg_11"), rest("msg_12")],
          child: [...secondRound.child, rest("msg_a6")],
          commands: new Map([["sh_a", answer]]),
          jobs: [],
          active: new Set<string>(),
        };

        const service = fakeService(startedScene);

        const first = await observe(service, startedScene);

        const second = await observe(service, undelivered);

        const third = await observe(service, secondRound);

        const fourth = await observe(service, finished);

        const endedKeys = await database().runPromise(readSavedKeys());

        const repeated = await observe(service, finished);

        const repeatedKeys = await database().runPromise(readSavedKeys());

        const keys = ["ses_parent", "msg_2/call_1", "msg_2/call_2", "msg_8/call_3"];

        const advance = {
          decision: "advance",
          result: "completed",
          check,
        };

        expectFacts(
          {
            decisions: [first, second, third, fourth, repeated],
            stage: stageObservation(fourth, "completion-one"),
            endedKeys,
            repeatedKeys,
          },
          {
            decisions: [
              {
                decision: "wait",
                keys: ["ses_parent", "msg_2/call_1", "msg_2/call_2"],
              },
              {
                decision: "block",
                key: "ses_parent",
                reason: "exit-unproven",
                next: "confirm-exit",
              },
              {
                decision: "wait",
                keys: ["ses_parent", "msg_8/call_3"],
              },
              advance,
              advance,
            ],
            stage,
            endedKeys: keys,
            repeatedKeys: keys,
          },
        );
      },
      60000,
    );

    /** What the service shows around a restart and the decision that follows it. */
    type RestartRow = {
      /** Name what was proven before the restart. */
      readonly ends: string;

      /** Show the service before the restart. */
      readonly before: Scene;

      /** Show the service after the restart. */
      readonly after: Scene;

      /** Write the decision after the restart. */
      readonly decision: object;

      /** Tell whether the checkout may be given to other work. */
      readonly released: boolean;
    };

    test.each<RestartRow>([
      {
        ends: "no end was proven",
        before: startedScene,
        after: {
          ...startedScene,
          commands: new Map<string, CommandReport>(),
          jobs: [],
          active: new Set<string>(),
        },
        decision: {
          decision: "block",
          key: "msg_2/call_1",
          reason: "exit-unproven",
          next: "confirm-exit",
        },
        released: false,
      },
      {
        ends: "both ends were proven",
        before: finishedScene(cleanExit, 0),
        after: finishedScene(forgotten, 0),
        decision: passedAdvance,
        released: true,
      },
      {
        ends: "the end of a killed command was proven",
        before: finishedScene(
          {
            status: "killed",
          },
          137,
          "cancelled",
        ),
        after: finishedScene(forgotten, 137, "cancelled"),
        decision: {
          decision: "advance",
          result: "cancelled",
          check: "inconclusive",
        },
        released: true,
      },
    ])(
      "decide after a restart of the service when $ends",
      /** A forgotten command is over only if something proved it, and the answer stays. */
      async function decideAfterRestart({ before, after, decision, released }) {
        await prepare();

        const service = fakeService(before);

        await observe(service, before);

        const first = await observe(service, after);

        const second = await observe(service, after);

        expectFacts(
          {
            first,
            second,
            released: releasesLease(second),
          },
          {
            first: decision,
            second: decision,
            released,
          },
        );
      },
      60000,
    );

    test(
      "block when an older snapshot with running jobs arrives after a newer one",
      /** The saved end stays, but a listed job holds the attempt until the job is gone. */
      async function holdEndAgainstOlderSnapshot() {
        await prepare();

        const finished = finishedScene(cleanExit, 0);

        const service = fakeService(finished);

        const newer = await observe(service, finished);

        const older = await observe(service, startedScene);

        expectFacts(
          {
            newer,
            older,
          },
          {
            newer: passedAdvance,
            older: unconfirmed("ses_a"),
          },
        );
      },
      60000,
    );

    /** One change of a finished scene that shows work after the saved ends. */
    type LaterWorkRow = {
      /** Name the change. */
      readonly change: string;

      /** Change the finished scene. */
      readonly differences: (finished: Scene) => Partial<Scene>;

      /** Hold the outcome that the service reports for the whole session. */
      readonly outcome: unknown;

      /** Name the job or the session that holds the attempt. */
      readonly key: string;
    };

    /** Make the parent active. */
    function activateParent(): Partial<Scene> {
      return {
        active: new Set(["ses_parent"]),
      };
    }

    /** Make the child active. */
    function activateChild(): Partial<Scene> {
      return {
        active: new Set(["ses_a"]),
      };
    }

    /** List the job of a command that a call of the parent explains. */
    function listJob(): Partial<Scene> {
      return {
        jobs: [commandJob],
      };
    }

    /** Put a reply behind the last rest of the parent. */
    function addReply({ parent }: Scene): Partial<Scene> {
      return {
        parent: [...parent, reply("msg_10")],
      };
    }

    /** Put a reply behind the last rest of the child, which another client woke. */
    function wakeChild({ child }: Scene): Partial<Scene> {
      return {
        child: [...child, reply("msg_a4")],
      };
    }

    /** Let the woken child have a session below it whose start its history does not show yet. */
    function addUnnamedSession(finished: Scene): Partial<Scene> {
      return {
        ...wakeChild(finished),
        below: underChild,
        further: new Map([["ses_c", strayMessages]]),
        commands: new Map([
          ["sh_a", cleanExit],
          ["sh_c", stillRunning],
        ]),
      };
    }

    /** Leave the scene as it is, so that only the reported outcome differs. */
    function keepScene(): Partial<Scene> {
      return {};
    }

    test.each<LaterWorkRow>([
      {
        change: "the parent is active",
        differences: activateParent,
        outcome: "succeeded",
        key: "ses_parent",
      },
      {
        change: "the child is active",
        differences: activateChild,
        outcome: "succeeded",
        key: "ses_a",
      },
      {
        change: "a job of a known command is listed",
        differences: listJob,
        outcome: "succeeded",
        key: "sh_a",
      },
      {
        change: "a reply follows the last rest of the parent",
        differences: addReply,
        outcome: "succeeded",
        key: "ses_parent",
      },
      {
        change: "a reply follows the last rest of the child",
        differences: wakeChild,
        outcome: "succeeded",
        key: "ses_a",
      },
      {
        change: "the woken child can still name a session below it",
        differences: addUnnamedSession,
        outcome: "succeeded",
        key: "ses_a",
      },
      {
        change: "the session reports another outcome",
        differences: keepScene,
        outcome: "failed",
        key: "ses_parent",
      },
      {
        change: "the session reports no outcome",
        differences: keepScene,
        outcome: undefined,
        key: "ses_parent",
      },
    ])(
      "hold saved ends while $change",
      /** The finished scene advances before and after, so the one change alone blocks. */
      async function holdLaterWork({ differences, outcome, key }) {
        await prepare();

        const finished = finishedScene(cleanExit, 0);

        const service = fakeService(finished);

        const before = await observe(service, finished);

        const changed = await observe(
          service,
          {
            ...finished,
            ...differences(finished),
          },
          {
            outcome,
          },
        );

        const after = await observe(service, finished);

        expectFacts(
          {
            before,
            changed,
            released: releasesLease(changed),
            after,
          },
          {
            before: passedAdvance,
            changed: unconfirmed(key),
            released: false,
            after: passedAdvance,
          },
        );
      },
      60000,
    );

    test.each([
      {
        count: 32,
        decision: passedAdvance,
      },
      {
        count: 33,
        decision: {
          decision: "block",
          key: "msg_2/call_33",
          reason: "unassociated",
          next: "inspect-host",
        },
      },
    ])(
      "account for at most 32 units beside the turn, with $count commands",
      /** A unit beyond the limit blocks the attempt although its command ended well. */
      async function limitWork({ count, decision }) {
        await prepare();

        const scene = manyCommandsScene(count);

        const observed = await observe(fakeService(scene), scene);

        expectFacts(observed, decision);
      },
      60000,
    );

    test(
      "read the children, the commands, the jobs and then the activity",
      /** Work that begins during the reads cannot make the snapshot look quiet. */
      async function readInOrder() {
        await prepare();

        const service = fakeService(childWithCommandScene);

        const decision = await observe(service, childWithCommandScene);

        expectFacts(
          {
            decision,
            calls: service.calls,
          },
          {
            decision: passedAdvance,
            calls: [
              "descendants ses_parent",
              "history ses_a",
              "command sh_a",
              "command sh_b",
              "jobs ses_parent",
              "active",
              "descendants ses_parent",
              "history ses_parent",
              "history ses_a",
            ],
          },
        );
      },
      60000,
    );

    /** An attempt that cannot advance after its first reads. */
    type HeldAttemptRow = {
      /** Name what holds the attempt. */
      readonly scene: string;

      /** Show the service in the observation whose reads are counted. */
      readonly held: Scene;

      /** Write the decision. */
      readonly decision: object;

      /** List the reads of that observation. */
      readonly calls: readonly string[];
    };

    test.each<HeldAttemptRow>([
      {
        scene: "a command of a session without a start still runs",
        held: strayScene(strayMessages, stillRunning),
        decision: waitingForStray,
        calls: [
          "descendants ses_parent",
          "history ses_a",
          "history ses_c",
          "command sh_a",
          "command sh_c",
          "jobs ses_parent",
          "active",
        ],
      },
      {
        scene: "a listed job holds the saved ends",
        held: {
          ...strayScene(restedStray),
          jobs: [commandJob],
        },
        decision: unconfirmed("sh_a"),
        calls: [
          "descendants ses_parent",
          "history ses_a",
          "history ses_c",
          "command sh_a",
          "jobs ses_parent",
          "active",
        ],
      },
    ])(
      "read every history once while $scene",
      /** The finished attempt comes first, so that the listed job alone can hold its saved ends. */
      async function readHeldAttemptOnce({ held, decision, calls }) {
        await prepare();

        const finished = strayScene(restedStray);

        const service = fakeService(finished);

        await observe(service, finished);

        // Only the reads of the next observation are counted.
        service.calls.length = 0;

        const answer = await observe(service, held);

        expectFacts(
          {
            answer,
            calls: service.calls,
          },
          {
            answer: decision,
            calls,
          },
        );
      },
      60000,
    );

    test.each([
      {
        place: "nowhere below the parent",
        below: new Map<string, string>(),
      },
      {
        place: "below another session",
        below: new Map([["ses_a", "ses_b"]]),
      },
    ])(
      "read nothing of a child that is $place",
      /** The same scene is decided once the child is directly below the parent. */
      async function refuseMisplacedChild({ below }) {
        await prepare();

        const misplaced: Scene = {
          ...childWithCommandScene,
          below,
        };

        const service = fakeService(misplaced);

        const { parent } = misplaced;

        const refused = await database().runPromise(answerOf(observeWith(service.reader, parent)));

        const calls = [...service.calls];

        service.show(childWithCommandScene);

        const placed = await database().runPromise(answerOf(observeWith(service.reader, parent)));

        expectFacts(
          {
            refused,
            calls,
            placed,
          },
          {
            refused: "UnknownOutcome",
            calls: ["descendants ses_parent"],
            placed: passedAdvance,
          },
        );
      },
      60000,
    );

    test(
      "fail as denied when the read of the descendants is refused",
      /** A lost grant is certain, so it does not count as an unknown outcome. */
      async function refuseDeniedDescendants() {
        await prepare();

        const { reader } = fakeService(childWithCommandScene);

        const { parent } = childWithCommandScene;

        const refused = await database().runPromise(
          answerOf(observeWith(denyDescendants(reader), parent)),
        );

        const whole = await database().runPromise(answerOf(observeWith(reader, parent)));

        expectFacts(
          {
            refused,
            whole,
          },
          {
            refused: "Denied",
            whole: passedAdvance,
          },
        );
      },
      60000,
    );

    test.each([
      {
        read: "a lost history of a child",
        spoil: loseHistory,
      },
      {
        read: "an unreadable history of a child",
        spoil: damageHistory,
      },
      {
        read: "a lost command",
        spoil: loseCommands,
      },
      {
        read: "lost running jobs",
        spoil: loseJobs,
      },
      {
        read: "a lost activity",
        spoil: loseActivity,
      },
      {
        read: "lost descendants",
        spoil: loseDescendants,
      },
    ])(
      "fail with an unknown outcome on $read",
      /** The same scene is decided as soon as every read succeeds. */
      async function refuseIncompleteSnapshot({ spoil }) {
        await prepare();

        const { reader } = fakeService(childWithCommandScene);

        const { parent } = childWithCommandScene;

        const spoiled = await database().runPromise(answerOf(observeWith(spoil(reader), parent)));

        const whole = await database().runPromise(answerOf(observeWith(reader, parent)));

        expectFacts(
          {
            spoiled,
            whole,
          },
          {
            spoiled: "UnknownOutcome",
            whole: passedAdvance,
          },
        );
      },
      60000,
    );

    /** One interrupted session with a killed command and its waiting result. */
    type ParkedRow = {
      /** Name the interrupted session. */
      readonly owner: string;

      /** Identify the shell of its command. */
      readonly shell: string;

      /** Describe the service with the given inbox of this session. */
      readonly sceneWith: (inbox: readonly object[]) => Scene;

      /** Name the unit that blocks while no result counts. */
      readonly blockedKey: string;
    };

    test.each<ParkedRow>([
      {
        owner: "the parent",
        shell: "sh_a",
        sceneWith: interruptedParentScene,
        blockedKey: "ses_parent",
      },
      {
        owner: "a child",
        shell: "sh_b",
        sceneWith: interruptedChildScene,
        blockedKey: "msg_2/call_1",
      },
    ])(
      "advance once a parked result of $owner closes the balance",
      /** The controls come first, because a saved end would hide their block. */
      async function countParkedResult({ shell, sceneWith, blockedKey }) {
        await prepare();

        const none = sceneWith([]);

        const service = fakeService(none);

        const empty = await observe(service, none);

        const later = await observe(service, sceneWith([waitingResult(shell, 1798106309378)]));

        const parked = await observe(service, sceneWith([waitingResult(shell, 1798106309300)]));

        const blocked = {
          decision: "block",
          key: blockedKey,
          reason: "exit-unproven",
          next: "confirm-exit",
        };

        expectFacts(
          {
            empty,
            later,
            parked,
          },
          {
            empty: blocked,
            later: blocked,
            parked: cancelledAdvance,
          },
        );
      },
      60000,
    );

    /** One problem with an inbox and the reason of the failure that it causes. */
    type InboxFailureRow = {
      /** Name the problem. */
      readonly problem: string;

      /** Identify the shell of the command whose result waits. */
      readonly shell: string;

      /** Describe the service with the given inbox of the interrupted session. */
      readonly sceneWith: (inbox: readonly object[]) => Scene;

      /** Damage the reader. */
      readonly spoil: (reader: WorkReader) => WorkReader;

      /** Write the reason of the failure. */
      readonly reason: string;
    };

    test.each<InboxFailureRow>([
      {
        problem: "an unclear inbox of the parent",
        shell: "sh_a",
        sceneWith: interruptedParentScene,
        spoil: garbleInbox,
        reason: "UnknownOutcome",
      },
      {
        problem: "an unclear inbox of a child",
        shell: "sh_b",
        sceneWith: interruptedChildScene,
        spoil: garbleInbox,
        reason: "UnknownOutcome",
      },
      {
        problem: "a lost inbox of the parent",
        shell: "sh_a",
        sceneWith: interruptedParentScene,
        spoil: loseInbox,
        reason: "UnknownOutcome",
      },
      {
        problem: "a lost inbox of a child",
        shell: "sh_b",
        sceneWith: interruptedChildScene,
        spoil: loseInbox,
        reason: "UnknownOutcome",
      },
      {
        problem: "a denied inbox of the parent",
        shell: "sh_a",
        sceneWith: interruptedParentScene,
        spoil: denyInbox,
        reason: "Denied",
      },
      {
        problem: "a denied inbox of a child",
        shell: "sh_b",
        sceneWith: interruptedChildScene,
        spoil: denyInbox,
        reason: "Denied",
      },
    ])(
      "fail on $problem",
      /** The same scene is decided as soon as the result can be read. */
      async function refuseUnclearInbox({ shell, sceneWith, spoil, reason }) {
        await prepare();

        const scene = sceneWith([waitingResult(shell, 1798106309300)]);

        const { reader } = fakeService(scene);

        const { parent } = scene;

        const spoiled = await database().runPromise(answerOf(observeWith(spoil(reader), parent)));

        const whole = await database().runPromise(answerOf(observeWith(reader, parent)));

        expectFacts(
          {
            spoiled,
            whole,
          },
          {
            spoiled: reason,
            whole: cancelledAdvance,
          },
        );
      },
      60000,
    );

    /** The reads that only an attempt which could advance adds behind the activity. */
    const secondReads = ["descendants ses_parent", "history ses_parent", "history ses_a"];

    test.each([
      {
        sessions: "a parent and a child that succeeded",
        scene: twoCommandScene("succeeded", childRestedAs("succeeded")),
        later: secondReads,
      },
      {
        sessions: "a parent and a child that failed",
        scene: twoCommandScene("failed", childRestedAs("failed")),
        later: secondReads,
      },
      {
        sessions: "a child that works again after an interrupted rest",
        scene: childWorkingAgain,
        later: [],
      },
    ])(
      "request no inbox for $sessions",
      /** Only an interrupted rest leaves open whether a result still waits. */
      async function skipInbox({ scene, later }) {
        await prepare();

        const service = fakeService(scene);

        await observe(service, scene);

        expectFacts(service.calls, [
          "descendants ses_parent",
          "history ses_a",
          "command sh_a",
          "command sh_b",
          "jobs ses_parent",
          "active",
          ...later,
        ]);
      },
      60000,
    );

    test(
      "request the inbox of an interrupted child right after its history",
      /** The inbox follows the history that shows the interruption. */
      async function readInboxInOrder() {
        await prepare();

        const scene = twoCommandScene("succeeded", childRestedAs("interrupted"));

        const service = fakeService(scene);

        await observe(service, scene);

        expectFacts(service.calls, [
          "descendants ses_parent",
          "history ses_a",
          "inbox ses_a",
          "command sh_a",
          "command sh_b",
          "jobs ses_parent",
          "active",
          ...secondReads,
        ]);
      },
      60000,
    );

    test(
      "read a session without a start after the children and before the commands",
      /** Its command is read behind the command of the parent. */
      async function readStrayInOrder() {
        await prepare();

        const scene = strayScene(strayReturned(0), cleanExit);

        const service = fakeService(scene);

        const decision = await observe(service, scene);

        expectFacts(
          {
            decision,
            calls: service.calls,
          },
          {
            decision: passedAdvance,
            calls: [
              "descendants ses_parent",
              "history ses_a",
              "history ses_c",
              "command sh_a",
              "command sh_c",
              "jobs ses_parent",
              "active",
              "descendants ses_parent",
              "history ses_parent",
              "history ses_a",
              "history ses_c",
            ],
          },
        );
      },
      60000,
    );

    test(
      "hold the attempt for the command of a session without a start and save its end",
      /** The job is gone while the process runs, and later the service forgets the command. */
      async function followStrayCommand() {
        await prepare();

        const running = strayScene(strayMessages, stillRunning);

        const returned = strayReturned(137, "cancelled");

        const killed = strayScene(returned, {
          status: "killed",
        });

        const service = fakeService(running);

        const first = await observe(service, running);

        const second = await observe(service, killed);

        const third = await observe(service, strayScene(returned));

        expectFacts(
          {
            first,
            second,
            third,
          },
          {
            first: waitingForStray,
            second: passedAdvance,
            third: passedAdvance,
          },
        );
      },
      60000,
    );

    test(
      "save no work of a child before its running parent names it",
      /** A unit saved early would need no check, but the named command needs one. */
      async function followLateNamedChild() {
        await prepare();

        const service = fakeService(unnamedChildScene);

        const early = await observe(service, unnamedChildScene);

        const saved = await database().runPromise(readSavedKeys());

        const ended = await observe(service, namedChildScene);

        expectFacts(
          {
            early,
            saved,
            ended,
          },
          {
            early: {
              decision: "wait",
              keys: ["ses_parent"],
            },
            saved: ["ses_parent"],
            ended: {
              decision: "advance",
              result: "completed",
              check: "failed",
            },
          },
        );
      },
      60000,
    );

    test(
      "save no proven end of a child whose own child still works",
      /** The child has answered. The end of the command shows that ends are saved. */
      async function holdChildOfGrandchild() {
        await prepare();

        const scene: Scene = {
          ...finishedScene(cleanExit, 0),
          child: [
            task("msg_a1"),
            reply(
              "msg_a2",
              toolCall("call_1", "subagent", {
                status: "running",
                sessionID: "ses_b",
              }),
            ),
            rest("msg_a3"),
          ],
          below: new Map([...directlyBelow, ["ses_b", "ses_a"]]),
          further: new Map([["ses_b", [task("msg_b1"), reply("msg_b2")]]]),
          active: new Set(["ses_b"]),
        };

        await observe(fakeService(scene), scene);

        const proof = await database().runPromise(readProof());

        expectFacts(proof, {
          child: false,
          command: true,
          ended: false,
        });
      },
      60000,
    );

    test(
      "save nothing on an unreadable history of a session without a start",
      /** The control reads the same history without the damage. */
      async function refuseUnreadableStray() {
        await prepare();

        const scene = strayScene(strayReturned(0), cleanExit);

        const { reader } = fakeService(scene);

        const { parent } = scene;

        const spoiled = await database().runPromise(
          answerOf(observeWith(damageStray(reader), parent)),
        );

        const saved = await database().runPromise(readSavedKeys());

        const whole = await database().runPromise(answerOf(observeWith(reader, parent)));

        expectFacts(
          {
            spoiled,
            saved,
            whole,
          },
          {
            spoiled: "UnknownOutcome",
            saved: [],
            whole: passedAdvance,
          },
        );
      },
      60000,
    );

    test(
      "advance beside a session without any message",
      /** An empty history is readable and holds nothing up. */
      async function acceptEmptyStray() {
        await prepare();

        const scene = strayScene([]);

        const service = fakeService(scene);

        const decision = await observe(service, scene);

        expectFacts(
          {
            decision,
            calls: service.calls,
          },
          {
            decision: passedAdvance,
            calls: [
              "descendants ses_parent",
              "history ses_a",
              "history ses_c",
              "command sh_a",
              "jobs ses_parent",
              "active",
              "descendants ses_parent",
              "history ses_parent",
              "history ses_a",
              "history ses_c",
            ],
          },
        );
      },
      60000,
    );

    test.each<UnendedRow>(unendedStrays)(
      "wait for a session without a start whose last entry is $last",
      /** No session is active, and the control differs only in the rest behind the history. */
      async function awaitStrayRest({ messages }) {
        await prepare();

        const open = strayScene(messages);

        const closed = strayScene([...messages, endedRest("msg_c9", "interrupted")]);

        const service = fakeService(open);

        const held = await observe(service, open);

        const rested = await observe(service, closed);

        expectFacts(
          {
            held,
            released: releasesLease(held),
            rested,
          },
          {
            held: unconfirmed("ses_c"),
            released: false,
            rested: passedAdvance,
          },
        );
      },
      60000,
    );

    test(
      "wait for the second session without a start when only the first one has its rest",
      /** The control differs only in the rest of the second session. */
      async function awaitSecondStray() {
        await prepare();

        const open = twoStrays([task("msg_d1")]);

        const closed = twoStrays([task("msg_d1"), endedRest("msg_d2", "interrupted")]);

        const service = fakeService(open);

        const held = await observe(service, open);

        const rested = await observe(service, closed);

        expectFacts(
          {
            held,
            rested,
          },
          {
            held: unconfirmed("ses_d"),
            rested: passedAdvance,
          },
        );
      },
      60000,
    );

    test.each<GrowingStrayRow>(growingStrays)(
      "hold once when the second read of a session without a start adds $added",
      /** The next observation reads the grown history both times. */
      async function holdGrownStray({ first, later, next }) {
        await prepare();

        const scene = strayScene(first);

        const growing = changeSession(fakeService(scene).reader, "ses_c", {
          first: Effect.succeed(first),
          later: Effect.succeed(later),
        });

        const held = await database().runPromise(observeWith(growing, scene.parent));

        const after = await database().runPromise(observeWith(growing, scene.parent));

        expectFacts(
          {
            held,
            released: releasesLease(held),
            after,
          },
          {
            held: unconfirmed("ses_c"),
            released: false,
            after: next,
          },
        );
      },
      60000,
    );

    test.each<GrowingSessionRow>(growingSessions)(
      "hold once when the second read of $session adds $added",
      /** The saved ends stay, so only the second read can hold this observation. */
      async function holdGrownSession({ session, reads, nextParent, next }) {
        await prepare();

        const scene = finishedScene(cleanExit, 0);

        const growing = changeSession(fakeService(scene).reader, session, reads);

        const held = await database().runPromise(observeWith(growing, scene.parent));

        const proof = await database().runPromise(readProof());

        const after = await database().runPromise(observeWith(growing, nextParent));

        expectFacts(
          {
            held,
            released: releasesLease(held),
            proof,
            after,
          },
          {
            held: unconfirmed(session),
            released: false,
            proof: {
              child: true,
              command: true,
              ended: true,
            },
            after: next,
          },
        );
      },
      60000,
    );

    test(
      "hold for a session that only the second read of the tree names",
      /** Another client creates two sessions after the first read. The next read starts with them. */
      async function holdForNewSession() {
        await prepare();

        const scene: Scene = {
          ...finishedScene(cleanExit, 0),
          further: new Map([
            ["ses_e", restedStray],
            ["ses_f", restedStray],
          ]),
        };

        const service = fakeService(scene);

        const grown = changeTree(
          service.reader,
          Effect.succeed(
            new Map([...directlyBelow, ["ses_e", "ses_parent"], ["ses_f", "ses_parent"]]),
          ),
        );

        const held = await database().runPromise(observeWith(grown, scene.parent));

        const calls = [...service.calls];

        const proof = await database().runPromise(readProof());

        const after = await database().runPromise(observeWith(grown, scene.parent));

        expectFacts(
          {
            held,
            released: releasesLease(held),
            calls,
            proof,
            after,
          },
          {
            held: unconfirmed("ses_e"),
            released: false,
            calls: [
              "descendants ses_parent",
              "history ses_a",
              "command sh_a",
              "jobs ses_parent",
              "active",
              "descendants ses_parent",
            ],
            proof: {
              child: true,
              command: true,
              ended: true,
            },
            after: passedAdvance,
          },
        );
      },
      60000,
    );

    test(
      "read the sessions below the parent once while work still runs",
      /** An attempt that cannot advance needs no second read. */
      async function readTreeOnce() {
        await prepare();

        const service = fakeService(startedScene);

        await observe(service, startedScene);

        expectFacts(service.calls, [
          "descendants ses_parent",
          "history ses_a",
          "command sh_a",
          "jobs ses_parent",
          "active",
        ]);
      },
      60000,
    );

    test(
      "read every history again after the activity and advance on equal reads",
      /** One of them rests and the other has no entry. */
      async function readStraysTwice() {
        await prepare();

        // Of the two sessions without a start, `ses_c` rests and `ses_d` has no entry.
        const scene: Scene = {
          ...strayScene(restedStray),
          below: new Map([...besideChild, ["ses_d", "ses_parent"]]),
          further: new Map<string, readonly object[]>([
            ["ses_c", restedStray],
            ["ses_d", []],
          ]),
        };

        const service = fakeService(scene);

        const decision = await observe(service, scene);

        expectFacts(
          {
            decision,
            calls: service.calls,
          },
          {
            decision: passedAdvance,
            calls: [
              "descendants ses_parent",
              "history ses_a",
              "history ses_c",
              "history ses_d",
              "command sh_a",
              "jobs ses_parent",
              "active",
              "descendants ses_parent",
              "history ses_parent",
              "history ses_a",
              "history ses_c",
              "history ses_d",
            ],
          },
        );
      },
      60000,
    );

    test.each([
      {
        session: "a session without a start",
        fate: "is lost",
        spoil: changingSession("ses_c", {
          first: Effect.succeed(restedStray),
          later: failRead(),
        }),
        answer: "UnknownOutcome",
      },
      {
        session: "a session without a start",
        fate: "is denied",
        spoil: changingSession("ses_c", {
          first: Effect.succeed(restedStray),
          later: failDenied(),
        }),
        answer: "Denied",
      },
      {
        session: "the prompted session",
        fate: "is lost",
        spoil: changingSession("ses_parent", {
          first: failRead(),
          later: failRead(),
        }),
        answer: "UnknownOutcome",
      },
      {
        session: "the prompted session",
        fate: "is denied",
        spoil: changingSession("ses_parent", {
          first: failDenied(),
          later: failDenied(),
        }),
        answer: "Denied",
      },
      {
        session: "a recorded child",
        fate: "is lost",
        spoil: changingSession("ses_a", {
          first: Effect.succeed(childRested),
          later: failRead(),
        }),
        answer: "UnknownOutcome",
      },
      {
        session: "a recorded child",
        fate: "is denied",
        spoil: changingSession("ses_a", {
          first: Effect.succeed(childRested),
          later: failDenied(),
        }),
        answer: "Denied",
      },
      {
        session: "the sessions below the parent",
        fate: "is lost",
        spoil: changingTree(failRead()),
        answer: "UnknownOutcome",
      },
      {
        session: "the sessions below the parent",
        fate: "is denied",
        spoil: changingTree(failDenied()),
        answer: "Denied",
      },
    ])(
      "answer $answer when the second read of $session $fate",
      /** The ends that were saved before stay, and the control reads without a failure. */
      async function failSecondRead({ spoil, answer }) {
        await prepare();

        const scene = strayScene(restedStray);

        const { reader } = fakeService(scene);

        const failing = spoil(reader);

        const spoiled = await database().runPromise(answerOf(observeWith(failing, scene.parent)));

        const proof = await database().runPromise(readProof());

        const whole = await database().runPromise(answerOf(observeWith(reader, scene.parent)));

        expectFacts(
          {
            spoiled,
            proof,
            whole,
          },
          {
            spoiled: answer,
            proof: {
              child: true,
              command: true,
              ended: true,
            },
            whole: passedAdvance,
          },
        );
      },
      60000,
    );

    test(
      "fail with an unknown outcome when a session without a start holds only a moved location",
      /** Such a history does not begin with a prompt, so it cannot be read. */
      async function refuseMovedStray() {
        await prepare();

        const moved = strayScene([
          {
            id: "msg_c1",
            type: "location-switched",
          },
        ]);

        const answer = await database().runPromise(
          answerOf(observeWith(fakeService(moved).reader, moved.parent)),
        );

        expectFacts(answer, "UnknownOutcome");
      },
      60000,
    );

    test(
      "keep waiting for the command that a session without a start leaves at its rest",
      /** Only the end of the interrupted call names the shell, whose process still runs. */
      async function followInterruptedStray() {
        await prepare();

        const open = strayScene([task("msg_c1"), reply("msg_c2", openCall("call_1"))]);

        const ended = [
          task("msg_c1"),
          reply("msg_c2", interruptedCall("call_1", "sh_c")),
          endedRest("msg_c3", "interrupted"),
        ];

        const running = strayScene(ended, stillRunning);

        const killed = strayScene(ended, {
          status: "killed",
        });

        const service = fakeService(open);

        const beforeRest = await observe(service, open);

        const whileRunning = await observe(service, running);

        const afterKill = await observe(service, killed);

        expectFacts(
          {
            beforeRest,
            whileRunning,
            afterKill,
          },
          {
            beforeRest: unconfirmed("ses_c"),
            whileRunning: waitingForStray,
            afterKill: passedAdvance,
          },
        );
      },
      60000,
    );

    test(
      "count the waiting result of an interrupted session without a start",
      /** The control has an empty inbox, so the result is still owed. */
      async function countStrayParkedResult() {
        await prepare();

        const interrupted = [...strayMessages.slice(0, 2), endedRest("msg_c3", "interrupted")];

        const none = strayScene(interrupted, {
          status: "killed",
        });

        const waiting: Scene = {
          ...none,
          inboxes: new Map([["ses_c", [waitingResult("sh_c", 1798106309300)]]]),
        };

        const service = fakeService(none);

        const empty = await observe(service, none);

        const parked = await observe(service, waiting);

        expectFacts(
          {
            empty,
            parked,
          },
          {
            empty: unassociated("ses_c"),
            parked: passedAdvance,
          },
        );
      },
      60000,
    );

    test(
      "return the saved cancellation beside a decision that still waits",
      /** The control observes the same work before the cancellation. */
      async function returnCancellation() {
        await prepare();

        const { reader } = fakeService(startedScene);

        const { parent } = startedScene;

        const before = await database().runPromise(observeAttempt(reader, parent));

        await database().runPromise(cancelAttempt());

        const after = await database().runPromise(observeAttempt(reader, parent));

        const decision = {
          decision: "wait",
          keys: ["ses_parent", "msg_2/call_1", "msg_2/call_2"],
        };

        expectFacts(
          {
            before: cancellationOf(before),
            after: cancellationOf(after),
          },
          {
            before: {
              cancelled: false,
              decision,
            },
            after: {
              cancelled: true,
              decision,
            },
          },
        );
      },
      60000,
    );

    /** Work which starts after every end of the attempt is saved. */
    type WorkAfterEndRow = {
      /** Name the session which starts the work. */
      readonly origin: string;

      /** Name what the session does. */
      readonly work: string;

      /** Show the service while the work runs. */
      readonly running: Scene;

      /** Show the service after the work ended. */
      readonly stopped: Scene;

      /** Name the unit of the work. */
      readonly key: string;

      /** Write the answer to the cancellation. */
      readonly answer: string;

      /** Tell whether the attempt is cancelled then. */
      readonly cancelled: boolean;

      /** Write the decision after the work ended. */
      readonly last: object;
    };

    /** The parent of the finished scene, which starts one more child after its end. */
    const parentWithLaterChild = [
      ...finishedScene(cleanExit, 0).parent,
      reply("msg_10", childCall("call_9", "ses_e")),
      rest("msg_11"),
    ];

    /** The finished scene with one more session directly below the parent. */
    const besideLaterChild: Scene = {
      ...finishedScene(cleanExit, 0),
      below: new Map([...directlyBelow, ["ses_e", "ses_parent"]]),
    };

    /** The parent of the finished scene, which starts one more command after its end. */
    const resumedParent = [
      ...finishedScene(cleanExit, 0).parent,
      reply("msg_10", commandCall("call_9", "sh_c")),
      rest("msg_11"),
    ];

    test.each<WorkAfterEndRow>([
      {
        origin: "a session of another client",
        work: "runs a command",
        running: strayScene(strayMessages, stillRunning),
        stopped: strayScene(strayReturned(0), cleanExit),
        key: strayKey,
        answer: "ended",
        cancelled: false,
        last: passedAdvance,
      },
      {
        origin: "the prompted session",
        work: "runs a command",
        running: {
          ...finishedScene(cleanExit, 0),
          parent: resumedParent,
          commands: new Map([
            ["sh_a", cleanExit],
            ["sh_c", stillRunning],
          ]),
        },
        stopped: {
          ...finishedScene(cleanExit, 0),
          parent: [
            ...resumedParent,
            commandReturn("msg_12", "sh_c", 0),
            reply("msg_13"),
            rest("msg_14"),
          ],
          commands: new Map([
            ["sh_a", cleanExit],
            ["sh_c", cleanExit],
          ]),
        },
        key: "msg_10/call_9",
        answer: "cancelled",
        cancelled: true,
        last: {
          decision: "advance",
          result: "cancelled",
          check: "passed",
        },
      },
      {
        origin: "the prompted session",
        work: "starts a child",
        running: {
          ...besideLaterChild,
          parent: parentWithLaterChild,
          further: new Map([["ses_e", [task("msg_e1"), reply("msg_e2")]]]),
          active: new Set(["ses_e"]),
        },
        stopped: {
          ...besideLaterChild,
          parent: [
            ...parentWithLaterChild,
            childReturn("msg_12", "ses_e"),
            reply("msg_13"),
            rest("msg_14"),
          ],
          further: new Map([["ses_e", [task("msg_e1"), reply("msg_e2"), rest("msg_e3")]]]),
        },
        key: "msg_10/call_9",
        answer: "cancelled",
        cancelled: true,
        last: {
          decision: "advance",
          result: "cancelled",
          check: "passed",
        },
      },
    ])(
      "answer $answer when $origin $work after the end",
      /** The work holds the attempt back in every case, until its end is saved. */
      async function cancelBesideLaterWork({ running, stopped, key, answer, cancelled, last }) {
        await prepare();

        const finished = finishedScene(cleanExit, 0);

        const service = fakeService(finished);

        const before = await observe(service, finished);

        await observe(service, running);

        const cancellation = await database().runPromise(cancelAttempt());

        const held = await database().runPromise(observeAttempt(service.reader, running.parent));

        const after = await observe(service, stopped);

        expectFacts(
          {
            before,
            cancellation,
            held: cancellationOf(held),
            after,
          },
          {
            before: passedAdvance,
            cancellation: answer,
            held: {
              cancelled,
              decision: {
                decision: "wait",
                keys: [key],
              },
            },
            after: last,
          },
        );
      },
      60000,
    );

    test(
      "return the snapshot of this read beside the decision",
      /** A second read shows its own jobs and activity. */
      async function returnSnapshot() {
        await prepare();

        const finished = finishedScene(cleanExit, 0);

        const service = fakeService(startedScene);

        const working = await database().runPromise(
          observeAttempt(service.reader, startedScene.parent),
        );

        service.show(finished);

        const ended = await database().runPromise(observeAttempt(service.reader, finished.parent));

        expectFacts(
          {
            working: activityOf(working),
            ended: activityOf(ended),
          },
          {
            working: {
              jobs: [childJob, commandJob],
              active: new Set(["ses_a"]),
            },
            ended: {
              jobs: [],
              active: new Set<string>(),
            },
          },
        );
      },
      60000,
    );
  },
);
