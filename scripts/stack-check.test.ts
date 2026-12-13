import { expect, it, vi } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { checkQuery, runStackCheck } from "./stack-check.ts";

it.effect("times out a stalled query at ten seconds", () =>
  Effect.gen(function* () {
    const fiber = yield* checkQuery(Effect.never).pipe(Effect.flip, Effect.forkChild);

    yield* TestClock.adjust(9999);
    expect(fiber.pollUnsafe()).toBeUndefined();

    yield* TestClock.adjust(1);
    expect((yield* Fiber.join(fiber))._tag).toBe("TimeoutError");
  }),
);

it.each([
  [true, false, false],
  [true, true, false],
  [true, true, true],
  [true, false, true],
  [false, true, true],
  [false, true, false],
  [false, false, true],
])("preserves failures in order (check %s, shutdown %s, dispose %s)", async (a, b, c) => {
  const errors = [a, b, c].map((fail, i) => (fail ? new Error(String(i)) : undefined));
  const phases: number[] = [];

  const phase = (i: number) => async () => {
    phases.push(i);
    if (errors[i]) throw errors[i];
  };

  const result = runStackCheck({ check: phase(0), shutdown: phase(1), dispose: phase(2) });
  const expected = errors.filter(Boolean);

  if (expected.length === 1) await expect(result).rejects.toBe(expected[0]);
  else await expect(result).rejects.toMatchObject({ name: "AggregateError", errors: expected });

  expect(phases).toEqual([0, 1, 2]);
});

it.each([true, false])("clears the deadline (cleanup fails: %s)", async (fail) => {
  vi.useFakeTimers();

  try {
    const pass = async () => {};
    const result = runStackCheck({
      check: pass,
      shutdown: pass,
      dispose: async () => {
        if (fail) throw new Error("dispose");
      },
    });

    if (fail) await expect(result).rejects.toThrow("dispose");
    else await result;

    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["check", "shutdown", "dispose"])(
  "bounds a stalled %s including cleanup",
  async (phase) => {
    vi.useFakeTimers();

    try {
      const exit = vi.spyOn(process, "exit").mockImplementation(() => {
        throw new Error("exit");
      });
      vi.spyOn(console, "error").mockImplementation(() => {});

      const gate = Promise.withResolvers<void>();
      const pass = async () => {};
      const wait = () => gate.promise;

      const result = runStackCheck({
        check: phase === "check" ? wait : pass,
        shutdown: phase === "shutdown" ? wait : pass,
        dispose: phase === "dispose" ? wait : pass,
      });

      await vi.advanceTimersByTimeAsync(59999);
      expect(exit).not.toHaveBeenCalled();

      await expect(vi.advanceTimersByTimeAsync(1)).rejects.toThrow("exit");
      expect(exit).toHaveBeenCalledWith(1);

      gate.resolve();
      await result;

      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  },
);
