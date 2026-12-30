import { isDeepStrictEqual } from "node:util";
import { Schema as S } from "effect";
import type { Target } from "./runtime.ts";

/** Callers supply a message identifier containing at least one non-whitespace character. */
const id = S.String.check(S.isPattern(/\S/u));

/** Each message pairs a nonblank identifier with a user, assistant, or idle designation. */
const message = S.Struct({
  /** Callers supply a nonblank identifier for detecting duplicate messages. */
  id,
  /** The message type distinguishes user prompts, assistant replies, and idle observations. */
  type: S.Literals([
    /** A user message introduces the single prompt for the target. */
    "user",
    /** Assistant messages supply the response after the initial user prompt. */
    "assistant",
    /** A final idle observation reports an outcome but cannot confirm session status alone. */
    "idle",
  ]),
});

/** Callers supply an idle outcome indicating success, failure, or interruption. */
const terminal = S.Struct({
  /** The outcome distinguishes successful completion, failure, and interruption. */
  outcome: S.Literals([
    /** The idle observation reports successful completion of the operation. */
    "succeeded",
    /** The idle observation reports that the operation failed. */
    "failed",
    /** The idle observation reports interruption rather than success or failure. */
    "interrupted",
  ]),
});

/** Require a recognizable message before inspecting its place in history. */
const valid = S.is(message);

/**
 * Select the fields used to match a session to a dispatch.
 * @param target Runtime target recorded for the submitted operation.
 * @returns Execution, attempt and operation IDs in OpenCode metadata format.
 */
export function correlation(target: Target) {
  return {
    execution: target.executionId,
    attempt: target.attemptId,
    operation: target.operationId,
  };
}

/**
 * Tell whether the metadata of a session or a prompt names exactly this dispatch and nothing else.
 * @param target Target of the dispatch.
 * @param metadata Metadata of any shape, as the service returned it.
 * @returns False also for a further key, because Tessera never attaches one.
 */
export function namesDispatch(target: Target, metadata: unknown) {
  return isDeepStrictEqual(metadata, correlation(target));
}

/** A message that the pages of a history can repeat. */
type Identified = {
  /** Identify the message within its session. */
  readonly id: string;
};

/** Accept a repeated identifier only if it still denotes the immediately preceding message. */
function matchesPageBoundary(
  item: Identified,
  previous:
    /** Last accepted identifier in the ordered stream. */
    | string
    /** No message has been accepted yet. */
    | undefined,
  seen: ReadonlyMap<string, Identified>,
) {
  return previous === item.id && isDeepStrictEqual(item, seen.get(item.id));
}

/**
 * Collapse identical adjacent history messages without reordering them.
 * @param messages Remote messages in observation order.
 * @param accepts Recognizes the messages that the reader understands.
 * @returns Validated messages, or undefined for invalid data or a conflicting repeat.
 */
export function collapseRepeats<Accepted extends Identified>(
  messages: readonly unknown[],
  accepts: (item: unknown) => item is Accepted,
) {
  const seen = new Map<string, Accepted>();

  const sequence: Accepted[] = [];

  let previous:
    /** A string records the most recently accepted message identifier. */
    | string
    /** No previous identifier exists before the first accepted message. */
    | undefined;

  for (const item of messages) {
    if (!accepts(item)) {
      return undefined;
    }

    // Overlapping pages may repeat their boundary message, but not change or relocate it.
    if (seen.has(item.id)) {
      if (!matchesPageBoundary(item, previous, seen)) {
        return undefined;
      }

      continue;
    }

    previous = item.id;

    seen.set(item.id, item);

    sequence.push(item);
  }

  return sequence;
}

/** Only validated message shapes reach the prompt and response checks. */
type Message = typeof message.Type;

/** Bind the prompt to this dispatch before accepting any response text. */
function matchingPrompt(target: Target, sequence: Message[]) {
  const [first, ...rest] = sequence;

  if (first?.type !== "user") {
    return undefined;
  }

  if (!("metadata" in first)) {
    return undefined;
  }

  if (!namesDispatch(target, first.metadata)) {
    return undefined;
  }

  return {
    first,
    rest,
  };
}

/** A response must contain only assistant messages before the optional final idle event. */
function hasOtherAuthors(body: Message[]) {
  /** A new prompt or intermediate idle belongs to a different exchange. */
  function isNonAssistantMessage(item: Message) {
    return item.type !== "assistant";
  }

  return body.some(isNonAssistantMessage);
}

/** Preserve every validated identifier, including the prompt and any idle event. */
export function collectHistoryIds(sequence: readonly Identified[]) {
  /** Return one identifier in observation order. */
  function messageId(item: Identified) {
    return item.id;
  }

  return sequence.map(messageId);
}

/** A conversation without an idle event has no recorded outcome. */
function openHistory(conversation: Conversation) {
  return {
    ...conversation,
    outcome: undefined,
  };
}

/** Keep the idle event's outcome for reconciliation against independent session status. */
function closedHistory(conversation: Conversation, idle: typeof terminal.Type) {
  return {
    ...conversation,
    outcome: idle.outcome,
  };
}

/** The correlated user prompt and assistant body share one ordered identifier sequence. */
type Conversation = {
  /** Every accepted message ID, including any terminal idle event. */
  ids: string[];
  /** A user message bearing the exact operation metadata. */
  first: NonNullable<ReturnType<typeof matchingPrompt>>["first"];
  /** Only assistant messages can contribute tool calls or replies. */
  body: Message[];
};

/** Exclude a final idle marker, but reject an intermediate idle or a second author. */
function assistantReplies(rest: Message[], last?: Message) {
  const body = last?.type === "idle" ? rest.slice(0, -1) : rest;
  if (hasOtherAuthors(body)) {
    return undefined;
  }

  return body;
}

/** Validate a single-prompt stream. An idle observation still needs independent session status. */
export function history(target: Target, messages: readonly unknown[]) {
  const sequence = collapseRepeats<Message>(messages, valid);
  if (!sequence) {
    return undefined;
  }

  const prompt = matchingPrompt(target, sequence);
  if (!prompt) {
    return undefined;
  }

  const { first, rest } = prompt;

  const last = rest.at(-1);

  const body = assistantReplies(rest, last);

  if (!body) {
    return undefined;
  }

  const conversation = {
    ids: collectHistoryIds(sequence),
    first,
    body,
  };
  if (last?.type !== "idle") {
    return openHistory(conversation);
  }

  if (!S.is(terminal)(last)) {
    return undefined;
  }

  return closedHistory(conversation, last);
}
