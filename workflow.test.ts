import { beforeEach, expect, it, vi } from "vitest";
import { continueWith, runWorkflow, type NextStep } from "./workflow.ts";

const boundary = vi.hoisted(
  /** Create the recording DBOS boundary before the hoisted module mock reads it. */
  function createDbosBoundary() {
    const trace: unknown[][] = [];

    const steps: (() => Promise<unknown>)[] = [];

    const recordedResults: string[] = [];

    const sleepFailures: Error[] = [];

    const stepLimit = 10;

    /** Fail a scenario whose loop never stops and name the cause. */
    function rejectRunawayLoop() {
      // The fakes settle in microtasks, so the test timeout cannot interrupt an endless loop.
      if (steps.length >= stepLimit) {
        const failure = new Error(`The workflow started more than ${stepLimit} steps`);
        failure.name = "RunawayWorkflowError";

        throw failure;
      }
    }

    /** Return the next recorded result, or execute the step when none remains. */
    function replayOrExecute(step: () => Promise<unknown>) {
      // DBOS does not call the callback of a step whose result it already recorded.
      if (recordedResults.length > 0) {
        return recordedResults.shift();
      }

      return step();
    }

    /** Record the start and successful finish of a step and retain its callback. */
    async function runStep(step: () => Promise<unknown>, options: object) {
      rejectRunawayLoop();

      trace.push(["step", options]);
      steps.push(step);

      const result = await replayOrExecute(step);
      trace.push(["step finished"]);

      return result;
    }

    /** Record the durable wait only after it completes, then apply any scripted failure. */
    async function recordCompletedSleep(milliseconds: number) {
      // A caller that does not await the sleep starts its next step before this record.
      await Promise.resolve();

      trace.push(["sleep", milliseconds]);

      const failure = sleepFailures.shift();
      if (failure) {
        throw failure;
      }
    }

    return {
      trace,
      steps,
      recordedResults,
      sleepFailures,
      DBOS: {
        runStep,
        sleep: recordCompletedSleep,
      },
    };
  },
);

vi.mock(
  "@dbos-inc/dbos-sdk",
  /** Replace the durable runtime with the recording boundary. */
  function supplyDbosBoundary() {
    return {
      DBOS: boundary.DBOS,
    };
  },
);

beforeEach(
  /** Start each scenario with no effects, callbacks, recorded results or sleep failures. */
  function resetBoundary() {
    boundary.trace.length = 0;
    boundary.steps.length = 0;
    boundary.recordedResults.length = 0;
    boundary.sleepFailures.length = 0;
  },
);

/** The effect recorded when a step starts with the required DBOS options. */
const stepStarted = [
  "step",
  {
    name: "advance",
    retriesAllowed: false,
  },
];

/** The effect recorded when a step returns its result to the workflow. */
const stepFinished = ["step finished"];

/** Next steps by current ticket. The last ticket has no entry, so the run stops there. */
const decisions = new Map<string, NextStep<string>>([
  [
    "queued",
    {
      ticket: "polling",
      delay: 250,
    },
  ],
  [
    "polling",
    {
      ticket: "draining",
      delay: 0,
    },
  ],
  [
    "draining",
    {
      ticket: "finished",
    },
  ],
]);

/** Record which ticket the step advanced and return a result tied to it. */
async function execute(ticket: string) {
  boundary.trace.push(["execute", ticket]);

  return `${ticket} result`;
}

/** Record the decision inputs and answer with the scripted next step. */
function decideScripted(current: string, result: string) {
  boundary.trace.push(["decide", current, result]);

  return decisions.get(current);
}

it(
  "orders each step, decision and durable sleep",
  /** Every defined delay sleeps before the next step, and an absent decision stops the run. */
  async function verifyEffectOrder() {
    await runWorkflow("queued", execute, decideScripted);

    expectEffects(boundary.trace, [
      stepStarted,
      ["execute", "queued"],
      stepFinished,
      ["decide", "queued", "queued result"],
      ["sleep", 250],
      stepStarted,
      ["execute", "polling"],
      stepFinished,
      ["decide", "polling", "polling result"],
      ["sleep", 0],
      stepStarted,
      ["execute", "draining"],
      stepFinished,
      ["decide", "draining", "draining result"],
      stepStarted,
      ["execute", "finished"],
      stepFinished,
      ["decide", "finished", "finished result"],
    ]);
  },
);

it(
  "repeats decisions and sleeps for recorded steps without executing them",
  /** Recovery replays three recorded results, then executes only the remaining ticket. */
  async function verifyRecovery() {
    boundary.recordedResults.push("queued recorded", "polling recorded", "draining recorded");

    await runWorkflow("queued", execute, decideScripted);

    expectEffects(boundary.trace, [
      stepStarted,
      stepFinished,
      ["decide", "queued", "queued recorded"],
      ["sleep", 250],
      stepStarted,
      stepFinished,
      ["decide", "polling", "polling recorded"],
      ["sleep", 0],
      stepStarted,
      stepFinished,
      ["decide", "draining", "draining recorded"],
      stepStarted,
      ["execute", "finished"],
      stepFinished,
      ["decide", "finished", "finished result"],
    ]);
  },
);

/** The workflow produces exactly these effects, with no extra keys or entries. */
function expectEffects(observed: readonly unknown[], expected: readonly unknown[]) {
  expect(observed).toStrictEqual(expected);
}

it(
  "binds each step callback to its starting ticket",
  /** The first callback still advances its own ticket after the cursor has moved. */
  async function verifyBoundTicket() {
    /** Move from the first ticket to the second, then stop. */
    function decide(current: string) {
      if (current === "first") {
        return continueWith("second");
      }

      return undefined;
    }

    await runWorkflow("first", execute, decide);

    const [firstStep] = boundary.steps;

    const lateResult = await firstStep?.();

    expectStartingTicketResult(lateResult, "first result");
  },
);

/** The callback returns the result of the ticket that started its step. */
function expectStartingTicketResult(observed: unknown, expected: string) {
  expect(observed).toBe(expected);
}

it(
  "runs a new step when a decision repeats the ticket",
  /** Waiting for outside progress starts another step with the unchanged ticket. */
  async function verifyRepeatedTicket() {
    const waits: NextStep<string>[] = [
      {
        ticket: "observing",
        delay: 500,
      },
    ];

    /** Wait once with the same ticket, then stop. */
    function decide() {
      return waits.shift();
    }

    await runWorkflow("observing", execute, decide);

    expectEffects(boundary.trace, [
      stepStarted,
      ["execute", "observing"],
      stepFinished,
      ["sleep", 500],
      stepStarted,
      ["execute", "observing"],
      stepFinished,
    ]);
  },
);

it(
  "rejects with the step failure and performs no further effects",
  /** A failed step skips the decision, the sleep and any later step. */
  async function verifyStepFailure() {
    const failure = new Error("step failed");

    /** Record the attempt and fail the step. */
    async function failStep(ticket: string): Promise<string> {
      boundary.trace.push(["execute", ticket]);

      throw failure;
    }

    /** Record an unexpected decision and stop the run. */
    function decide(current: string, result: string) {
      boundary.trace.push(["decide", current, result]);

      return undefined;
    }

    const run = runWorkflow("first", failStep, decide);

    await expectRejection(run, failure);

    expectEffects(boundary.trace, [stepStarted, ["execute", "first"]]);
  },
);

/** The workflow rejects with the identical error object. */
async function expectRejection(observed: Promise<void>, expected: Error) {
  await expect(observed).rejects.toBe(expected);
}

it(
  "rejects with the sleep failure and starts no further step",
  /** A failed durable sleep reaches the caller before the cursor advances. */
  async function verifySleepFailure() {
    const failure = new Error("sleep failed");
    boundary.sleepFailures.push(failure);

    const run = runWorkflow("queued", execute, decideScripted);

    await expectRejection(run, failure);

    expectEffects(boundary.trace, [
      stepStarted,
      ["execute", "queued"],
      stepFinished,
      ["decide", "queued", "queued result"],
      ["sleep", 250],
    ]);
  },
);

it(
  "rejects with the decision failure and starts no further step",
  /** A throwing decision reaches the caller without a sleep or a second step. */
  async function verifyDecisionFailure() {
    const failure = new Error("decision failed");

    /** Record the decision inputs and fail the decision. */
    function failDecision(current: string, result: string): NextStep<string> {
      boundary.trace.push(["decide", current, result]);

      throw failure;
    }

    const run = runWorkflow("first", execute, failDecision);

    await expectRejection(run, failure);

    expectEffects(boundary.trace, [
      stepStarted,
      ["execute", "first"],
      stepFinished,
      ["decide", "first", "first result"],
    ]);
  },
);

it(
  "continues with only the ticket",
  /** An immediate continuation carries no delay key. */
  function verifyImmediateContinuation() {
    const next = continueWith("next");

    expectImmediateStep(next, {
      ticket: "next",
    });
  },
);

/** The next step holds the ticket and omits the delay entirely. */
function expectImmediateStep(observed: NextStep<string>, expected: NextStep<string>) {
  expect(observed).toStrictEqual(expected);
}
