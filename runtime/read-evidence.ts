import { isDeepStrictEqual } from "node:util";
import { Schema as S } from "effect";
import { history } from "./history.ts";
import { fingerprint, type ReadPlan, researchAgent } from "./read-profile.ts";
import type { Target } from "./runtime.ts";

/** Supply a user message containing the opening prompt text. */
const prompt = S.Struct({
  /** Identify the user as the prompt's author. */
  type: S.Literal("user"),
  /** Supply the prompt text for exact comparison with the read plan. */
  text: S.String,
});

/** Supply an assistant message from the build agent with an identifier and content. */
const assistant = S.Struct({
  /** Provide the identifier of this assistant message. */
  id: S.String,

  /** Mark this message as an assistant response. */
  type: S.Literal("assistant"),

  /** Name the build agent as the research assistant. */
  agent: S.Literal(researchAgent),

  /** Supply an array of assistant content items for separate validation. */
  content: S.Array(S.Unknown),
});

/** Classify each assistant content part as text, reasoning, or a tool call. */
const part = S.Struct({
  /** The part type distinguishes ordinary text, reasoning, and tool calls. */
  type: S.Literals([
    /** Text identifies ordinary assistant output rather than a tool call. */
    "text",
    /** Reasoning identifies assistant analysis and does not count as a tool call. */
    "reasoning",
    /** A tool part counts toward the single permitted call. */
    "tool",
  ]),
});

/** Supply a nonempty call identifier, tool name, and state containing status and input. */
const tool = S.Struct({
  /** Provide a nonempty identifier for the tool call. */
  id: S.NonEmptyString,

  /** Name the tool for comparison with the planned action. */
  name: S.String,

  /** Provide the tool call's status and input together. */
  state: S.Struct({
    /** Preserve the reported state until completed output can be verified separately. */
    status: S.String,
    /** Supply any input value for strict comparison with the planned tool arguments. */
    input: S.Unknown,
  }),
});

/** Provide a completed call with a positive integer timestamp and one untruncated text item. */
const completed = S.Struct({
  /** Provide timing information that includes the tool's completion timestamp. */
  time: S.Struct({
    /** Supply the positive Unix timestamp in milliseconds recorded by OpenCode. */
    completed: S.Int.check(S.isGreaterThan(0)),
  }),

  /** Report completed status, one text item, and metadata confirming no truncation. */
  state: S.Struct({
    /** Mark the tool call as completed. */
    status: S.Literal("completed"),

    /** Supply exactly one text item as the tool's output. */
    content: S.Tuple([
      /** The sole output item pairs a text tag with its string content. */
      S.Struct({
        /** Identify the tool's output item as text. */
        type: S.Literal("text"),
        /** Supply the tool's output string for receipt parsing. */
        text: S.String,
      }),
    ]),

    /** Provide metadata confirming that the tool returned untruncated content. */
    metadata: S.Struct({
      /** A false flag confirms that no truncation occurred. */
      truncated: S.Literal(false),
    }),
  }),
});

/** Supply a receipt with its source scope, completion confirmation, and JSON result. */
const receipt = S.Struct({
  /** Identify the source scope that the receipt covers. */
  scope: S.String,
  /** Supply true to confirm that the source result is complete. */
  complete: S.Literal(true),
  /** Provide the source result as a JSON value for fingerprinting. */
  result: S.Json,
});

/** Return the sole tool part and message identifier, or nothing for invalid streams. */
function singleTool(messages: readonly unknown[]) {
  const calls = [];

  for (const message of messages) {
    if (!S.is(assistant)(message)) {
      return undefined;
    }

    if ("error" in message) {
      return undefined;
    }

    for (const item of message.content) {
      if (!S.is(part)(item)) {
        return undefined;
      }

      if (item.type === "tool") {
        calls.push({
          message: message.id,
          item,
        });
      }
    }
  }

  return calls.length === 1 ? calls[0] : undefined;
}

/** Bind a call fingerprint only to the single planned action with its exact inputs. */
function matchingTool(messages: readonly unknown[], plan: ReadPlan) {
  const call = singleTool(messages);

  const item = call?.item;

  if (!call) {
    return undefined;
  }

  /** Inspect arguments only on messages that match the tool schema. */
  function isToolItem(value: unknown) {
    return S.is(tool)(value);
  }

  if (!isToolItem(item)) {
    return undefined;
  }

  const { message } = call;

  /** The tool name differs from the planned action or inputs fail strict comparison. */
  const mismatchesActionOrInput = () =>
    item.name !== plan.action || !isDeepStrictEqual(item.state.input, plan.input);

  if (mismatchesActionOrInput()) {
    return undefined;
  }

  const key = fingerprint([message, item.id]);

  return {
    message,
    item,
    key,
  };
}

/** Match the exact single-prompt, single-call stream; model text cannot stand in for a tool. */
export function readCall(target: Target, messages: readonly unknown[], plan: ReadPlan) {
  const stream = history(target, messages);

  if (!stream) {
    return undefined;
  }

  /** The verified stream must start with the planned read prompt. */
  function hasExactPrompt(first: unknown) {
    return S.is(prompt)(first) && first.text === plan.text;
  }

  if (!hasExactPrompt(stream.first)) {
    return undefined;
  }

  const call = matchingTool(stream.body, plan);
  if (!call) {
    return undefined;
  }

  return {
    ...call,
    outcome: stream.outcome,
  };
}

/** Receive the matched tool call, message identifier, call fingerprint, and stream outcome. */
type Call = NonNullable<ReturnType<typeof readCall>>;

/**
 * Fingerprint the result only when its receipt belongs to the expected scope.
 * @param text Serialized tool response.
 * @param scope Expected access scope identifier.
 * @returns Result fingerprint, or undefined for invalid or unrelated evidence.
 */
function resultHash(text: string, scope: string) {
  try {
    const value: unknown = JSON.parse(text);

    if (!S.is(receipt)(value)) {
      return undefined;
    }

    if (value.scope !== scope) {
      return undefined;
    }

    return fingerprint(value.result);
  } catch {
    return undefined;
  }
}

/** Only a complete, source-scoped result from the fenced call can yield provenance. */
export function evidence(
  plan: ReadPlan,
  call: Call,
  grant:
    /** Supply the granted call's fingerprint for comparison with the observed call. */
    | string
    /** Null means no tool call holds a read grant. */
    | null,
) {
  const item = call.item;

  /** A successful call can only supply evidence for its own grant. */
  function hasCompletedGrant() {
    return grant === call.key && call.outcome === "succeeded";
  }

  if (!hasCompletedGrant()) {
    return undefined;
  }

  if (!S.is(completed)(item)) {
    return undefined;
  }

  const hash = resultHash(item.state.content[0].text, plan.scope);
  if (!hash) {
    return undefined;
  }

  return {
    source: structuredClone(plan.source),
    message: call.message,
    // The model supplies the call identifier. Keep its value out of evidence.
    callHash: call.key,
    observedAt: item.time.completed,
    hash,
  };
}
