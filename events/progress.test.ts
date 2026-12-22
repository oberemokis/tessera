import { Schema as S } from "effect";
import { expect, it } from "vitest";
import { Key } from "../core/guided.ts";
import {
  Change,
  cursor,
  cursorPosition,
  mismatchedCursor,
  resumeAfter,
  Snapshot,
  type RunKey,
} from "./progress.ts";

/** Decode the identity of one requested stream. */
function stream(projectId: string, runId: string) {
  return S.decodeUnknownSync(Key)({
    projectId,
    runId,
    executionId: "EXEC-2",
  });
}

/** Decode a change at sequence three, replacing any identity the scenario varies. */
function changeAtThree(
  replacement: {
    /** Replace the project that owns the payload. */
    projectId?: string;
    /** Replace the run that the payload describes. */
    runId?: string;
  } = {},
) {
  return S.decodeUnknownSync(Change)({
    schemaVersion: 1,
    projectId: "PROJECT-a",
    runId: "RUN-1",
    sequence: 3,
    executionId: "EXEC-2",
    kind: "ExecutionStarted",
    ...replacement,
  });
}

/** Decode a complete view of the run committed at sequence three. */
function snapshotAtThree() {
  return S.decodeUnknownSync(Snapshot)({
    schemaVersion: 1,
    projectId: "PROJECT-a",
    runId: "RUN-1",
    sequence: 3,
    cursor: "PROJECT-a:RUN-1:3",
    executions: [
      {
        executionId: "EXEC-2",
        status: "running",
      },
    ],
  });
}

const requested = stream("PROJECT-a", "RUN-1");

it(
  "formats a cursor as project, run and sequence",
  /** The position is written as three colon-separated parts. */
  function verifyCursorFormat() {
    const formatted = cursor(requested, 3);

    expectCursorText(formatted, "PROJECT-a:RUN-1:3");
  },
);

/** The formatted cursor equals the expected wire text. */
function expectCursorText(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

it.each<[string, RunKey, Change | Snapshot, string, boolean]>([
  ["a change agreeing with both", requested, changeAtThree(), "PROJECT-a:RUN-1:3", false],
  ["a snapshot agreeing with both", requested, snapshotAtThree(), "PROJECT-a:RUN-1:3", false],
  [
    "a payload from another project",
    requested,
    changeAtThree({
      projectId: "PROJECT-b",
    }),
    "PROJECT-a:RUN-1:3",
    true,
  ],
  [
    "a payload from another run",
    requested,
    changeAtThree({
      runId: "RUN-2",
    }),
    "PROJECT-a:RUN-1:3",
    true,
  ],
  [
    "a requested stream in another project",
    stream("PROJECT-b", "RUN-1"),
    changeAtThree(),
    "PROJECT-a:RUN-1:3",
    true,
  ],
  [
    "a requested stream for another run",
    stream("PROJECT-a", "RUN-2"),
    changeAtThree(),
    "PROJECT-a:RUN-1:3",
    true,
  ],
  ["an ID with another sequence", requested, changeAtThree(), "PROJECT-a:RUN-1:4", true],
  ["an ID with a leading zero", requested, changeAtThree(), "PROJECT-a:RUN-1:03", true],
])(
  "detects a cursor mismatch for %s",
  /** A frame ID must reproduce both the payload identity and the requested stream. */
  function verifyFrameIdentity(_frame, run, data, id, expected) {
    const mismatched = mismatchedCursor(run, data, id);

    expectMismatchVerdict(mismatched, expected);
  },
);

/** The frame is rejected exactly when an identity or the sequence disagrees. */
function expectMismatchVerdict(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

it.each<[string, string, number | undefined]>([
  ["a canonical cursor", "PROJECT-a:RUN-1:3", 3],
  ["the position before the first change", "PROJECT-a:RUN-1:0", 0],
  ["a foreign run", "PROJECT-a:RUN-2:3", undefined],
  ["a leading zero", "PROJECT-a:RUN-1:03", undefined],
  ["a negative sequence", "PROJECT-a:RUN-1:-1", undefined],
  ["an unsafe integer", "PROJECT-a:RUN-1:9007199254740992", undefined],
  ["an empty string", "", undefined],
  ["trailing text", "PROJECT-a:RUN-1:3x", undefined],
])(
  "reads the cursor position from %s",
  /** Only a canonical cursor of the requested run yields a sequence. */
  function verifyCursorPosition(_cursor, id, expected) {
    const position = cursorPosition(requested, id);

    expectPosition(position, expected);
  },
);

/** The parsed sequence matches, or is absent for a rejected cursor. */
function expectPosition(observed: number | undefined, expected: number | undefined) {
  expect(observed).toBe(expected);
}

it.each<[string, string, number | undefined]>([
  ["before", "PROJECT-a:RUN-1:2", 2],
  ["at", "PROJECT-a:RUN-1:3", 3],
  ["past", "PROJECT-a:RUN-1:4", undefined],
])(
  "bounds resumption for a cursor %s the committed head",
  /** A client can resume only from a position the server has committed. */
  function verifyResumeBound(_relation, id, expected) {
    const head = snapshotAtThree();

    const resumed = resumeAfter(head, id);

    expectPosition(resumed, expected);
  },
);
