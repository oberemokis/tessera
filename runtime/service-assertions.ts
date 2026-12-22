import { expect } from "vitest";

/**
 * Check the total model calls or prompt responses across retries and recovery.
 * @param observed - The service counter read after the action.
 * @param expected - The total allowed by the scenario across all clients.
 * @returns Nothing; a missing or extra call fails the scenario.
 */
export function expectServiceCount(observed: number, expected: number) {
  expect(observed).toBe(expected);
}
