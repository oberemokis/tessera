import { isDeepStrictEqual } from "node:util";
import { Schema as S } from "effect";
import { history } from "./history.ts";
import { fingerprint, type ReadPlan, researchAgent } from "./read-profile.ts";
import type { Target } from "./runtime.ts";

const prompt = S.Struct({ type: S.Literal("user"), text: S.String });
const assistant = S.Struct({
  id: S.String,
  type: S.Literal("assistant"),
  agent: S.Literal(researchAgent),
  content: S.Array(S.Unknown),
});
const part = S.Struct({ type: S.Literals(["text", "reasoning", "tool"]) });
const tool = S.Struct({
  id: S.NonEmptyString,
  name: S.String,
  state: S.Struct({ status: S.String, input: S.Unknown }),
});
const completed = S.Struct({
  time: S.Struct({ completed: S.Int.check(S.isGreaterThan(0)) }),
  state: S.Struct({
    status: S.Literal("completed"),
    content: S.Tuple([S.Struct({ type: S.Literal("text"), text: S.String })]),
    metadata: S.Struct({ truncated: S.Literal(false) }),
  }),
});
const receipt = S.Struct({ scope: S.String, complete: S.Literal(true), result: S.Json });

function singleTool(messages: readonly unknown[]) {
  const calls = [];

  for (const message of messages) {
    if (!S.is(assistant)(message) || "error" in message) return undefined;

    for (const item of message.content) {
      if (!S.is(part)(item)) return undefined;
      if (item.type === "tool") calls.push({ message: message.id, item });
    }
  }

  return calls.length === 1 ? calls[0] : undefined;
}

/** Match the exact single-prompt, single-call stream; model text cannot stand in for a tool. */
export function readCall(target: Target, messages: readonly unknown[], plan: ReadPlan) {
  const stream = history(target, messages);
  if (!stream || !S.is(prompt)(stream.first) || stream.first.text !== plan.text) return undefined;

  const call = singleTool(stream.body);
  if (!call || !S.is(tool)(call.item)) return undefined;

  const { item, message } = call;
  if (item.name !== plan.action || !isDeepStrictEqual(item.state.input, plan.input))
    return undefined;

  const key = fingerprint([message, item.id]);
  return { message, item, key, outcome: stream.outcome };
}
type Call = NonNullable<ReturnType<typeof readCall>>;

function resultHash(text: string, scope: string) {
  try {
    const value: unknown = JSON.parse(text);
    if (!S.is(receipt)(value) || value.scope !== scope) return undefined;

    return fingerprint(value.result);
  } catch {
    return undefined;
  }
}

/** Only a complete, source-scoped result from the fenced call can yield provenance. */
export function evidence(plan: ReadPlan, call: Call, grant: string | null) {
  if (grant !== call.key || call.outcome !== "succeeded" || !S.is(completed)(call.item))
    return undefined;

  const hash = resultHash(call.item.state.content[0].text, plan.scope);
  if (!hash) return undefined;

  return {
    source: structuredClone(plan.source),
    message: call.message,
    // The model supplies the call identifier. Keep its value out of evidence.
    callHash: call.key,
    observedAt: call.item.time.completed,
    hash,
  };
}
