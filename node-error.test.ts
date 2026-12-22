import { expect, it } from "vitest";
import { thrownBy } from "./failure-fixture.ts";
import { hasNodeCode, missingAsNull } from "./node-error.ts";

/**
 * Build the error shape Node reports for system calls and child processes.
 * @param code System error name or numeric exit status.
 * @returns An Error carrying that code.
 */
function nodeError(code: Parameters<typeof hasNodeCode>[1]) {
  return Object.assign(new Error("node failure"), {
    code,
  });
}

it.each<[string, unknown, Parameters<typeof hasNodeCode>[1], boolean]>([
  ["a matching error name", nodeError("ENOENT"), "ENOENT", true],
  ["a matching exit status", nodeError(44), 44, true],
  ["another error name", nodeError("EACCES"), "ENOENT", false],
  ["another exit status", nodeError(45), 44, false],
  ["a numeric code against text", nodeError(44), "44", false],
  ["a text code against a number", nodeError("44"), 44, false],
  [
    "a plain object",
    {
      code: "ENOENT",
    },
    "ENOENT",
    false,
  ],
  ["an Error without a code", new Error("node failure"), "ENOENT", false],
  ["undefined", undefined, "ENOENT", false],
  ["null", null, "ENOENT", false],
])(
  "recognizes only an Error with the exact code: %s",
  /** Match one thrown value against the expected name or exit status. */
  function verifyCodeMatch(_label, error, code, expected) {
    const matched = hasNodeCode(error, code);

    expectMatch(matched, expected);
  },
);

/** The value counts as the Node error only when expected. */
function expectMatch(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

it(
  "reports a missing entry as null",
  /** ENOENT means the entry is absent. */
  function verifyMissingEntry() {
    const entry = missingAsNull(nodeError("ENOENT"));

    expectAbsent(entry, null);
  },
);

/** A missing entry is null rather than undefined or a failure. */
function expectAbsent(observed: unknown, expected: null) {
  expect(observed).toBe(expected);
}

it.each<[string, unknown]>([
  ["another system error", nodeError("EACCES")],
  ["a path that runs through a file", nodeError("ENOTDIR")],
  ["an Error without a code", new Error("node failure")],
  [
    "a value that is not an Error",
    {
      code: "ENOENT",
    },
  ],
  ["undefined", undefined],
  ["null", null],
])(
  "rethrows %s unchanged",
  /** Every failure except a real ENOENT error reaches the caller as the same value. */
  function verifyRethrow(_label, failure) {
    /** Translate the lookup failure under test. */
    function translate() {
      return missingAsNull(failure);
    }

    const thrown = thrownBy(translate);

    expectSameFailure(thrown, failure);
  },
);

/** The original value escapes without being wrapped or copied. */
function expectSameFailure(observed: unknown, expected: unknown) {
  expect(observed).toBe(expected);
}
