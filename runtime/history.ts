import { isDeepStrictEqual } from "node:util";
import { Schema as S } from "effect";
import type { Target } from "./runtime.ts";

const id = S.String.check(S.isPattern(/\S/u));
const message = S.Struct({ id, type: S.Literals(["user", "assistant", "idle"]) });
const terminal = S.Struct({ outcome: S.Literals(["succeeded", "failed", "interrupted"]) });
const valid = S.is(message);

export function correlation(target: Target) {
  return {
    execution: target.executionId,
    attempt: target.attemptId,
    operation: target.operationId,
  };
}

function ordered(messages: readonly unknown[]) {
  const seen = new Map<string, typeof message.Type>();
  const sequence = [];
  let previous: string | undefined;

  for (const item of messages) {
    if (!valid(item)) return undefined;

    if (seen.has(item.id)) {
      if (previous !== item.id || !isDeepStrictEqual(item, seen.get(item.id))) return undefined;

      continue;
    }

    previous = item.id;
    seen.set(item.id, item);
    sequence.push(item);
  }

  return sequence;
}

/** Validate a single-prompt stream. An idle observation still needs independent session status. */
export function history(target: Target, messages: readonly unknown[]) {
  const sequence = ordered(messages);
  if (!sequence) return undefined;

  const [first, ...rest] = sequence;
  if (
    first?.type !== "user" ||
    !("metadata" in first) ||
    !isDeepStrictEqual(first.metadata, correlation(target))
  )
    return undefined;

  const last = rest.at(-1);
  const body = last?.type === "idle" ? rest.slice(0, -1) : rest;
  if (body.some((item) => item.type !== "assistant")) return undefined;

  const ids = sequence.map((item) => item.id);
  if (last?.type !== "idle") return { ids, first, body, outcome: undefined };
  if (!S.is(terminal)(last)) return undefined;

  return { ids, first, body, outcome: last.outcome };
}
