import { Schema as S } from "effect";
import { sha256 } from "../digest.ts";
import { collapseRepeats, collectHistoryIds, namesDispatch } from "./history.ts";
import type { Target } from "./runtime.ts";

/** Name the native work that OpenCode runs in the background of a session. */
type BackgroundKind =
  /** Another session of an agent. */
  | "child"
  /** A shell command. */
  | "command";

/** Background work that a session started with one tool call. */
export type StartedWork = {
  /**
   * Join the message ID and the call ID with a slash, or hold the digest of this text if it is
   * too long. Each round of a child has its own key.
   */
  readonly key: string;

  /** Tell a child session from a command. */
  readonly kind: BackgroundKind;

  /** Identify the child session or the shell at OpenCode. */
  readonly native: string;

  /**
   * Mark a command for which its call waited until an interrupt ended the call. OpenCode returns
   * no result for it, and its process can outlive the session.
   */
  readonly foreground?: true;
};

/** A result of background work that OpenCode returned to the session. */
export type WorkResult = {
  /** Tell a child session from a command. */
  readonly kind: BackgroundKind;

  /** Identify the child session or the shell at OpenCode. */
  readonly native: string;

  /** Report how OpenCode ended the work. A command with a failing exit code is completed. */
  readonly state:
    /** The work ended by itself. */
    | "completed"
    /** The work was cancelled. */
    | "cancelled"
    /** The work could not go on. */
    | "error";

  /** Receive the exit code of a command. A child and a process that a signal ended have none. */
  readonly exit?: number;
};

/** One prompt and everything that the session did because of it. */
export type SessionRound = {
  /** Identify the message with the prompt. */
  readonly prompt: string;

  /** Report how the round ended. */
  readonly outcome:
    /** The round has not ended. */
    | "pending"
    /** Every reply of the round succeeded. */
    | "succeeded"
    /** A reply of the round failed. */
    | "failed"
    /** A reply of the round was interrupted and none failed. */
    | "interrupted";
};

/** What the history of one session proves about its rounds and its background work. */
export type WorkHistory = {
  /** The IDs of all messages in their order. */
  readonly ids: readonly string[];

  /** One entry for each prompt, in their order. */
  readonly rounds: readonly SessionRound[];

  /** Count how often the session came to rest. */
  readonly rests: number;

  /** The background work that the session started, in the order of the calls. */
  readonly started: readonly StartedWork[];

  /** The results that OpenCode returned to the session, in their order. */
  readonly results: readonly WorkResult[];
};

/** Require text with at least one character other than whitespace. */
const text = S.String.check(S.isPattern(/\S/u));

/** A prompt, which begins a round. */
const promptMessage = S.Struct({
  /** Identify the message within its session. */
  id: text,

  /** Tell a prompt from the other messages. */
  type: S.Literal("user"),

  /** Receive what the sender attached. An absent key means that the sender attached nothing. */
  metadata: S.optionalKey(S.Unknown),
});

/** A reply of the agent, which can call tools. */
const replyMessage = S.Struct({
  /** Identify the message within its session. */
  id: text,

  /** Tell a reply from the other messages. */
  type: S.Literal("assistant"),

  /** Receive the unchecked parts of the reply. An absent key means that it called no tool. */
  content: S.optionalKey(S.Array(S.Unknown)),
});

/** An entry that says that the session came to rest. */
const restMessage = S.Struct({
  /** Identify the message within its session. */
  id: text,

  /** Tell a rest from the other messages. */
  type: S.Literal("idle"),

  /** Report how the work before the rest ended. */
  outcome: S.Literals([
    /** The replies before the rest succeeded. */
    "succeeded",
    /** A reply before the rest failed. */
    "failed",
    /** A reply before the rest was interrupted. */
    "interrupted",
  ]),
});

/** Report how OpenCode ended background work. */
const resultState = S.Literals([
  /** The work ended by itself. */
  "completed",
  /** The work was cancelled. */
  "cancelled",
  /** The work could not go on. */
  "error",
]);

/** The fields that name the child session of a result. */
const childResult = S.Struct({
  /** Tell the result of a child session from that of a command. */
  source: S.Literal("subagent"),

  /** Identify the child session at OpenCode. */
  childID: text,

  /** Report how the round of the child ended. */
  state: resultState,
});

/** The fields that name the shell of a result. */
const commandResult = S.Struct({
  /** Tell the result of a command from that of a child session. */
  source: S.Literal("shell"),

  /** Identify the shell at OpenCode. */
  shellID: text,

  /** Report how the command ended. */
  state: resultState,

  /** Receive the exit code. An absent key means that a signal ended the process. */
  exit: S.optionalKey(S.Int),
});

/** Name the work of a result and its end. The history and the inbox describe both alike. */
const resultMetadata = S.Union([
  /** A child session returned the result. */
  childResult,
  /** A command returned the result. */
  commandResult,
]);

/** A message with which OpenCode returned the result of background work. */
const resultMessage = S.Struct({
  /** Identify the message within its session. */
  id: text,

  /** Tell a result from the messages of the user and the agent. */
  type: S.Literal("synthetic"),

  /** Name the work and its end. The text of the message proves neither. */
  metadata: resultMetadata,
});

/** Every message that the reader understands. */
const sessionMessage = S.Union([
  /** The message begins a round. */
  promptMessage,
  /** The message can start background work. */
  replyMessage,
  /** The message can end a round. */
  restMessage,
  /** The message returns the result of background work. */
  resultMessage,
]);

/** Receive a message whose relevant fields are checked. */
type Message = typeof sessionMessage.Type;

/** Receive an entry that says that the session came to rest. */
type RestMessage = typeof restMessage.Type;

/** Receive a message with the result of background work. */
type ResultMessage = typeof resultMessage.Type;

/** Refuse a message that is unknown or lacks a field that counts. */
const isMessage = S.is(sessionMessage);

/** Recognize a prompt before its metadata is compared. */
const isPrompt = S.is(promptMessage);

/** The mark of a tool call among the parts of a reply. */
const toolPart = S.Struct({
  /** Tell a tool call from text and other parts. */
  type: S.Literal("tool"),
});

/** A tool call with every field that decides whether it started background work. */
const toolCall = S.Struct({
  /** Identify the call within its message. */
  id: text,

  /** Name the called tool. */
  name: text,

  /** Receive the state of the call itself, which is not the state of the work that it started. */
  state: S.Struct({
    /** Name the progress of the call. */
    status: S.String,

    /** Receive what the tool reported. An absent key means that it reported nothing. */
    metadata: S.optionalKey(S.Unknown),
  }),
});

/** Receive a tool call whose relevant fields are checked. */
type ToolCall = typeof toolCall.Type;

/** Find the tool calls, because every other part of a reply is ignored. */
const isToolPart = S.is(toolPart);

/** Refuse a tool call that lacks a field that counts. */
const isToolCall = S.is(toolCall);

/** The mark of work that goes on after its call. */
const runningWork = {
  /** Only this value says that the work still runs. */
  status: S.Literal("running"),
};

/** Recognize work that goes on, whether or not anything names it. */
const isRunningWork = S.is(S.Struct(runningWork));

/** Recognize a child session that goes on and has a name. */
const isRunningChild = S.is(
  S.Struct({
    /** Require that the work still runs. */
    ...runningWork,

    /** Identify the child session at OpenCode. */
    sessionID: text,
  }),
);

/** Recognize a command that goes on and has a name. */
const isRunningCommand = S.is(
  S.Struct({
    /** Require that the work still runs. */
    ...runningWork,

    /** Identify the shell at OpenCode. */
    shellID: text,
  }),
);

/** Recognize the state of a call that failed after its command had got a shell. */
const isFailedShell = S.is(
  S.Struct({
    /** Require that the call itself ended with an error. */
    status: S.Literal("error"),

    /** Require a name for the command that the call left behind. */
    metadata: S.Struct({
      /** Identify the shell at OpenCode. */
      shellID: text,
    }),
  }),
);

/** Collapse repeated messages. A history that does not start with a prompt is incomplete. */
function readSequence(messages: readonly unknown[]) {
  const sequence = collapseRepeats<Message>(messages, isMessage);

  return sequence?.at(0)?.type === "user" ? sequence : undefined;
}

/** List the unchecked parts of a message. Only a reply has any that count. */
function partsOf(message: Message): readonly unknown[] {
  if (message.type !== "assistant") {
    return [];
  }

  return message.content ?? [];
}

/** One tool call and the key of the work that it may have started. */
type KeyedCall = {
  /** Join the message ID and the call ID with a slash, or hold the digest of a longer text. */
  readonly key: string;

  /** The checked call. */
  readonly call: ToolCall;
};

/** Bound the length of a readable key in characters. */
const keyLimit = 256;

/** Name a call by its message and its own ID. Nothing else limits the length of these IDs. */
function boundedKey(message: string, call: string) {
  const joined = `${message}/${call}`;

  return joined.length <= keyLimit ? joined : `sha256:${sha256(joined)}`;
}

/** Read the tool calls of one message, or nothing if one of them is unclear. */
function readCalls(message: Message) {
  const calls: KeyedCall[] = [];

  for (const part of partsOf(message)) {
    if (!isToolPart(part)) {
      continue;
    }

    if (!isToolCall(part)) {
      return undefined;
    }

    calls.push({
      key: boundedKey(message.id, part.id),
      call: part,
    });
  }

  return calls;
}

/** Return the key of one call. */
function callKey({ key }: KeyedCall) {
  return key;
}

/** Detect two calls whose work could not be told apart. */
function hasRepeatedKey(calls: readonly KeyedCall[]) {
  return new Set(calls.map(callKey)).size !== calls.length;
}

/** Read all tool calls in their order, or nothing if one is unclear or shares its key. */
function collectCalls(sequence: readonly Message[]) {
  const collected: KeyedCall[] = [];

  for (const message of sequence) {
    const calls = readCalls(message);

    if (calls === undefined) {
      return undefined;
    }

    collected.push(...calls);
  }

  return hasRepeatedKey(collected) ? undefined : collected;
}

/** Tell whether a call to an agent is over, so that a child session must exist. */
function isCompletedDelegation({ name, state }: ToolCall) {
  return name === "subagent" && state.status === "completed";
}

/** Tell whether a call failed although its command had a shell, whose process can still run. */
function isInterruptedCommand({ name, state }: ToolCall) {
  return name === "shell" && isFailedShell(state);
}

/** Tell whether a call left work behind that the history has to name. */
function leftWork(call: ToolCall) {
  return (
    isRunningWork(call.state.metadata) || isCompletedDelegation(call) || isInterruptedCommand(call)
  );
}

/** Background work without the key of its call. */
type NativeWork = Omit<
  StartedWork,
  /** The key comes from the message and the call, not from the tool. */
  "key"
>;

/** Name a running child session, or nothing if its metadata does not. */
function runningChild(metadata: unknown): NativeWork | undefined {
  if (!isRunningChild(metadata)) {
    return undefined;
  }

  return {
    kind: "child",
    native: metadata.sessionID,
  };
}

/** Name a running command, or nothing if its metadata does not. */
function runningCommand(metadata: unknown): NativeWork | undefined {
  if (!isRunningCommand(metadata)) {
    return undefined;
  }

  return {
    kind: "command",
    native: metadata.shellID,
  };
}

/** Name the command of a failed call, or nothing if the call names no shell. */
function foregroundCommand(state: ToolCall["state"]): NativeWork | undefined {
  if (!isFailedShell(state)) {
    return undefined;
  }

  return {
    kind: "command",
    native: state.metadata.shellID,
    foreground: true,
  };
}

/** Name the work that a call left behind. Work of any other tool has no known identity. */
function nameWork({ name, state }: ToolCall) {
  switch (name) {
    case "subagent":
      return runningChild(state.metadata);

    case "shell":
      // A failed call can still report a command in the background, so this report counts first.
      return runningCommand(state.metadata) ?? foregroundCommand(state);

    default:
      return undefined;
  }
}

/** List the background work in the order of its calls, or nothing if a call is unclear. */
function collectStartedWork(sequence: readonly Message[]) {
  const calls = collectCalls(sequence);

  if (calls === undefined) {
    return undefined;
  }

  const started: StartedWork[] = [];

  for (const { key, call } of calls) {
    if (!leftWork(call)) {
      continue;
    }

    const work = nameWork(call);

    // Leaving out work that nobody can name would hide a writer from the stage.
    if (work === undefined) {
      return undefined;
    }

    started.push({
      key,
      ...work,
    });
  }

  return started;
}

/** Tell a result of background work from the other messages. */
function isResult(message: Message): message is ResultMessage {
  return message.type === "synthetic";
}

/** Leave out an absent exit code, so that no key holds `undefined`. */
function exitField(exit: WorkResult["exit"]): Pick<WorkResult, "exit"> {
  return exit === undefined
    ? {}
    : {
        exit,
      };
}

/** Translate the metadata of a result into the terms of started work. */
function readResult({ metadata }: Pick<ResultMessage, "metadata">): WorkResult {
  if (metadata.source === "subagent") {
    return {
      kind: "child",
      native: metadata.childID,
      state: metadata.state,
    };
  }

  return {
    kind: "command",
    native: metadata.shellID,
    state: metadata.state,
    ...exitField(metadata.exit),
  };
}

/** List the returned results in their order. */
function collectResults(sequence: readonly Message[]) {
  return sequence.filter(isResult).map(readResult);
}

/** Tell a rest from the other messages. */
function isRest(message: Message): message is RestMessage {
  return message.type === "idle";
}

/** Return the outcome that one rest reports. */
function outcomeOf({ outcome }: RestMessage) {
  return outcome;
}

/** List the outcomes of all rests in their order. */
function restOutcomes(messages: readonly Message[]) {
  return messages.filter(isRest).map(outcomeOf);
}

/** One prompt and the messages before the next prompt. */
type Exchange = {
  /** Identify the message with the prompt. */
  readonly prompt: string;

  /** The messages after the prompt, in their order. */
  readonly messages: Message[];
};

/** Split a sequence that starts with a prompt before each of its prompts. */
function splitExchanges(sequence: readonly Message[]) {
  const exchanges: Exchange[] = [];

  for (const message of sequence) {
    if (message.type === "user") {
      exchanges.push({
        prompt: message.id,
        messages: [],
      });
    } else {
      exchanges.at(-1)?.messages.push(message);
    }
  }

  return exchanges;
}

/** Tell whether nothing followed the last rest. */
function endsAtRest(messages: readonly Message[]) {
  return messages.at(-1)?.type === "idle";
}

/** Join the outcomes of a round. The worst one counts. */
function worstOutcome(outcomes: readonly RestMessage["outcome"][]) {
  if (outcomes.includes("failed")) {
    return "failed";
  }

  if (outcomes.includes("interrupted")) {
    return "interrupted";
  }

  return "succeeded";
}

/** Report how the round ended that begins with the first of these exchanges. */
function roundOutcome(exchanges: readonly Exchange[]): SessionRound["outcome"] {
  const outcomes: RestMessage["outcome"][] = [];

  for (const { messages } of exchanges) {
    outcomes.push(...restOutcomes(messages));

    // A prompt that arrives while the session works ends together with the round after it.
    if (endsAtRest(messages)) {
      return worstOutcome(outcomes);
    }
  }

  return "pending";
}

/** Report one round for each prompt, in their order. */
function collectRounds(sequence: readonly Message[]) {
  const exchanges = splitExchanges(sequence);

  /** Follow one prompt through its own and the later exchanges. */
  function readRound({ prompt }: Exchange, index: number): SessionRound {
    return {
      prompt,
      outcome: roundOutcome(exchanges.slice(index)),
    };
  }

  return exchanges.map(readRound);
}

/** Read the rounds and the background work of any session, or nothing if a message is unclear. */
export function workHistory(messages: readonly unknown[]): WorkHistory | undefined {
  const sequence = readSequence(messages);

  if (sequence === undefined) {
    return undefined;
  }

  const started = collectStartedWork(sequence);

  if (started === undefined) {
    return undefined;
  }

  return {
    ids: collectHistoryIds(sequence),
    rounds: collectRounds(sequence),
    rests: restOutcomes(sequence).length,
    started,
    results: collectResults(sequence),
  };
}

/** The rest with which a history ends. */
export type FinalRest = Pick<
  RestMessage,
  /** Report how the work before the rest ended. */
  "outcome"
> & {
  /** Receive the time of the rest in milliseconds. It is absent if OpenCode gave no usable one. */
  readonly created?: number;
};

/** The times that OpenCode records for a message and for an entry of the inbox. */
const recordedTime = S.Struct({
  /** Receive the time of creation in milliseconds. */
  created: S.Finite,
});

/** Recognize a rest without a check of the messages before it. */
const isFinalRest = S.is(restMessage);

/** Recognize a message with a usable time of creation. */
const isTimed = S.is(
  S.Struct({
    /** Hold the time of creation. */
    time: recordedTime,
  }),
);

/** Leave out an unusable time, so that no key holds `undefined`. */
function createdField(message: unknown): Pick<FinalRest, "created"> {
  if (!isTimed(message)) {
    return {};
  }

  return {
    created: message.time.created,
  };
}

/** Find the rest with which a history ends. A session that still works has none. */
export function finalRest(messages: readonly unknown[]): FinalRest | undefined {
  const last = messages.at(-1);

  if (!isFinalRest(last)) {
    return undefined;
  }

  return {
    outcome: last.outcome,
    ...createdField(last),
  };
}

/** An entry of the inbox with the result of background work. */
const resultEntry = S.Struct({
  /** Tell a result from the messages of a user. */
  type: S.Literal("synthetic"),

  /** Hold the time at which the result arrived. */
  time: recordedTime,

  /** Hold the message that waits for its delivery. */
  payload: S.Struct({
    /** Name the work and its end. The text of the entry proves neither. */
    metadata: resultMetadata,
  }),
});

/** Receive an entry of the inbox whose relevant fields are checked. */
type ResultEntry = typeof resultEntry.Type;

/** Refuse an entry that is no result or lacks a field that counts. */
const isResultEntry = S.is(resultEntry);

/** Read all entries of an inbox in their order, or nothing if one of them is unclear. */
function readEntries(inbox: readonly unknown[]) {
  const entries: ResultEntry[] = [];

  for (const entry of inbox) {
    // Leaving out an unclear entry could hide work from the stage, whenever it arrived.
    if (!isResultEntry(entry)) {
      return undefined;
    }

    entries.push(entry);
  }

  return entries;
}

/** Return the result that one entry holds. */
function resultOf({ payload }: ResultEntry) {
  return readResult(payload);
}

/** List the results that arrived no later than the rest. OpenCode still delivers later ones. */
function collectParked(entries: readonly ResultEntry[], restedAt: number) {
  /** Tell whether an entry already waited when the session came to rest. */
  function isParked({ time }: ResultEntry) {
    return time.created <= restedAt;
  }

  return entries.filter(isParked).map(resultOf);
}

/**
 * Read the results that wait in the inbox of a session although nothing will deliver them.
 * @param rest The interrupted rest with which the history of the session ends.
 * @param inbox The unchecked entries of the inbox.
 * @returns The results that arrived no later than the rest. Nothing if an entry is unclear or
 * the rest has no time.
 */
export function parkedResults(
  rest: FinalRest,
  inbox: readonly unknown[],
): readonly WorkResult[] | undefined {
  const { created } = rest;

  // Without this time a result that nothing delivers looks like one that is on its way.
  if (created === undefined) {
    return undefined;
  }

  const entries = readEntries(inbox);

  return entries === undefined ? undefined : collectParked(entries, created);
}

/** Tell whether a session begins with the prompt of this dispatch. */
function beginsWithDispatch(target: Target, [first]: readonly unknown[]) {
  return isPrompt(first) && namesDispatch(target, first.metadata);
}

/** Read the session that Tessera prompted once for this target. */
export function ownWorkHistory(
  target: Target,
  messages: readonly unknown[],
): WorkHistory | undefined {
  if (!beginsWithDispatch(target, messages)) {
    return undefined;
  }

  const observed = workHistory(messages);

  // Tessera sends one prompt, so a second one means that somebody else steers the session.
  return observed?.rounds.length === 1 ? observed : undefined;
}
