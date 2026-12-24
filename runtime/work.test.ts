import { Result, Schema as S } from "effect";
import { expect, test } from "vitest";
import { AttemptId, OperationId } from "../core/vocabulary.ts";
import type { ObservationResult } from "./runtime.ts";
import {
  decideWork,
  mergeObservation,
  releasesLease,
  stageObservation,
  type BlockReason,
  type NextAction,
  type WorkDecision,
  type WorkObservation,
  type WorkRecord,
  type WorkUnit,
} from "./work.ts";

/** Enroll a unit which is, unless stated otherwise, a turn that needs an outcome. */
function unit(key: string, overrides: Partial<WorkUnit> = {}): WorkUnit {
  return {
    operationId: S.decodeUnknownSync(OperationId)("OP-1"),
    attemptId: S.decodeUnknownSync(AttemptId)("ATTEMPT-1"),
    key,
    kind: "turn",
    needs: "outcome",
    ...overrides,
  };
}

/** Report a unit which has, unless stated otherwise, succeeded and exited. */
function seen(key: string, overrides: Partial<WorkObservation> = {}): WorkObservation {
  return {
    key,
    outcome: "succeeded",
    process: "exited",
    ...overrides,
  };
}

/** Gather the units and reports of an attempt that nobody cancelled. */
function record(units: readonly WorkUnit[], observations: readonly WorkObservation[]): WorkRecord {
  return {
    units,
    observations,
    cancelled: false,
  };
}

/** Record the intent to cancel the same attempt. */
function cancelling(work: WorkRecord): WorkRecord {
  return {
    ...work,
    cancelled: true,
  };
}

/** Select the decision that carries a result and a check. */
type Advance = Extract<
  WorkDecision,
  {
    /** Only an advance ends the attempt. */
    readonly decision: "advance";
  }
>;

/** Write out an expected decision to advance. */
function advance(result: Advance["result"], check: Advance["check"] = "none"): WorkDecision {
  return {
    decision: "advance",
    result,
    check,
  };
}

/** Write out an expected decision to wait for the named units. */
function wait(...keys: readonly string[]): WorkDecision {
  return {
    decision: "wait",
    keys,
  };
}

/** Write out an expected decision to block on one key. */
function block(key: string, reason: BlockReason, next: NextAction): WorkDecision {
  return {
    decision: "block",
    key,
    reason,
    next,
  };
}

/** Fail unless the record leads to exactly the expected decision. */
function expectDecision(work: WorkRecord, expected: WorkDecision) {
  expect(decideWork(work)).toStrictEqual(expected);
}

const succeededReport = seen("turn");

const failedReport = seen("turn", {
  outcome: "failed",
});

const cancelledReport = seen("turn", {
  outcome: "cancelled",
});

const pendingReport = seen("turn", {
  outcome: "pending",
});

const unknownReport = seen("turn", {
  outcome: "unknown",
});

const runningReport = seen("turn", {
  process: "running",
});

const unverifiableReport = seen("turn", {
  process: "unverifiable",
});

const passedCheck = seen("turn", {
  check: "passed",
});

const failedCheck = seen("turn", {
  check: "failed",
});

const inconclusiveCheck = seen("turn", {
  check: "inconclusive",
});

const heldResource = seen("turn", {
  release: "held",
});

const pendingRelease = seen("turn", {
  release: "pending",
});

const releasedResource = seen("turn", {
  release: "released",
});

const unknownRelease = seen("turn", {
  release: "unknown",
});

const contradiction: Result.Result<WorkObservation, "Contradiction"> = Result.fail("Contradiction");

test.each([
  {
    rule: "refuses reports about different keys",
    prior: succeededReport,
    next: seen("child"),
    result: contradiction,
  },
  {
    rule: "keeps one report that arrives twice",
    prior: seen("turn"),
    next: seen("turn"),
    result: Result.succeed(succeededReport),
  },
  {
    rule: "keeps success over a late pending report",
    prior: succeededReport,
    next: pendingReport,
    result: Result.succeed(succeededReport),
  },
  {
    rule: "takes success after a pending report",
    prior: pendingReport,
    next: succeededReport,
    result: Result.succeed(succeededReport),
  },
  {
    rule: "keeps success over a late unknown report",
    prior: succeededReport,
    next: unknownReport,
    result: Result.succeed(succeededReport),
  },
  {
    rule: "takes success after an unknown report",
    prior: unknownReport,
    next: succeededReport,
    result: Result.succeed(succeededReport),
  },
  {
    rule: "keeps failure over a late pending report",
    prior: failedReport,
    next: pendingReport,
    result: Result.succeed(failedReport),
  },
  {
    rule: "takes failure after a pending report",
    prior: pendingReport,
    next: failedReport,
    result: Result.succeed(failedReport),
  },
  {
    rule: "keeps failure over a late unknown report",
    prior: failedReport,
    next: unknownReport,
    result: Result.succeed(failedReport),
  },
  {
    rule: "takes failure after an unknown report",
    prior: unknownReport,
    next: failedReport,
    result: Result.succeed(failedReport),
  },
  {
    rule: "keeps cancellation over a late pending report",
    prior: cancelledReport,
    next: pendingReport,
    result: Result.succeed(cancelledReport),
  },
  {
    rule: "takes cancellation after a pending report",
    prior: pendingReport,
    next: cancelledReport,
    result: Result.succeed(cancelledReport),
  },
  {
    rule: "keeps cancellation over a late unknown report",
    prior: cancelledReport,
    next: unknownReport,
    result: Result.succeed(cancelledReport),
  },
  {
    rule: "takes cancellation after an unknown report",
    prior: unknownReport,
    next: cancelledReport,
    result: Result.succeed(cancelledReport),
  },
  {
    rule: "takes a later unknown outcome over a pending one",
    prior: pendingReport,
    next: unknownReport,
    result: Result.succeed(unknownReport),
  },
  {
    rule: "takes a later pending outcome over an unknown one",
    prior: unknownReport,
    next: pendingReport,
    result: Result.succeed(pendingReport),
  },
  {
    rule: "refuses success against failure",
    prior: succeededReport,
    next: failedReport,
    result: contradiction,
  },
  {
    rule: "refuses success against cancellation",
    prior: succeededReport,
    next: cancelledReport,
    result: contradiction,
  },
  {
    rule: "refuses failure against cancellation",
    prior: failedReport,
    next: cancelledReport,
    result: contradiction,
  },
  {
    rule: "keeps an exit over a late running report",
    prior: succeededReport,
    next: runningReport,
    result: Result.succeed(succeededReport),
  },
  {
    rule: "takes an exit after a running report",
    prior: runningReport,
    next: succeededReport,
    result: Result.succeed(succeededReport),
  },
  {
    rule: "keeps an exit over a late unverifiable report",
    prior: succeededReport,
    next: unverifiableReport,
    result: Result.succeed(succeededReport),
  },
  {
    rule: "takes an exit after an unverifiable report",
    prior: unverifiableReport,
    next: succeededReport,
    result: Result.succeed(succeededReport),
  },
  {
    rule: "takes a later unverifiable process over a running one",
    prior: runningReport,
    next: unverifiableReport,
    result: Result.succeed(unverifiableReport),
  },
  {
    rule: "takes a later running process over an unverifiable one",
    prior: unverifiableReport,
    next: runningReport,
    result: Result.succeed(runningReport),
  },
  {
    rule: "keeps a passed check over a late inconclusive one",
    prior: passedCheck,
    next: inconclusiveCheck,
    result: Result.succeed(passedCheck),
  },
  {
    rule: "takes a passed check after an inconclusive one",
    prior: inconclusiveCheck,
    next: passedCheck,
    result: Result.succeed(passedCheck),
  },
  {
    rule: "keeps a failed check over a late inconclusive one",
    prior: failedCheck,
    next: inconclusiveCheck,
    result: Result.succeed(failedCheck),
  },
  {
    rule: "takes a failed check after an inconclusive one",
    prior: inconclusiveCheck,
    next: failedCheck,
    result: Result.succeed(failedCheck),
  },
  {
    rule: "keeps a passed check over a report without one",
    prior: passedCheck,
    next: succeededReport,
    result: Result.succeed(passedCheck),
  },
  {
    rule: "takes a passed check after a report without one",
    prior: succeededReport,
    next: passedCheck,
    result: Result.succeed(passedCheck),
  },
  {
    rule: "keeps a failed check over a report without one",
    prior: failedCheck,
    next: succeededReport,
    result: Result.succeed(failedCheck),
  },
  {
    rule: "takes a failed check after a report without one",
    prior: succeededReport,
    next: failedCheck,
    result: Result.succeed(failedCheck),
  },
  {
    rule: "keeps an inconclusive check over a report without one",
    prior: inconclusiveCheck,
    next: succeededReport,
    result: Result.succeed(inconclusiveCheck),
  },
  {
    rule: "takes an inconclusive check after a report without one",
    prior: succeededReport,
    next: inconclusiveCheck,
    result: Result.succeed(inconclusiveCheck),
  },
  {
    rule: "refuses a passed check against a later failed one",
    prior: passedCheck,
    next: failedCheck,
    result: contradiction,
  },
  {
    rule: "refuses a failed check against a later passed one",
    prior: failedCheck,
    next: passedCheck,
    result: contradiction,
  },
  {
    rule: "keeps a release over a late held report",
    prior: releasedResource,
    next: heldResource,
    result: Result.succeed(releasedResource),
  },
  {
    rule: "takes a release after a held report",
    prior: heldResource,
    next: releasedResource,
    result: Result.succeed(releasedResource),
  },
  {
    rule: "keeps a release over a late pending report",
    prior: releasedResource,
    next: pendingRelease,
    result: Result.succeed(releasedResource),
  },
  {
    rule: "takes a release after a pending report",
    prior: pendingRelease,
    next: releasedResource,
    result: Result.succeed(releasedResource),
  },
  {
    rule: "keeps a release over a late unknown report",
    prior: releasedResource,
    next: unknownRelease,
    result: Result.succeed(releasedResource),
  },
  {
    rule: "takes a release after an unknown report",
    prior: unknownRelease,
    next: releasedResource,
    result: Result.succeed(releasedResource),
  },
  {
    rule: "keeps a release over a report without one",
    prior: releasedResource,
    next: succeededReport,
    result: Result.succeed(releasedResource),
  },
  {
    rule: "takes a release after a report without one",
    prior: succeededReport,
    next: releasedResource,
    result: Result.succeed(releasedResource),
  },
  {
    rule: "takes a later pending release over a held resource",
    prior: heldResource,
    next: pendingRelease,
    result: Result.succeed(pendingRelease),
  },
  {
    rule: "takes a later held resource over a pending release",
    prior: pendingRelease,
    next: heldResource,
    result: Result.succeed(heldResource),
  },
  {
    rule: "takes a later unknown release over a pending one",
    prior: pendingRelease,
    next: unknownRelease,
    result: Result.succeed(unknownRelease),
  },
  {
    rule: "takes a later held resource over an unknown release",
    prior: unknownRelease,
    next: heldResource,
    result: Result.succeed(heldResource),
  },
  {
    rule: "keeps a held resource over a report without one",
    prior: heldResource,
    next: succeededReport,
    result: Result.succeed(heldResource),
  },
  {
    rule: "keeps a pending release over a report without one",
    prior: pendingRelease,
    next: succeededReport,
    result: Result.succeed(pendingRelease),
  },
  {
    rule: "keeps an unknown release over a report without one",
    prior: unknownRelease,
    next: succeededReport,
    result: Result.succeed(unknownRelease),
  },
  {
    rule: "joins each fact on its own",
    prior: seen("turn", {
      process: "running",
      release: "held",
    }),
    next: seen("turn", {
      outcome: "pending",
      check: "passed",
    }),
    result: Result.succeed(
      seen("turn", {
        check: "passed",
        release: "held",
      }),
    ),
  },
])(
  "$rule",
  /** Merge two reports and compare the whole result, including absent keys. */
  function mergesReports({ prior, next, result }) {
    /** Fail unless the merge yields the written observation or contradiction. */
    function expectMerge(expected: typeof result) {
      expect(mergeObservation(prior, next)).toStrictEqual(expected);
    }

    expectMerge(result);
  },
);

const turn = unit("turn");

const child = unit("child", {
  kind: "child",
});

const command = unit("command", {
  kind: "command",
});

const idleCommand = unit("command", {
  kind: "command",
  needs: "nothing",
});

const checkedTurn = unit("turn", {
  needs: "check",
});

const checkedCommand = unit("command", {
  kind: "command",
  needs: "check",
});

test.each([
  {
    cause: "contradicting reports about one key",
    refused: record([turn], [succeededReport, failedReport]),
    refusal: block("turn", "contradiction", "inspect-host"),
    control: record([turn], [succeededReport, seen("turn")]),
    accepted: advance("completed"),
  },
  {
    cause: "an observation without a unit",
    refused: record([turn], [succeededReport, seen("child")]),
    refusal: block("child", "unassociated", "inspect-host"),
    control: record([turn, child], [succeededReport, seen("child")]),
    accepted: advance("completed"),
  },
  {
    cause: "a unit without an observation",
    refused: record([turn, child], [succeededReport]),
    refusal: block("child", "missing", "reattach"),
    control: record([turn, child], [succeededReport, seen("child")]),
    accepted: advance("completed"),
  },
  {
    cause: "an unproven exit after a success",
    refused: record([turn], [unverifiableReport]),
    refusal: block("turn", "exit-unproven", "confirm-exit"),
    control: record([turn], [succeededReport]),
    accepted: advance("completed"),
  },
  {
    cause: "an unproven exit of a unit that the stage needs nothing from",
    refused: record(
      [turn, idleCommand],
      [
        succeededReport,
        seen("command", {
          process: "unverifiable",
        }),
      ],
    ),
    refusal: block("command", "exit-unproven", "confirm-exit"),
    control: record([turn, idleCommand], [succeededReport, seen("command")]),
    accepted: advance("completed"),
  },
  {
    cause: "an unknown release of an exited process",
    refused: record([turn], [unknownRelease]),
    refusal: block("turn", "release-unknown", "confirm-release"),
    control: record([turn], [releasedResource]),
    accepted: advance("completed"),
  },
  {
    cause: "an unknown outcome",
    refused: record([turn], [unknownReport]),
    refusal: block("turn", "outcome-unknown", "reattach"),
    control: record([turn], [succeededReport]),
    accepted: advance("completed"),
  },
  {
    cause: "an unknown outcome of a unit that needs a check",
    refused: record(
      [checkedTurn],
      [
        seen("turn", {
          outcome: "unknown",
          check: "passed",
        }),
      ],
    ),
    refusal: block("turn", "outcome-unknown", "reattach"),
    control: record([checkedTurn], [passedCheck]),
    accepted: advance("completed", "passed"),
  },
])(
  "blocks on $cause",
  /** Refuse the uncertain record and advance once the one fact is proven. */
  function blocksUncertainWork({ refused, refusal, control, accepted }) {
    expectDecision(refused, refusal);

    expectDecision(control, accepted);
  },
);

test(
  "advances past an unknown outcome only if the stage needs nothing from the unit",
  /** Compare the same report under the two needs of the command. */
  function ignoresAnUnneededOutcome() {
    const observations = [
      succeededReport,
      seen("command", {
        outcome: "unknown",
      }),
    ];

    expectDecision(record([turn, idleCommand], observations), advance("completed"));

    expectDecision(
      record([turn, command], observations),
      block("command", "outcome-unknown", "reattach"),
    );
  },
);

test.each([
  {
    order: "a contradiction before an unassociated observation",
    work: record([turn], [seen("stray"), succeededReport, failedReport]),
    decision: block("turn", "contradiction", "inspect-host"),
  },
  {
    order: "a contradiction of a key without a unit as a contradiction",
    work: record(
      [turn],
      [
        succeededReport,
        seen("stray"),
        seen("stray", {
          outcome: "failed",
        }),
      ],
    ),
    decision: block("stray", "contradiction", "inspect-host"),
  },
  {
    order: "an unassociated observation before the cause of a unit",
    work: record([turn, child], [unverifiableReport, seen("stray")]),
    decision: block("stray", "unassociated", "inspect-host"),
  },
  {
    order: "the first enrolled unit before an earlier report of a later one",
    work: record(
      [turn, child],
      [
        seen("child", {
          process: "unverifiable",
        }),
        unknownReport,
      ],
    ),
    decision: block("turn", "outcome-unknown", "reattach"),
  },
  {
    order: "an unproven exit before an unknown release and outcome",
    work: record(
      [turn],
      [
        seen("turn", {
          outcome: "unknown",
          process: "unverifiable",
          release: "unknown",
        }),
      ],
    ),
    decision: block("turn", "exit-unproven", "confirm-exit"),
  },
  {
    order: "an unknown release before an unknown outcome",
    work: record(
      [turn],
      [
        seen("turn", {
          outcome: "unknown",
          release: "unknown",
        }),
      ],
    ),
    decision: block("turn", "release-unknown", "confirm-release"),
  },
])(
  "reports $order",
  /** Report only the first cause of a record that has two. */
  function reportsTheFirstCause({ work, decision }) {
    expectDecision(work, decision);
  },
);

const firstRound = unit("child:1", {
  kind: "child",
});

const secondRound = unit("child:2", {
  kind: "child",
});

test.each([
  {
    situation: "a settled task whose process still runs",
    held: record([turn], [runningReport]),
    decision: wait("turn"),
    control: record([turn], [succeededReport]),
    accepted: advance("completed"),
  },
  {
    situation: "an idle turn with a running child and a running command",
    held: record(
      [turn, child, command],
      [
        seen("command", {
          outcome: "pending",
          process: "running",
        }),
        succeededReport,
        seen("child", {
          outcome: "pending",
          process: "running",
        }),
      ],
    ),
    decision: wait("child", "command"),
    control: record([turn, child, command], [seen("command"), succeededReport, seen("child")]),
    accepted: advance("completed"),
  },
  {
    situation: "a second round of a child after the first has ended",
    held: record(
      [turn, firstRound, secondRound],
      [
        succeededReport,
        seen("child:1"),
        seen("child:2", {
          outcome: "pending",
          process: "running",
        }),
      ],
    ),
    decision: wait("child:2"),
    control: record(
      [turn, firstRound, secondRound],
      [succeededReport, seen("child:1"), seen("child:2")],
    ),
    accepted: advance("completed"),
  },
  {
    situation: "a pending release",
    held: record([turn], [pendingRelease]),
    decision: wait("turn"),
    control: record([turn], [releasedResource]),
    accepted: advance("completed"),
  },
  {
    situation: "a running process whose release is unknown",
    held: record(
      [turn],
      [
        seen("turn", {
          process: "running",
          release: "unknown",
        }),
      ],
    ),
    decision: wait("turn"),
    control: record([turn], [releasedResource]),
    accepted: advance("completed"),
  },
  {
    situation: "a needed outcome that is pending after the exit",
    held: record(
      [turn, command],
      [
        succeededReport,
        seen("command", {
          outcome: "pending",
        }),
      ],
    ),
    decision: wait("command"),
    control: record(
      [turn, idleCommand],
      [
        succeededReport,
        seen("command", {
          outcome: "pending",
        }),
      ],
    ),
    accepted: advance("completed"),
  },
  {
    situation: "an attempt without units",
    held: record([], []),
    decision: wait(),
    control: record([turn], [succeededReport]),
    accepted: advance("completed"),
  },
  {
    situation: "an uncertain unit beside a running one with a block",
    held: record(
      [turn, child],
      [
        runningReport,
        seen("child", {
          process: "unverifiable",
        }),
      ],
    ),
    decision: block("child", "exit-unproven", "confirm-exit"),
    control: record([turn, child], [runningReport, seen("child")]),
    accepted: wait("turn"),
  },
])(
  "holds $situation",
  /** Hold the unfinished attempt and let the control with the one cause removed move on. */
  function holdsUnfinishedWork({ held, decision, control, accepted }) {
    expectDecision(held, decision);

    expectDecision(control, accepted);
  },
);

test.each([
  {
    outcome: "a clean success without a check",
    work: record([turn], [succeededReport]),
    decision: advance("completed"),
  },
  {
    outcome: "a success with a passed check",
    work: record([checkedTurn], [passedCheck]),
    decision: advance("completed", "passed"),
  },
  {
    outcome: "a success beside a held resource",
    work: record([turn], [heldResource]),
    decision: advance("completed"),
  },
  {
    outcome: "a failed command after a successful turn",
    work: record(
      [turn, checkedCommand],
      [
        succeededReport,
        seen("command", {
          outcome: "failed",
        }),
      ],
    ),
    decision: advance("failed", "inconclusive"),
  },
  {
    outcome: "a command that succeeded and reported a failed check",
    work: record(
      [turn, checkedCommand],
      [
        succeededReport,
        seen("command", {
          check: "failed",
        }),
      ],
    ),
    decision: advance("completed", "failed"),
  },
  {
    outcome: "a missing verdict as inconclusive",
    work: record([checkedTurn], [succeededReport]),
    decision: advance("completed", "inconclusive"),
  },
  {
    outcome: "an inconclusive verdict beside a passed one",
    work: record(
      [checkedTurn, checkedCommand],
      [
        passedCheck,
        seen("command", {
          check: "inconclusive",
        }),
      ],
    ),
    decision: advance("completed", "inconclusive"),
  },
  {
    outcome: "a failed verdict beside an inconclusive one",
    work: record(
      [checkedTurn, checkedCommand],
      [
        inconclusiveCheck,
        seen("command", {
          check: "failed",
        }),
      ],
    ),
    decision: advance("completed", "failed"),
  },
  {
    outcome: "a failed verdict beside a passed one",
    work: record(
      [checkedTurn, checkedCommand],
      [
        failedCheck,
        seen("command", {
          check: "passed",
        }),
      ],
    ),
    decision: advance("completed", "failed"),
  },
  {
    outcome: "a verdict that the stage does not need",
    work: record([turn], [failedCheck]),
    decision: advance("completed"),
  },
  {
    outcome: "a cancellation that the host reports",
    work: record([turn], [cancelledReport]),
    decision: advance("cancelled"),
  },
  {
    outcome: "a failure over a cancellation of the host",
    work: record(
      [turn, command],
      [
        cancelledReport,
        seen("command", {
          outcome: "failed",
        }),
      ],
    ),
    decision: advance("failed"),
  },
  {
    outcome: "a failed unit that the stage needs nothing from",
    work: record(
      [turn, idleCommand],
      [
        succeededReport,
        seen("command", {
          outcome: "failed",
        }),
      ],
    ),
    decision: advance("completed"),
  },
])(
  "advances with $outcome",
  /** Decide the result and the check of an attempt whose processes have all exited. */
  function advancesEndedWork({ work, decision }) {
    expectDecision(work, decision);
  },
);

test.each([
  {
    effect: "cancels despite a late success",
    work: record([turn], [pendingReport, succeededReport]),
    before: advance("completed"),
    after: advance("cancelled"),
  },
  {
    effect: "cancels despite a late failure",
    work: record([turn], [pendingReport, failedReport]),
    before: advance("failed"),
    after: advance("cancelled"),
  },
  {
    effect: "keeps the verdict of the check",
    work: record([checkedTurn], [failedCheck]),
    before: advance("completed", "failed"),
    after: advance("cancelled", "failed"),
  },
  {
    effect: "waits for a running process",
    work: record(
      [turn, command],
      [
        succeededReport,
        seen("command", {
          outcome: "pending",
          process: "running",
        }),
      ],
    ),
    before: wait("command"),
    after: wait("command"),
  },
  {
    effect: "blocks on an unproven exit",
    work: record([turn], [unverifiableReport]),
    before: block("turn", "exit-unproven", "confirm-exit"),
    after: block("turn", "exit-unproven", "confirm-exit"),
  },
  {
    effect: "blocks on an unknown release",
    work: record([turn], [unknownRelease]),
    before: block("turn", "release-unknown", "confirm-release"),
    after: block("turn", "release-unknown", "confirm-release"),
  },
  {
    effect: "stops blocking on an unknown outcome of an exited process",
    work: record([turn], [unknownReport]),
    before: block("turn", "outcome-unknown", "reattach"),
    after: advance("cancelled"),
  },
  {
    effect: "stops waiting for a pending outcome of an exited process",
    work: record([turn], [pendingReport]),
    before: wait("turn"),
    after: advance("cancelled"),
  },
])(
  "$effect after a cancellation",
  /** Compare the same reports without and with the recorded intent to cancel. */
  function appliesCancellation({ work, before, after }) {
    expectDecision(work, before);

    expectDecision(cancelling(work), after);
  },
);

/** List every order in which the events can arrive. */
function ordersOf(events: readonly WorkObservation[]): WorkObservation[][] {
  if (events.length === 0) {
    return [[]];
  }

  /** Put one event first and arrange the others behind it. */
  function startingWith(first: WorkObservation, position: number) {
    /** Place the chosen event before one order of the others. */
    function behindFirst(others: WorkObservation[]) {
      return [first, ...others];
    }

    return ordersOf(events.toSpliced(position, 1)).map(behindFirst);
  }

  return events.flatMap(startingWith);
}

test(
  "gives the same decision for every order and repetition of the events",
  /** Deliver the start and end of two units in all orders, then repeat each event late. */
  function ignoresOrderAndRepetition() {
    const events = [
      seen("turn", {
        outcome: "pending",
        process: "running",
      }),
      seen("turn"),
      seen("child", {
        outcome: "pending",
        process: "running",
      }),
      seen("child"),
    ];

    const orders = ordersOf(events);

    /** Fail unless all orders of four events are covered. */
    function expectOrderCount(count: number) {
      expect(orders).toHaveLength(count);
    }

    expectOrderCount(24);

    for (const order of orders) {
      expectDecision(record([turn, child], order), advance("completed"));

      for (const repeated of events) {
        expectDecision(record([turn, child], [...order, repeated]), advance("completed"));
      }
    }
  },
);

const reference = "receipt-1";

const runningStage: ObservationResult = {
  state: "running",
};

const unknownStage: ObservationResult = {
  state: "unknown",
};

const completedStage: ObservationResult = {
  state: "completed",
  reference,
};

const failedStage: ObservationResult = {
  state: "failed",
};

const cancelledStage: ObservationResult = {
  state: "cancelled",
};

/** Fail unless the decision gives the stage this state and treats the lease this way. */
function expectTransition(decision: WorkDecision, stage: ObservationResult, releases: boolean) {
  expect(stageObservation(decision, reference)).toStrictEqual(stage);

  expect(releasesLease(decision)).toBe(releases);
}

test.each([
  {
    kind: "a wait without units",
    decision: wait(),
    stage: runningStage,
    releases: false,
  },
  {
    kind: "a wait for a unit",
    decision: wait("turn"),
    stage: runningStage,
    releases: false,
  },
  {
    kind: "a contradiction",
    decision: block("turn", "contradiction", "inspect-host"),
    stage: unknownStage,
    releases: false,
  },
  {
    kind: "an unassociated observation",
    decision: block("stray", "unassociated", "inspect-host"),
    stage: unknownStage,
    releases: false,
  },
  {
    kind: "a missing observation",
    decision: block("turn", "missing", "reattach"),
    stage: unknownStage,
    releases: false,
  },
  {
    kind: "an unproven exit",
    decision: block("turn", "exit-unproven", "confirm-exit"),
    stage: unknownStage,
    releases: false,
  },
  {
    kind: "an unknown outcome",
    decision: block("turn", "outcome-unknown", "reattach"),
    stage: unknownStage,
    releases: false,
  },
  {
    kind: "an unknown release",
    decision: block("turn", "release-unknown", "confirm-release"),
    stage: unknownStage,
    releases: false,
  },
  {
    kind: "a completion without a check",
    decision: advance("completed"),
    stage: completedStage,
    releases: true,
  },
  {
    kind: "a completion with a passed check",
    decision: advance("completed", "passed"),
    stage: completedStage,
    releases: true,
  },
  {
    kind: "a completion with a failed check",
    decision: advance("completed", "failed"),
    stage: failedStage,
    releases: true,
  },
  {
    kind: "a completion with an inconclusive check",
    decision: advance("completed", "inconclusive"),
    stage: failedStage,
    releases: true,
  },
  {
    kind: "a failure",
    decision: advance("failed"),
    stage: failedStage,
    releases: true,
  },
  {
    kind: "a failure with a passed check",
    decision: advance("failed", "passed"),
    stage: failedStage,
    releases: true,
  },
  {
    kind: "a cancellation",
    decision: advance("cancelled"),
    stage: cancelledStage,
    releases: true,
  },
  {
    kind: "a cancellation with a failed check",
    decision: advance("cancelled", "failed"),
    stage: cancelledStage,
    releases: true,
  },
])(
  "translates $kind into the stage state and the lease",
  /** Apply the single transition from a decision to a stage. */
  function translatesDecision({ decision, stage, releases }) {
    expectTransition(decision, stage, releases);
  },
);

/** Record an attempt that used the native work of OpenCode. */
function openCodeWork(observations: readonly WorkObservation[]) {
  return record(
    [
      unit("message-1"),
      unit("session-2:1", {
        kind: "child",
      }),
      unit("shell-3", {
        kind: "command",
        needs: "check",
      }),
    ],
    observations,
  );
}

/** Record an attempt that used a worker of Orca. */
function orcaWork(observations: readonly WorkObservation[]) {
  return record(
    [
      unit("terminal-turn-1"),
      unit("dispatch-2", {
        kind: "worker",
        needs: "check",
      }),
    ],
    observations,
  );
}

/** Drop the native names from a decision so that two hosts can be compared. */
function withoutKeys(decision: WorkDecision) {
  switch (decision.decision) {
    case "advance":
      return decision;

    case "wait":
      return {
        decision: decision.decision,
      };

    case "block":
      return {
        decision: decision.decision,
        reason: decision.reason,
        next: decision.next,
      };
  }
}

/** List the native names that a decision refers to. */
function keysOfDecision(decision: WorkDecision): readonly string[] {
  switch (decision.decision) {
    case "advance":
      return [];

    case "wait":
      return decision.keys;

    case "block":
      return [decision.key];
  }
}

const openCodeEnded = [
  seen("message-1"),
  seen("session-2:1"),
  seen("shell-3", {
    check: "passed",
  }),
];

const orcaEnded = [
  seen("terminal-turn-1"),
  seen("dispatch-2", {
    check: "passed",
    release: "released",
  }),
];

test.each([
  {
    situation: "running work",
    openCode: openCodeWork([
      seen("message-1"),
      seen("session-2:1", {
        outcome: "pending",
        process: "running",
      }),
      seen("shell-3", {
        check: "passed",
      }),
    ]),
    orca: orcaWork([
      seen("terminal-turn-1"),
      seen("dispatch-2", {
        check: "passed",
        process: "running",
      }),
    ]),
    shared: {
      decision: "wait",
    },
    openCodeKeys: ["session-2:1"],
    orcaKeys: ["dispatch-2"],
    stage: runningStage,
    releases: false,
  },
  {
    situation: "ended work",
    openCode: openCodeWork(openCodeEnded),
    orca: orcaWork(orcaEnded),
    shared: advance("completed", "passed"),
    openCodeKeys: [],
    orcaKeys: [],
    stage: completedStage,
    releases: true,
  },
  {
    situation: "repeated and late reports",
    openCode: openCodeWork([
      ...openCodeEnded,
      seen("shell-3", {
        outcome: "pending",
        process: "running",
      }),
      ...openCodeEnded,
    ]),
    orca: orcaWork([
      ...orcaEnded,
      seen("dispatch-2", {
        outcome: "pending",
        process: "running",
        release: "held",
      }),
      ...orcaEnded,
    ]),
    shared: advance("completed", "passed"),
    openCodeKeys: [],
    orcaKeys: [],
    stage: completedStage,
    releases: true,
  },
  {
    situation: "an uncertain stop",
    openCode: cancelling(
      openCodeWork([
        ...openCodeEnded.slice(0, 1),
        seen("session-2:1", {
          outcome: "unknown",
          process: "unverifiable",
        }),
        ...openCodeEnded.slice(2),
      ]),
    ),
    orca: cancelling(
      orcaWork([
        seen("terminal-turn-1"),
        seen("dispatch-2", {
          outcome: "unknown",
          process: "unverifiable",
        }),
      ]),
    ),
    shared: {
      decision: "block",
      reason: "exit-unproven",
      next: "confirm-exit",
    },
    openCodeKeys: ["session-2:1"],
    orcaKeys: ["dispatch-2"],
    stage: unknownStage,
    releases: false,
  },
  {
    situation: "an unconfirmed release",
    openCode: openCodeWork([
      ...openCodeEnded.slice(0, 2),
      seen("shell-3", {
        check: "passed",
        release: "unknown",
      }),
    ]),
    orca: orcaWork([
      seen("terminal-turn-1"),
      seen("dispatch-2", {
        check: "passed",
        release: "unknown",
      }),
    ]),
    shared: {
      decision: "block",
      reason: "release-unknown",
      next: "confirm-release",
    },
    openCodeKeys: ["shell-3"],
    orcaKeys: ["dispatch-2"],
    stage: unknownStage,
    releases: false,
  },
])(
  "decides equally for both hosts on $situation",
  /** Compare progression, stage state and lease while each host keeps its own names. */
  function treatsHostsEqually({ openCode, orca, shared, openCodeKeys, orcaKeys, stage, releases }) {
    /** Fail unless one host reaches the shared outcome and names its own units. */
    function expectHost(work: WorkRecord, keys: readonly string[]) {
      const decision = decideWork(work);

      expect(withoutKeys(decision)).toStrictEqual(shared);

      expect(keysOfDecision(decision)).toStrictEqual(keys);

      expectTransition(decision, stage, releases);
    }

    expectHost(openCode, openCodeKeys);

    expectHost(orca, orcaKeys);
  },
);
