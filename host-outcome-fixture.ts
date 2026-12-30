import { expect } from "vitest";
import type { OwnerAuthority } from "./owner-fixture.ts";

/** Receive the writes that arrived at the host, or their number. */
type ArrivedWrites =
  /** Receive their number. */
  | number
  /** Receive the writes themselves. */
  | readonly unknown[];

/** Count the writes in either form. */
function countOf(writes: ArrivedWrites) {
  return typeof writes === "number" ? writes : writes.length;
}

/**
 * Require a refusal for this reason, with nothing written at the host and an absent operation.
 * @param writes Writes that arrived at the host, or their number.
 * @param receipt Receipt of the call.
 * @param rows Stored operations of the test.
 * @param reason Expected reason.
 */
export function expectUnsentRefusal(
  writes: ArrivedWrites,
  receipt: unknown,
  rows: unknown,
  reason: string,
) {
  expect(countOf(writes)).toBe(0);

  expect(receipt).toMatchObject({
    result: "refused",
    reason,
    operationId: null,
  });

  expect(rows).toMatchObject([
    {
      state: "absent",
    },
  ]);
}

/**
 * Require one write at the host and a receipt that names the approved operation.
 * @param writes Writes that arrived at the host, or their number.
 * @param receipt Receipt of the call.
 * @param authority Consumed approval of the write.
 */
export function expectPublishedOnce(
  writes: ArrivedWrites,
  receipt: unknown,
  { grant }: OwnerAuthority,
) {
  expect(countOf(writes)).toBe(1);

  expect(receipt).toMatchObject({
    result: "published",
    operationId: grant,
  });
}
