import { expect } from "vitest";

/**
 * Verify that the worker stopped at the intended crash point or finished recovery.
 * @param observed - Exit code after the restart worker closed.
 * @param expected - Code assigned to this boundary by the workflow scenario.
 * @returns Nothing; a different exit code fails the scenario.
 */
export function expectWorkerExit(observed: number, expected: number) {
  expect(observed).toBe(expected);
}
