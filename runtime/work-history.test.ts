import { Schema as S } from "effect";
import { expect, test } from "vitest";
import { sha256 } from "../digest.ts";
import { history } from "./history.ts";
import { Target } from "./runtime.ts";
import { finalRest, ownWorkHistory, parkedResults, workHistory } from "./work-history.ts";

const target = S.decodeUnknownSync(Target)({
  projectId: "PROJECT-a",
  runId: "RUN-one",
  executionId: "EXEC-one",
  stageId: "STAGE-build",
  attemptId: "ATTEMPT-a",
  operationId: "OP-one",
  workspace: "left",
  snapshot: "tree",
});

const ownMetadata = {
  execution: "EXEC-one",
  attempt: "ATTEMPT-a",
  operation: "OP-one",
};

const childInput = {
  agent: "general",
  description: "first",
  prompt: "first work",
};

/** Write a user message which, unless stated otherwise, carries the metadata of the target. */
function prompt(id: string, metadata: object = ownMetadata) {
  return {
    id,
    type: "user",
    text: "GO",
    metadata,
  };
}

/** Write an assistant message with a short text and the given tool calls. */
function reply(id: string, ...calls: readonly object[]) {
  return {
    id,
    type: "assistant",
    content: [
      {
        type: "text",
        text: "Done",
      },
      ...calls,
    ],
  };
}

/** Write one tool call in the given state. */
function toolCall(id: string, name: string, state: object) {
  return {
    type: "tool",
    id,
    name,
    state,
  };
}

/** Write a completed call which names its child session in its text and in its metadata. */
function childCall(id: string, session: string) {
  return toolCall(id, "subagent", {
    status: "completed",
    input: childInput,
    content: [
      {
        type: "text",
        text: `The subagent is working in the background (sessionID: ${session}).`,
      },
    ],
    metadata: {
      sessionID: session,
      status: "running",
      truncated: false,
    },
  });
}

/** Write a completed shell call with the given metadata. */
function shellCall(id: string, metadata: object) {
  return toolCall(id, "shell", {
    status: "completed",
    input: {
      command: "sleep 2; exit 3",
      background: true,
    },
    content: [],
    metadata,
  });
}

/** Write a call which started a command in the background. */
function commandCall(id: string, shell: string) {
  return shellCall(id, {
    status: "running",
    truncated: false,
    shellID: shell,
    pid: 26567,
  });
}

/** Write a shell call which ended with an error and reports the given metadata. */
function failedShellCall(id: string, metadata: object) {
  return toolCall(id, "shell", {
    status: "error",
    input: {
      command: "sleep 30",
    },
    error: {
      type: "unknown",
      message: "Tool execution interrupted",
    },
    metadata,
  });
}

/** Write a synthetic message with the given metadata. */
function result(id: string, metadata: object) {
  return {
    id,
    type: "synthetic",
    text: "<background-result>",
    metadata,
  };
}

/** Write the metadata of a result of the child session. */
function childEnd(state: string) {
  return {
    source: "subagent",
    childID: "ses_a",
    agent: "General",
    state,
  };
}

/** Write the metadata of a result of the command, which left with a failing exit code. */
function commandEnd(state: string) {
  return {
    source: "shell",
    shellID: "sh_a",
    jobID: "sh_a",
    state,
    truncated: false,
    exit: 3,
  };
}

/** Write an idle entry, which closes a successful reply unless stated otherwise. */
function rest(id: string, outcome = "succeeded") {
  return {
    id,
    type: "idle",
    outcome,
  };
}

test(
  "read two rounds of one child and one command from a single turn",
  /** Each call has a key of its own, also when it continues the same child. */
  function readBackgroundWork() {
    const messages = [
      prompt("msg_1"),
      reply("msg_2", childCall("call_1", "ses_a"), commandCall("call_2", "sh_a")),
      rest("msg_3"),
      result("msg_4", childEnd("completed")),
      reply("msg_5", childCall("call_3", "ses_a")),
      rest("msg_6"),
      result("msg_7", commandEnd("completed")),
      reply("msg_8"),
      rest("msg_9"),
      result("msg_10", childEnd("completed")),
      reply("msg_11"),
      rest("msg_12"),
    ];

    expectHistory(workHistory(messages), {
      ids: [
        "msg_1",
        "msg_2",
        "msg_3",
        "msg_4",
        "msg_5",
        "msg_6",
        "msg_7",
        "msg_8",
        "msg_9",
        "msg_10",
        "msg_11",
        "msg_12",
      ],
      rounds: [
        {
          prompt: "msg_1",
          outcome: "succeeded",
        },
      ],
      rests: 4,
      started: [
        {
          key: "msg_2/call_1",
          kind: "child",
          native: "ses_a",
        },
        {
          key: "msg_2/call_2",
          kind: "command",
          native: "sh_a",
        },
        {
          key: "msg_5/call_3",
          kind: "child",
          native: "ses_a",
        },
      ],
      results: [
        {
          kind: "child",
          native: "ses_a",
          state: "completed",
        },
        {
          kind: "command",
          native: "sh_a",
          state: "completed",
          exit: 3,
        },
        {
          kind: "child",
          native: "ses_a",
          state: "completed",
        },
      ],
    });
  },
);

/** The history holds exactly the written facts. */
function expectHistory(observed: unknown, expected: object) {
  expect(observed).toStrictEqual(expected);
}

test.each([
  {
    state: "completed",
  },
  {
    state: "cancelled",
  },
  {
    state: "error",
  },
])(
  "keep the $state state of a result",
  /** The state of a result is the one that OpenCode reports. */
  function readResultState({ state }) {
    const messages = [prompt("msg_1"), result("msg_2", commandEnd(state))];

    expectResults(workHistory(messages)?.results, [
      {
        kind: "command",
        native: "sh_a",
        state,
        exit: 3,
      },
    ]);
  },
);

/** The history lists exactly these results. */
function expectResults(observed: unknown, expected: readonly object[]) {
  expect(observed).toEqual(expected);
}

test(
  "keep the exit code of a command result only where OpenCode reports one",
  /** A process that a signal ended has no exit code, and its result gets no key for one. */
  function keepExitCode() {
    const signalEnd = {
      source: "shell",
      shellID: "sh_b",
      jobID: "sh_b",
      state: "completed",
      truncated: false,
    };

    const messages = [
      prompt("msg_1"),
      result("msg_2", commandEnd("completed")),
      result("msg_3", signalEnd),
    ];

    expectHistory(workHistory(messages)?.results, [
      {
        kind: "command",
        native: "sh_a",
        state: "completed",
        exit: 3,
      },
      {
        kind: "command",
        native: "sh_b",
        state: "completed",
      },
    ]);
  },
);

test.each([
  {
    cause: "text",
    exit: "3",
  },
  {
    cause: "a fraction",
    exit: 1.5,
  },
])(
  "refuse a command result whose exit code is $cause",
  /** The same result with an integer is accepted. */
  function refuseUnclearExitCode({ exit }) {
    const unclear = {
      ...commandEnd("completed"),
      exit,
    };

    expectRefusalBesideControl(
      workHistory([prompt("msg_1"), result("msg_2", unclear)]),
      workHistory([prompt("msg_1"), result("msg_2", commandEnd("completed"))]),
    );
  },
);

test.each([
  {
    scene: "a prompt without a rest",
    messages: [prompt("msg_1"), reply("msg_2")],
    rounds: [
      {
        prompt: "msg_1",
        outcome: "pending",
      },
    ],
  },
  {
    scene: "a rest at the end",
    messages: [prompt("msg_1"), reply("msg_2"), rest("msg_3")],
    rounds: [
      {
        prompt: "msg_1",
        outcome: "succeeded",
      },
    ],
  },
  {
    scene: "a result and a reply after the only rest",
    messages: [
      prompt("msg_1"),
      reply("msg_2", childCall("call_1", "ses_a")),
      rest("msg_3"),
      result("msg_4", childEnd("completed")),
      reply("msg_5"),
    ],
    rounds: [
      {
        prompt: "msg_1",
        outcome: "pending",
      },
    ],
  },
  {
    scene: "a second rest after the result",
    messages: [
      prompt("msg_1"),
      reply("msg_2", childCall("call_1", "ses_a")),
      rest("msg_3"),
      result("msg_4", childEnd("completed")),
      reply("msg_5"),
      rest("msg_6"),
    ],
    rounds: [
      {
        prompt: "msg_1",
        outcome: "succeeded",
      },
    ],
  },
  {
    scene: "two prompts with one rest",
    messages: [
      prompt("msg_1"),
      reply("msg_2"),
      prompt("msg_3"),
      reply("msg_4"),
      rest("msg_5", "failed"),
    ],
    rounds: [
      {
        prompt: "msg_1",
        outcome: "failed",
      },
      {
        prompt: "msg_3",
        outcome: "failed",
      },
    ],
  },
  {
    scene: "two prompts with a rest each",
    messages: [
      prompt("msg_1"),
      reply("msg_2"),
      rest("msg_3"),
      prompt("msg_4"),
      reply("msg_5"),
      rest("msg_6"),
    ],
    rounds: [
      {
        prompt: "msg_1",
        outcome: "succeeded",
      },
      {
        prompt: "msg_4",
        outcome: "succeeded",
      },
    ],
  },
  {
    scene: "a failed rest before a successful one",
    messages: [
      prompt("msg_1"),
      reply("msg_2"),
      rest("msg_3", "failed"),
      result("msg_4", childEnd("completed")),
      reply("msg_5"),
      rest("msg_6"),
    ],
    rounds: [
      {
        prompt: "msg_1",
        outcome: "failed",
      },
    ],
  },
  {
    scene: "an interrupted rest before a successful one",
    messages: [
      prompt("msg_1"),
      reply("msg_2"),
      rest("msg_3", "interrupted"),
      result("msg_4", childEnd("completed")),
      reply("msg_5"),
      rest("msg_6"),
    ],
    rounds: [
      {
        prompt: "msg_1",
        outcome: "interrupted",
      },
    ],
  },
  {
    scene: "an interrupted rest before a failed one",
    messages: [
      prompt("msg_1"),
      reply("msg_2"),
      rest("msg_3", "interrupted"),
      result("msg_4", childEnd("completed")),
      reply("msg_5"),
      rest("msg_6", "failed"),
    ],
    rounds: [
      {
        prompt: "msg_1",
        outcome: "failed",
      },
    ],
  },
  {
    scene: "a failed round before a successful one",
    messages: [
      prompt("msg_1"),
      reply("msg_2"),
      rest("msg_3", "failed"),
      prompt("msg_4"),
      reply("msg_5"),
      rest("msg_6"),
    ],
    rounds: [
      {
        prompt: "msg_1",
        outcome: "failed",
      },
      {
        prompt: "msg_4",
        outcome: "succeeded",
      },
    ],
  },
])(
  "report the outcome of each round for $scene",
  /** A round ends with its next rest and takes the worst outcome on the way. */
  function reportRoundOutcomes({ messages, rounds }) {
    expectRounds(workHistory(messages)?.rounds, rounds);
  },
);

/** The history lists exactly these rounds. */
function expectRounds(observed: unknown, expected: readonly object[]) {
  expect(observed).toEqual(expected);
}

test.each([
  {
    call: "a command in the foreground",
    part: shellCall("call_1", {
      status: "exited",
      truncated: false,
      shellID: "sh_a",
      exit: 0,
    }),
  },
  {
    call: "a command in the foreground that ended by itself",
    part: shellCall("call_1", {
      status: "completed",
      truncated: false,
      exit: 0,
    }),
  },
  {
    call: "a failed subagent call",
    part: toolCall("call_1", "subagent", {
      status: "error",
      input: childInput,
      error: {
        type: "unknown",
        message: "No such agent",
      },
    }),
  },
  {
    call: "an unfinished subagent call",
    part: toolCall("call_1", "subagent", {
      status: "running",
      input: childInput,
    }),
  },
])(
  "start no background work for $call",
  /** The history stays readable and lists nothing as started. */
  function ignoreCallWithoutWork({ part }) {
    const messages = [prompt("msg_1"), reply("msg_2", part), rest("msg_3")];

    expectNothingStarted(workHistory(messages)?.started, []);
  },
);

/** The history lists no started work. */
function expectNothingStarted(observed: unknown, expected: readonly never[]) {
  expect(observed).toEqual(expected);
}

/** The metadata of a foreground command that an interrupt ended. */
const interruptedShell = {
  shellID: "sh_a",
  interrupted: true,
  truncated: false,
  notice: "The command was interrupted.",
};

/** One shell call that ended with an error and the work that it started. */
type FailedCallRow = {
  /** Name what the metadata says. */
  readonly scene: string;

  /** Supply the metadata of the call. */
  readonly metadata: object;

  /** Write the started work, without a key that the history must not set. */
  readonly started: readonly object[];
};

test.each<FailedCallRow>([
  {
    scene: "an interrupted command in the foreground",
    metadata: interruptedShell,
    started: [
      {
        key: "msg_2/call_1",
        kind: "command",
        native: "sh_a",
        foreground: true,
      },
    ],
  },
  {
    scene: "a command that still runs in the background",
    metadata: {
      ...interruptedShell,
      status: "running",
    },
    started: [
      {
        key: "msg_2/call_1",
        kind: "command",
        native: "sh_a",
      },
    ],
  },
  {
    scene: "no shell",
    metadata: {
      interrupted: true,
      truncated: false,
    },
    started: [],
  },
])(
  "read the work of a failed shell call which reports $scene",
  /** Only a command that its call waited for gets the mark of the foreground. */
  function readFailedShellCall({ metadata, started }) {
    const messages = [
      prompt("msg_1"),
      reply("msg_2", failedShellCall("call_1", metadata)),
      rest("msg_3", "interrupted"),
    ];

    expectStarted(workHistory(messages)?.started, started);
  },
);

/** The history lists exactly this started work. */
function expectStarted(observed: unknown, expected: readonly object[]) {
  expect(observed).toStrictEqual(expected);
}

/** A call ID which makes the key of a call of `msg_2` exactly 256 characters long. */
const longestCall = "c".repeat(250);

const overlongCall = `${longestCall}c`;

const otherOverlongCall = `${longestCall}d`;

/** Write the key of a call of `msg_2` whose IDs are too long to be joined. */
function hashedKey(call: string) {
  return `sha256:${sha256(`msg_2/${call}`)}`;
}

test.each([
  {
    length: 256,
    call: longestCall,
    key: `msg_2/${longestCall}`,
  },
  {
    length: 257,
    call: overlongCall,
    key: hashedKey(overlongCall),
  },
])(
  "bound the key of a call whose joined IDs have $length characters",
  /** A key stays readable up to the bound and becomes a digest beyond it. */
  function boundKey({ call, key }) {
    const messages = [prompt("msg_1"), reply("msg_2", commandCall(call, "sh_a")), rest("msg_3")];

    expectStarted(workHistory(messages)?.started, [
      {
        key,
        kind: "command",
        native: "sh_a",
      },
    ]);
  },
);

test(
  "keep two calls with long IDs apart",
  /** The digest covers the whole joined text, so the last character still counts. */
  function separateLongKeys() {
    const messages = [
      prompt("msg_1"),
      reply("msg_2", commandCall(overlongCall, "sh_a"), commandCall(otherOverlongCall, "sh_b")),
      rest("msg_3"),
    ];

    expectStarted(workHistory(messages)?.started, [
      {
        key: hashedKey(overlongCall),
        kind: "command",
        native: "sh_a",
      },
      {
        key: hashedKey(otherOverlongCall),
        kind: "command",
        native: "sh_b",
      },
    ]);
  },
);

test(
  "collapse an unchanged message that repeats at a page boundary",
  /** A repeated reply counts its call only once. */
  function collapseRepeatedReply() {
    const answered = reply("msg_2", childCall("call_1", "ses_a"));

    const observed = workHistory([prompt("msg_1"), answered, answered, rest("msg_3")]);

    expectSingleCall(
      {
        ids: observed?.ids,
        started: observed?.started,
      },
      {
        ids: ["msg_1", "msg_2", "msg_3"],
        started: [
          {
            key: "msg_2/call_1",
            kind: "child",
            native: "ses_a",
          },
        ],
      },
    );
  },
);

/** The repeated message appears once, and so does its work. */
function expectSingleCall(observed: object, expected: object) {
  expect(observed).toEqual(expected);
}

test.each([
  {
    cause: "a completed subagent call that names its session only in text",
    messages: [
      prompt("msg_1"),
      reply(
        "msg_2",
        toolCall("call_1", "subagent", {
          status: "completed",
          input: childInput,
          content: [
            {
              type: "text",
              text: "The subagent is working in the background (sessionID: ses_a).",
            },
          ],
        }),
      ),
    ],
    control: [prompt("msg_1"), reply("msg_2", childCall("call_1", "ses_a"))],
  },
  {
    cause: "a background command without a shell ID",
    messages: [
      prompt("msg_1"),
      reply(
        "msg_2",
        shellCall("call_1", {
          status: "running",
          truncated: false,
          pid: 26567,
        }),
      ),
    ],
    control: [prompt("msg_1"), reply("msg_2", commandCall("call_1", "sh_a"))],
  },
  {
    cause: "a background command with a blank shell ID",
    messages: [prompt("msg_1"), reply("msg_2", commandCall("call_1", " "))],
    control: [prompt("msg_1"), reply("msg_2", commandCall("call_1", "sh_a"))],
  },
  {
    cause: "another tool that reports running work",
    messages: [
      prompt("msg_1"),
      reply(
        "msg_2",
        toolCall("call_1", "watch", {
          status: "completed",
          input: {},
          content: [],
          metadata: {
            status: "running",
          },
        }),
      ),
    ],
    control: [
      prompt("msg_1"),
      reply(
        "msg_2",
        toolCall("call_1", "watch", {
          status: "completed",
          input: {},
          content: [],
          metadata: {
            status: "done",
          },
        }),
      ),
    ],
  },
  {
    cause: "a result from an unknown source",
    messages: [
      prompt("msg_1"),
      result("msg_2", {
        source: "plugin",
        childID: "ses_a",
        state: "completed",
      }),
    ],
    control: [prompt("msg_1"), result("msg_2", childEnd("completed"))],
  },
  {
    cause: "a result with an unknown state",
    messages: [prompt("msg_1"), result("msg_2", childEnd("running"))],
    control: [prompt("msg_1"), result("msg_2", childEnd("completed"))],
  },
  {
    cause: "a child result without an ID",
    messages: [
      prompt("msg_1"),
      result("msg_2", {
        source: "subagent",
        state: "completed",
      }),
    ],
    control: [prompt("msg_1"), result("msg_2", childEnd("completed"))],
  },
  {
    cause: "a command result without an ID",
    messages: [
      prompt("msg_1"),
      result("msg_2", {
        source: "shell",
        state: "completed",
      }),
    ],
    control: [prompt("msg_1"), result("msg_2", commandEnd("completed"))],
  },
  {
    cause: "an unknown type of message",
    messages: [
      prompt("msg_1"),
      reply("msg_2"),
      {
        id: "msg_3",
        type: "mystery",
      },
    ],
    control: [prompt("msg_1"), reply("msg_2"), rest("msg_3")],
  },
  {
    cause: "a blank message ID",
    messages: [prompt("msg_1"), reply("msg_2"), rest(" ")],
    control: [prompt("msg_1"), reply("msg_2"), rest("msg_3")],
  },
  {
    cause: "an idle entry with an unknown outcome",
    messages: [prompt("msg_1"), reply("msg_2"), rest("msg_3", "unknown")],
    control: [prompt("msg_1"), reply("msg_2"), rest("msg_3")],
  },
  {
    cause: "a history that starts with a reply",
    messages: [reply("msg_2"), rest("msg_3")],
    control: [prompt("msg_1"), reply("msg_2"), rest("msg_3")],
  },
  {
    cause: "two calls with the same key",
    messages: [
      prompt("msg_1"),
      reply("msg_2", childCall("call_1", "ses_a"), childCall("call_1", "ses_b")),
    ],
    control: [
      prompt("msg_1"),
      reply("msg_2", childCall("call_1", "ses_a"), childCall("call_2", "ses_b")),
    ],
  },
  {
    cause: "two calls with the same long ID",
    messages: [
      prompt("msg_1"),
      reply("msg_2", commandCall(overlongCall, "sh_a"), commandCall(overlongCall, "sh_b")),
    ],
    control: [
      prompt("msg_1"),
      reply("msg_2", commandCall(overlongCall, "sh_a"), commandCall(otherOverlongCall, "sh_b")),
    ],
  },
  {
    cause: "a repeated message that changed",
    messages: [prompt("msg_1"), reply("msg_2"), reply("msg_2", childCall("call_1", "ses_a"))],
    control: [prompt("msg_1"), reply("msg_2"), reply("msg_2")],
  },
  {
    cause: "a repeated message that moved",
    messages: [prompt("msg_1"), reply("msg_2"), rest("msg_3"), reply("msg_2")],
    control: [prompt("msg_1"), reply("msg_2"), reply("msg_2"), rest("msg_3")],
  },
])(
  "refuse $cause",
  /** The valid control shows that the named cause alone leads to the refusal. */
  function refuseUnclearHistory({ messages, control }) {
    expectRefusalBesideControl(workHistory(messages), workHistory(control));
  },
);

/** Only the valid control yields a history. */
function expectRefusalBesideControl(refused: unknown, accepted: unknown) {
  expect(refused).toBeUndefined();

  expect(accepted).toBeDefined();
}

test.each([
  {
    cause: "metadata of another attempt",
    messages: [
      prompt("msg_1", {
        execution: "EXEC-one",
        attempt: "ATTEMPT-b",
        operation: "OP-one",
      }),
      reply("msg_2"),
    ],
  },
  {
    cause: "additional metadata",
    messages: [
      prompt("msg_1", {
        ...ownMetadata,
        extra: "value",
      }),
      reply("msg_2"),
    ],
  },
  {
    cause: "a second prompt",
    messages: [prompt("msg_1"), reply("msg_2"), prompt("msg_3")],
  },
])(
  "refuse $cause in a session of Tessera",
  /** Any session may look like this, but not the one that Tessera prompted for the target. */
  function refuseForeignSession({ messages }) {
    const control = [prompt("msg_1"), reply("msg_2")];

    expectOwnRefusal(
      {
        own: ownWorkHistory(target, messages),
        any: workHistory(messages)?.ids.length,
        control: ownWorkHistory(target, control)?.ids,
      },
      messages.length,
    );
  },
);

/** Only the check for the target refuses the session. */
function expectOwnRefusal(
  observed: {
    /** The answer of the check for the target. */
    readonly own: unknown;
    /** The number of messages that the general reader accepts. */
    readonly any: unknown;
    /** The message IDs of the valid control. */
    readonly control: unknown;
  },
  messageCount: number,
) {
  expect(observed).toStrictEqual({
    own: undefined,
    any: messageCount,
    control: ["msg_1", "msg_2"],
  });
}

test(
  "read a session that Tessera prompted once for the target",
  /** Background work and its result do not count as a second prompt. */
  function readOwnSession() {
    const messages = [
      prompt("msg_1"),
      reply("msg_2", commandCall("call_1", "sh_a")),
      rest("msg_3"),
      result("msg_4", commandEnd("completed")),
      reply("msg_5"),
      rest("msg_6"),
    ];

    expectRounds(ownWorkHistory(target, messages)?.rounds, [
      {
        prompt: "msg_1",
        outcome: "succeeded",
      },
    ]);
  },
);

test(
  "keep refusing background work in the strict history",
  /** The strict reader accepts one plain exchange and nothing that goes on after it. */
  function keepStrictHistory() {
    const background = [
      prompt("msg_1"),
      reply("msg_2", commandCall("call_1", "sh_a")),
      rest("msg_3"),
      result("msg_4", commandEnd("completed")),
      reply("msg_5"),
      rest("msg_6"),
    ];

    const plain = [prompt("msg_1"), reply("msg_2"), rest("msg_3")];

    expectStrictAnswers(
      {
        background: history(target, background),
        plain: history(target, plain)?.ids,
      },
      {
        background: undefined,
        plain: ["msg_1", "msg_2", "msg_3"],
      },
    );
  },
);

/** The strict reader answers as it did before. */
function expectStrictAnswers(observed: object, expected: object) {
  expect(observed).toStrictEqual(expected);
}

/** Write an idle entry with the time that OpenCode gives it. */
function timedRest(id: string, outcome: string, time: object) {
  return {
    ...rest(id, outcome),
    time,
  };
}

const interruptedMessages = [
  prompt("msg_1"),
  reply("msg_2", commandCall("call_1", "sh_a")),
  timedRest("msg_3", "interrupted", {
    created: 1798106309377,
  }),
];

/** One history and the rest with which it ends. */
type FinalRestRow = {
  /** Name the end of the history. */
  readonly scene: string;

  /** Supply the messages. */
  readonly messages: readonly object[];

  /** Write the answer. */
  readonly answer:
    /** The history ends with this rest. */
    | object
    /** The history ends with no rest. */
    | undefined;
};

test.each<FinalRestRow>([
  {
    scene: "an interrupted rest",
    messages: interruptedMessages,
    answer: {
      outcome: "interrupted",
      created: 1798106309377,
    },
  },
  {
    scene: "a successful rest",
    messages: [
      prompt("msg_1"),
      reply("msg_2"),
      timedRest("msg_3", "succeeded", {
        created: 1798106309400,
      }),
    ],
    answer: {
      outcome: "succeeded",
      created: 1798106309400,
    },
  },
  {
    scene: "a rest without a time",
    messages: [prompt("msg_1"), reply("msg_2"), rest("msg_3", "failed")],
    answer: {
      outcome: "failed",
    },
  },
  {
    scene: "a rest whose time is no number",
    messages: [
      prompt("msg_1"),
      reply("msg_2"),
      timedRest("msg_3", "interrupted", {
        created: "1798106309377",
      }),
    ],
    answer: {
      outcome: "interrupted",
    },
  },
  {
    scene: "a result after the rest",
    messages: [...interruptedMessages, result("msg_4", commandEnd("completed"))],
    answer: undefined,
  },
  {
    scene: "a reply after the rest",
    messages: [...interruptedMessages, reply("msg_4")],
    answer: undefined,
  },
  {
    scene: "a new prompt after the rest",
    messages: [...interruptedMessages, prompt("msg_4")],
    answer: undefined,
  },
  {
    scene: "no message at all",
    messages: [],
    answer: undefined,
  },
  {
    scene: "an unreadable message after the rest",
    messages: [
      ...interruptedMessages,
      {
        id: "msg_4",
        type: "mystery",
      },
    ],
    answer: undefined,
  },
])(
  "find the final rest of a history with $scene",
  /** The control history ends with a rest, so an empty answer alone proves nothing. */
  function findFinalRest({ messages, answer }) {
    expectFinalRests(
      {
        answer: finalRest(messages),
        control: finalRest(interruptedMessages),
      },
      {
        answer,
        control: {
          outcome: "interrupted",
          created: 1798106309377,
        },
      },
    );
  },
);

/** The rests are exactly the written ones, without a key that holds `undefined`. */
function expectFinalRests(observed: object, expected: object) {
  expect(observed).toStrictEqual(expected);
}

/** Write an entry of the inbox that arrived at the given time. */
function inboxEntry(time: object, metadata: object) {
  return {
    id: "msg_9",
    sessionID: "ses_parent",
    time,
    type: "synthetic",
    delivery: "steer",
    payload: {
      text: "<background-result>",
      metadata,
    },
  };
}

const parkedCommandMetadata = {
  source: "shell",
  shellID: "sh_a",
  jobID: "sh_a",
  state: "completed",
  truncated: false,
  exit: 7,
};

const parkedChildMetadata = {
  source: "subagent",
  childID: "ses_a",
  agent: "General",
  state: "cancelled",
};

const earlierCommand = inboxEntry(
  {
    created: 1798106309300,
  },
  parkedCommandMetadata,
);

const earlierChild = inboxEntry(
  {
    created: 1798106309301,
  },
  parkedChildMetadata,
);

const simultaneousCommand = inboxEntry(
  {
    created: 1798106309377,
  },
  parkedCommandMetadata,
);

const laterChild = inboxEntry(
  {
    created: 1798106309378,
  },
  parkedChildMetadata,
);

/** Write an entry of another sender. */
function userEntry(created: number) {
  return {
    id: "msg_11",
    sessionID: "ses_parent",
    time: {
      created,
    },
    type: "user",
    delivery: "steer",
    payload: {
      text: "continue",
    },
  };
}

const parkedCommand = {
  kind: "command",
  native: "sh_a",
  state: "completed",
  exit: 7,
};

const parkedChild = {
  kind: "child",
  native: "ses_a",
  state: "cancelled",
};

const interruptedAt: Parameters<typeof parkedResults>[0] = {
  outcome: "interrupted",
  created: 1798106309377,
};

/** One inbox behind an interrupted rest and the results that are read from it. */
type InboxRow = {
  /** Name the content of the inbox. */
  readonly scene: string;

  /** Supply the rest of the session. */
  readonly rest: Parameters<typeof parkedResults>[0];

  /** Supply the entries of the inbox. */
  readonly inbox: readonly object[];

  /** Write the answer. */
  readonly answer:
    /** The results that nothing will deliver. */
    | readonly object[]
    /** The inbox is refused. */
    | undefined;
};

test.each<InboxRow>([
  {
    scene: "a command result from before the rest",
    rest: interruptedAt,
    inbox: [earlierCommand],
    answer: [parkedCommand],
  },
  {
    scene: "a command result from the time of the rest",
    rest: interruptedAt,
    inbox: [simultaneousCommand],
    answer: [parkedCommand],
  },
  {
    scene: "a child result from before the rest",
    rest: interruptedAt,
    inbox: [earlierChild],
    answer: [parkedChild],
  },
  {
    scene: "a result from after the rest",
    rest: interruptedAt,
    inbox: [laterChild],
    answer: [],
  },
  {
    scene: "results from before and after the rest",
    rest: interruptedAt,
    inbox: [earlierCommand, laterChild],
    answer: [parkedCommand],
  },
  {
    scene: "no entry",
    rest: interruptedAt,
    inbox: [],
    answer: [],
  },
  {
    scene: "an earlier message of a user",
    rest: interruptedAt,
    inbox: [earlierCommand, userEntry(1798106309300)],
    answer: undefined,
  },
  {
    scene: "a later message of a user",
    rest: interruptedAt,
    inbox: [earlierCommand, userEntry(1798106309378)],
    answer: undefined,
  },
  {
    scene: "a synthetic entry that is no result",
    rest: interruptedAt,
    inbox: [
      earlierCommand,
      inboxEntry(
        {
          created: 1798106309300,
        },
        {
          source: "plugin",
        },
      ),
    ],
    answer: undefined,
  },
  {
    scene: "an entry without a time of creation",
    rest: interruptedAt,
    inbox: [earlierCommand, inboxEntry({}, parkedChildMetadata)],
    answer: undefined,
  },
  {
    scene: "an entry whose time is no number",
    rest: interruptedAt,
    inbox: [
      earlierCommand,
      inboxEntry(
        {
          created: "1798106309300",
        },
        parkedChildMetadata,
      ),
    ],
    answer: undefined,
  },
  {
    scene: "a result behind a rest without a time",
    rest: {
      outcome: "interrupted",
    },
    inbox: [earlierCommand],
    answer: undefined,
  },
])(
  "read the parked results of an inbox with $scene",
  /** The control inbox is accepted, so a refusal comes from the named entry or rest. */
  function readParkedResults({ rest: finalEntry, inbox, answer }) {
    expectParkedResults(
      {
        answer: parkedResults(finalEntry, inbox),
        control: parkedResults(interruptedAt, [earlierCommand]),
      },
      {
        answer,
        control: [parkedCommand],
      },
    );
  },
);

/** The results are exactly the written ones. */
function expectParkedResults(observed: object, expected: object) {
  expect(observed).toStrictEqual(expected);
}
