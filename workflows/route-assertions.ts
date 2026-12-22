import type { Result } from "effect";
import { expect } from "vitest";

/**
 * Require rejection without depending on a schema decoder's message.
 * @param observed - Outcome of the single attempted operation.
 * @param expected - The failure tag required for an invalid input.
 * @returns Nothing when the values agree; throws on a mismatch.
 */
export function expectRejection(observed: Result.Result<unknown, unknown>, expected: "Failure") {
  expect(observed._tag).toBe(expected);
}

/**
 * Require the specific replay or validation failure named by the scenario.
 * @param observed - Result of applying the proposed change to the recorded history.
 * @param expected - The distinguishing part of the error message.
 * @returns Nothing when the values agree; throws on a mismatch.
 */
export function expectRouteError(observed: Result.Result<unknown, unknown>, expected: string) {
  expect(observed).toMatchObject({
    _tag: "Failure",
    failure: {
      message: expect.stringContaining(expected),
    },
  });
}
