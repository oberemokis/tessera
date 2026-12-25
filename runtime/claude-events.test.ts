import { expect, test } from "vitest";
import { type Ending, readEnding } from "./claude-events.ts";

/** The session of the attempt that the reader expects. */
const session = "3f1c2a9e-5b7d-4c1a-9e2f-8a6b4d0c7e11";

/** A session that belongs to other work. */
const otherSession = "9d4e7b20-1a3c-4f5e-8b6d-2c9a0f1e3d55";

/** The identifier of the result event. */
const resultId = "c8a51f3b-7e92-4d06-a1b4-5f3c9e0d2a77";

/** The identifier of a further result event. */
const otherResultId = "1b6f0d4a-2e8c-4a93-b7d5-9c3e6f1a8b20";

/** The tools that the stage expects. */
const granted: readonly string[] = ["Edit", "Read", "Write"];

const completedEnding: Ending = {
  state: "completed",
  reference: `${session}:${resultId}`,
};

const failedEnding: Ending = {
  state: "failed",
};

const cancelledEnding: Ending = {
  state: "cancelled",
};

const openEnding: Ending = {
  state: "open",
};

/** Keys of an event. A key with the value `undefined` is not written. */
type Fields = Readonly<Record<string, unknown>>;

/** Write one event as its line of the file, with the line feed. */
function eventLine(event: Fields): string {
  return `${JSON.stringify(event)}\n`;
}

/** Write the first event of a child, changed only where stated. */
function firstLine(changes: Fields = {}): string {
  return eventLine({
    type: "system",
    subtype: "init",
    session_id: session,
    tools: granted,
    mcp_servers: [],
    model: "claude-haiku-5-5",
    claude_code_version: "2.1.358",
    ...changes,
  });
}

/** Write the result event of a success, changed only where stated. */
function resultLine(changes: Fields = {}): string {
  return eventLine({
    type: "result",
    subtype: "success",
    is_error: false,
    terminal_reason: "completed",
    session_id: session,
    uuid: resultId,
    result: "The answer of the agent.",
    ...changes,
  });
}

/** Write an assistant event with one text. */
function replyLine(text = "I read the file.", changes: Fields = {}): string {
  return eventLine({
    type: "assistant",
    session_id: session,
    message: {
      role: "assistant",
      content: [
        {
          type: "text",
          text,
        },
      ],
    },
    ...changes,
  });
}

/** A user event, which carries the answer of a tool. */
const toolAnswerLine = eventLine({
  type: "user",
  session_id: session,
  message: {
    role: "user",
    content: [],
  },
});

/** A system event of another subtype than the first one. */
const noticeLine = eventLine({
  type: "system",
  subtype: "permission_denied",
  session_id: session,
  tool_name: "Write",
});

/** An event of a type that nobody knows yet. */
const unknownLine = eventLine({
  type: "event_of_tomorrow",
  payload: {
    depth: 1,
  },
});

/** The file of a successful attempt, without any defect. */
const soundFile = firstLine() + replyLine() + resultLine();

/** Read a file as the attempt of the expected session. */
function readAttempt(text: string, tools: readonly string[] = granted): Ending {
  return readEnding(text, {
    session,
    tools,
  });
}

// 1. Completed

/** A file that reports a success. */
type CompletedRow = {
  /** Name the content of the file. */
  readonly file: string;

  /** The text of the file. */
  readonly text: string;
};

const completedRows: readonly CompletedRow[] = [
  {
    file: "the first event, a reply and the result",
    text: soundFile,
  },
  {
    file: "unknown event types and unknown keys between the first and the last line",
    text: [
      firstLine(),
      replyLine("I read the file.", {
        key_of_tomorrow: true,
      }),
      toolAnswerLine,
      noticeLine,
      unknownLine,
      resultLine(),
    ].join(""),
  },
];

test.each(completedRows)(
  "completes for $file",

  /** Compare the whole ending, which names the result and not the answer. */
  function completesAttempt({ text }) {
    const ending = readAttempt(text);

    expect(ending).toEqual(completedEnding);
  },
);

test(
  "names the session and the result event in the reference",

  /** Read an attempt with other identifiers than every other case. */
  function namesItsOwnIdentifiers() {
    const text =
      firstLine({
        session_id: otherSession,
      }) +
      resultLine({
        session_id: otherSession,
        uuid: otherResultId,
        result: "Another answer.",
      });

    const ending = readEnding(text, {
      session: otherSession,
      tools: granted,
    });

    expect(ending).toEqual({
      state: "completed",
      reference: `${otherSession}:${otherResultId}`,
    });
  },
);

// 2. Open

/** A file that does not report an end yet. */
type OpenRow = {
  /** Name the content of the file. */
  readonly file: string;

  /** The text of the file. */
  readonly text: string;
};

const openRows: readonly OpenRow[] = [
  {
    file: "an empty text",
    text: "",
  },
  {
    file: "the first event alone",
    text: firstLine(),
  },
  {
    file: "a file that ends in half a result line",
    text: firstLine() + replyLine() + resultLine().slice(0, 40),
  },
  {
    file: "a whole result without its line feed",
    text: firstLine() + replyLine() + resultLine().slice(0, -1),
  },
];

test.each(openRows)(
  "stays open for $file",

  /** Read the unfinished file beside the finished one. */
  function staysOpen({ text }) {
    const endings = {
      unfinished: readAttempt(text),
      finished: readAttempt(soundFile),
    };

    expect(endings).toEqual({
      unfinished: openEnding,
      finished: completedEnding,
    });
  },
);

// 3. Failed and 4. Cancelled

/** A result event that reports no success. */
type RefusedResultRow = {
  /** Name the difference to the result of a success. */
  readonly defect: string;

  /** The keys of the result that differ. */
  readonly changes: Fields;

  /** The ending that the file reports. */
  readonly expected: Ending;
};

const refusedResultRows: readonly RefusedResultRow[] = [
  {
    defect: "the ending of an unknown model",
    changes: {
      is_error: true,
      terminal_reason: "api_error",
      api_error_status: 404,
    },
    expected: failedEnding,
  },
  {
    defect: "is_error with every other field of a success",
    changes: {
      is_error: true,
    },
    expected: failedEnding,
  },
  {
    defect: "another subtype",
    changes: {
      subtype: "error_max_budget_usd",
    },
    expected: failedEnding,
  },
  {
    defect: "another terminal_reason",
    changes: {
      terminal_reason: "budget_exhausted",
    },
    expected: failedEnding,
  },
  {
    defect: "a terminal_reason that does not begin with aborted",
    changes: {
      terminal_reason: "stream_aborted",
    },
    expected: failedEnding,
  },
  {
    defect: "no uuid",
    changes: {
      uuid: undefined,
    },
    expected: failedEnding,
  },
  {
    defect: "an empty uuid",
    changes: {
      uuid: "",
    },
    expected: failedEnding,
  },
  {
    defect: "an interrupted stream",
    changes: {
      subtype: "error_during_execution",
      is_error: true,
      terminal_reason: "aborted_streaming",
    },
    expected: cancelledEnding,
  },
  {
    defect: "an interrupted tool",
    changes: {
      subtype: "error_during_execution",
      is_error: true,
      terminal_reason: "aborted_tools",
    },
    expected: cancelledEnding,
  },
];

test.each(refusedResultRows)(
  "reports $expected.state for $defect",

  /** Read the refused result beside the successful one. */
  function refusesResult({ changes, expected }) {
    const endings = {
      defective: readAttempt(firstLine() + replyLine() + resultLine(changes)),
      sound: readAttempt(soundFile),
    };

    expect(endings).toEqual({
      defective: expected,
      sound: completedEnding,
    });
  },
);

// 5. Foreign and 7. Order and repetition

/** A file whose events do not belong together. */
type RefusedFileRow = {
  /** Name the defect of the file. */
  readonly defect: string;

  /** The text of the file. */
  readonly text: string;
};

const foreignFileRows: readonly RefusedFileRow[] = [
  {
    defect: "a result of another session",
    text:
      firstLine() +
      replyLine() +
      resultLine({
        session_id: otherSession,
      }),
  },
  {
    defect: "a result without a first event",
    text: replyLine() + resultLine(),
  },
  {
    defect: "a second first event before the result",
    text: firstLine() + replyLine() + firstLine() + resultLine(),
  },
  {
    defect: "a second first event without a result",
    text: firstLine() + replyLine() + firstLine(),
  },
];

const disorderedFileRows: readonly RefusedFileRow[] = [
  {
    defect: "a second successful result",
    text:
      soundFile +
      resultLine({
        uuid: otherResultId,
      }),
  },
  {
    defect: "a successful result after a failed one",
    text:
      firstLine() +
      replyLine() +
      resultLine({
        is_error: true,
        uuid: otherResultId,
      }) +
      resultLine(),
  },
  {
    defect: "a line in the middle that is plain text",
    text: firstLine() + replyLine() + "Warning: not an event\n" + resultLine(),
  },
  {
    defect: "a line in the middle that is cut JSON",
    text: firstLine() + replyLine().slice(0, 30) + "\n" + resultLine(),
  },
];

test.each([...foreignFileRows, ...disorderedFileRows])(
  "fails for $defect",

  /** Read the defective file beside the sound one. */
  function refusesFile({ text }) {
    const endings = {
      defective: readAttempt(text),
      sound: readAttempt(soundFile),
    };

    expect(endings).toEqual({
      defective: failedEnding,
      sound: completedEnding,
    });
  },
);

/** A line that follows the result of a success. */
type TrailingRow = {
  /** Name what follows the result. */
  readonly addition: string;

  /** The text behind the result. */
  readonly tail: string;
};

const trailingRows: readonly TrailingRow[] = [
  {
    addition: "a system event",
    tail: noticeLine,
  },
  {
    addition: "an assistant event",
    tail: replyLine(),
  },
  {
    addition: "an event of an unknown type",
    tail: unknownLine,
  },
  {
    addition: "half a line",
    tail: noticeLine.slice(0, 20),
  },
];

test.each(trailingRows)(
  "stays completed with $addition after the result",

  /** Read the file with the further line. */
  function ignoresTrailingLine({ tail }) {
    const ending = readAttempt(soundFile + tail);

    expect(ending).toEqual(completedEnding);
  },
);

// 6. Tools, and the session of the first event

/** The endings of one first event, without and with the result of a success. */
type AroundResult = {
  /** The ending while no result exists. */
  readonly running: Ending;

  /** The ending with the successful result. */
  readonly ended: Ending;
};

/** Read a first event alone and followed by a successful result. */
function readAroundResult(first: string, tools: readonly string[]): AroundResult {
  return {
    running: readAttempt(first, tools),
    ended: readAttempt(first + resultLine(), tools),
  };
}

/** A first event that shows another child than the one that was asked for. */
type RefusedStartRow = {
  /** Name the defect of the first event. */
  readonly defect: string;

  /** The tools that the stage expects. */
  readonly allowed: readonly string[];

  /** The keys of the refused first event. */
  readonly defective: Fields;

  /** The keys of the same event without the defect. */
  readonly sound: Fields;
};

const refusedStartRows: readonly RefusedStartRow[] = [
  {
    defect: "another session",
    allowed: granted,
    defective: {
      session_id: otherSession,
    },
    sound: {},
  },
  {
    defect: "a tool outside of the expected list",
    allowed: granted,
    defective: {
      tools: ["Bash", "Edit", "Read", "Write"],
    },
    sound: {},
  },
  {
    defect: "a tool that this stage did not get",
    allowed: ["Read"],
    defective: {
      tools: ["Read", "Write"],
    },
    sound: {
      tools: ["Read"],
    },
  },
  {
    defect: "one MCP server",
    allowed: granted,
    defective: {
      mcp_servers: [
        {
          name: "probe",
          status: "connected",
        },
      ],
    },
    sound: {},
  },
  {
    defect: "no tools key",
    allowed: granted,
    defective: {
      tools: undefined,
    },
    sound: {},
  },
];

test.each(refusedStartRows)(
  "fails for a first event with $defect, before and after the result",

  /** Read the refused first event beside the sound one. */
  function refusesStart({ allowed, defective, sound }) {
    const endings = {
      defective: readAroundResult(firstLine(defective), allowed),
      sound: readAroundResult(firstLine(sound), allowed),
    };

    expect(endings).toEqual({
      defective: {
        running: failedEnding,
        ended: failedEnding,
      },
      sound: {
        running: openEnding,
        ended: completedEnding,
      },
    });
  },
);

/** A tool list that stays inside of the expected one. */
type AcceptedToolsRow = {
  /** Name the relation between both lists. */
  readonly list: string;

  /** The tools that the stage expects. */
  readonly allowed: readonly string[];

  /** The tools of the first event. */
  readonly listed: readonly string[];
};

const acceptedToolsRows: readonly AcceptedToolsRow[] = [
  {
    list: "a subset of the expected tools",
    allowed: granted,
    listed: ["Read"],
  },
  {
    list: "the expected tools in another order",
    allowed: granted,
    listed: ["Write", "Edit", "Read"],
  },
  {
    list: "no tool for a stage without tools",
    allowed: [],
    listed: [],
  },
];

test.each(acceptedToolsRows)(
  "completes with $list",

  /** Read the successful attempt with this tool list. */
  function acceptsTools({ allowed, listed }) {
    const first = firstLine({
      tools: listed,
    });

    const ending = readAttempt(first + resultLine(), allowed);

    expect(ending).toEqual(completedEnding);
  },
);

// 8. Quoted result

test(
  "does not end the attempt for a result line inside of a reply",

  /** Quote a whole result, then let the real one follow. */
  function ignoresQuotedResult() {
    const quoted = resultLine({
      uuid: otherResultId,
    });
    const quoting = firstLine() + replyLine(`The file holds:\n${quoted}`);

    const endings = {
      quoting: readAttempt(quoting),
      ended: readAttempt(quoting + resultLine()),
    };

    expect(endings).toEqual({
      quoting: openEnding,
      ended: completedEnding,
    });
  },
);
