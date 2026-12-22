import { expect, it, vi } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { checkQuery, runStackCheck } from "./stack-check.ts";

it.effect(
  "times out a stalled query at ten seconds",
  /** A stalled query times out at exactly ten seconds. */
  function timeOutStalledQuery() {
    return Effect.gen(
      /** Probe a stalled query one millisecond before and at its ten-second deadline. */
      function* probeQueryDeadline() {
        const fiber = yield* checkQuery(Effect.never).pipe(Effect.flip, Effect.forkChild);

        yield* TestClock.adjust(9999);

        expectQueryStillPending(fiber.pollUnsafe(), undefined);

        yield* TestClock.adjust(1);

        expectTenSecondTimeout((yield* Fiber.join(fiber))._tag, "TimeoutError");
      },
    );
  },
);

/** The stalled query remains pending after 9,999 milliseconds. */
function expectQueryStillPending(observed: unknown, expected: undefined) {
  expect(observed).toBe(expected);
}

/** The query reports a timeout error at exactly ten seconds. */
function expectTenSecondTimeout(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

it.each([
  [true, false, false],
  [true, true, false],
  [true, true, true],
  [true, false, true],
  [false, true, true],
  [false, true, false],
  [false, false, true],
])(
  "preserves failures in order (check %s, shutdown %s, dispose %s)",
  /** The stack check preserves individual failures and orders multiple failures by phase. */
  async function preservePhaseFailureOrder(a, b, c) {
    /** Return an error bearing the phase index only for failing phases. */
    function makeIndexedPhaseError(fail: boolean, i: number) {
      return fail ? new Error(String(i)) : undefined;
    }

    /** Assign errors to failing phases while preserving positions for successful phases. */
    function buildPhaseErrors() {
      return [a, b, c].map(makeIndexedPhaseError);
    }

    const errors = buildPhaseErrors();

    const phases: number[] = [];

    /** Create a phase that records its index and throws any assigned error. */
    const phase = (i: number) =>
      /** Record the phase index before throwing any error assigned to that phase. */
      async function recordPhaseAttempt() {
        phases.push(i);

        if (errors[i]) {
          throw errors[i];
        }
      };

    const result = runStackCheck({
      check: phase(0),
      shutdown: phase(1),
      dispose: phase(2),
    });

    /** Discard successful phases without a recorded error. */
    function phaseFailed(error: (typeof errors)[number]) {
      return Boolean(error);
    }

    /** Keep errors in execution order and omit successful phases. */
    function phaseFailures() {
      return errors.filter(phaseFailed);
    }

    const expected = phaseFailures();

    if (expected.length === 1) {
      await expectOriginalPhaseError(result, expected[0]);
    } else {
      await expectOrderedAggregateError(result, {
        name: "AggregateError",
        errors: expected,
      });
    }

    expectAllPhasesInOrder(phases, [0, 1, 2]);
  },
);

/** A single failure rejects the stack check with the original error object. */
async function expectOriginalPhaseError(observed: Promise<void>, expected: unknown) {
  await expect(observed).rejects.toBe(expected);
}

/** Multiple failures produce one aggregate error containing the original errors in phase order. */
async function expectOrderedAggregateError(observed: Promise<void>, expected: object) {
  await expect(observed).rejects.toMatchObject(expected);
}

/** The check, shutdown, and disposal each run once in that order despite failures. */
function expectAllPhasesInOrder(observed: readonly number[], expected: readonly number[]) {
  expect(observed).toEqual(expected);
}

it.each([true, false])(
  "clears the deadline (cleanup fails: %s)",
  /** The stack check clears its deadline whether disposal succeeds or fails. */
  async function clearDeadlineAfterDisposal(fail) {
    vi.useFakeTimers();

    try {
      /** Simulate a successful check or shutdown without doing any work. */
      const pass = async () => {};

      const result = runStackCheck({
        check: pass,
        shutdown: pass,

        /** Fail disposal only when the test requests a cleanup failure. */
        dispose: async () => {
          if (fail) {
            throw new Error("dispose");
          }
        },
      });

      if (fail) {
        await expectDisposalFailure(result, "dispose");
      } else {
        await result;
      }

      expectDeadlineCleared(vi.getTimerCount(), 0);
    } finally {
      vi.useRealTimers();
    }
  },
);

/** The stack check reports the disposal error when cleanup fails. */
async function expectDisposalFailure(observed: Promise<void>, expected: string) {
  await expect(observed).rejects.toThrow(expected);
}

/** The stack check leaves no timers after successful or failed disposal. */
function expectDeadlineCleared(observed: number, expected: number) {
  expect(observed).toBe(expected);
}

it.each(["check", "shutdown", "dispose"])(
  "bounds a stalled %s including cleanup",

  /** A stall during checking, shutdown, or disposal triggers exit after 60 seconds. */
  async function enforceStackDeadline(phase) {
    vi.useFakeTimers();

    try {
      const exit = vi.spyOn(process, "exit").mockImplementation(
        /** Throw an exit error instead of terminating the test process. */
        function simulateProcessExit() {
          throw new Error("exit");
        },
      );

      vi.spyOn(console, "error").mockImplementation(
        /** Suppress console error output during the stalled phase test. */
        function suppressDeadlineErrors() {},
      );

      const gate = Promise.withResolvers<void>();

      /** Simulate success for each phase that does not stall. */
      const pass = async () => {};

      /** Keep the selected phase pending until the test releases it. */
      const wait = () => gate.promise;

      const result = runStackCheck({
        check: phase === "check" ? wait : pass,
        shutdown: phase === "shutdown" ? wait : pass,
        dispose: phase === "dispose" ? wait : pass,
      });

      await vi.advanceTimersByTimeAsync(59999);

      expectNoEarlyExit(exit, 0);

      await expectExitAtDeadline(vi.advanceTimersByTimeAsync(1), "exit");

      expectFailureExitCode(exit, 1);

      gate.resolve();

      await result;

      expectNoTimersAfterRelease(vi.getTimerCount(), 0);
    } finally {
      vi.useRealTimers();
    }
  },
);

/** The process receives no exit request during the first 59,999 milliseconds. */
function expectNoEarlyExit(observed: unknown, expected: number) {
  expect(observed).toHaveBeenCalledTimes(expected);
}

/** Advancing the clock to 60 seconds triggers the simulated exit error. */
async function expectExitAtDeadline(observed: Promise<unknown>, expected: string) {
  await expect(observed).rejects.toThrow(expected);
}

/** The stack check requests exit code 1 when the deadline expires. */
function expectFailureExitCode(observed: unknown, expected: number) {
  expect(observed).toHaveBeenCalledWith(expected);
}

/** The stack check leaves no timers after the stalled phase finishes. */
function expectNoTimersAfterRelease(observed: number, expected: number) {
  expect(observed).toBe(expected);
}
