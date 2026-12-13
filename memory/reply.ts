import { Result } from "effect";

const instructions = {
  short: "Lead with the result in one to three sentences or a few bullets. Link longer reports.",
  standard: "Give the result, key reasons and relevant next steps.",
  detailed: "Include supporting evidence, trade-offs and examples where useful.",
};
const preserve =
  "Preserve blockers, failed checks, decisions and complete deliverables. Never shorten structured handoffs.";
const key = "output.responseLength";

/** Projection of the responding agent's resolved run snapshot. */
export type Preferences = {
  values: Readonly<Record<string, unknown>>;
  origins: Readonly<Record<string, readonly string[]>>;
};

function valid(value: unknown): value is keyof typeof instructions {
  return typeof value === "string" && Object.hasOwn(instructions, value);
}

/** Only the current response sees the explicit turn request. */
export function replyInstructions(settings: Preferences, turn?: string) {
  const saved = Object.hasOwn(settings.values, key) ? settings.values[key] : "short";
  const source = settings.origins[key]?.at(-1) ?? "platform";
  if (!valid(saved)) return Result.fail({ reason: "ResponseLength", source });

  const length = turn ?? saved;
  if (!valid(length)) return Result.fail({ reason: "ResponseLength", source: "turn" });

  return Result.succeed(
    Object.freeze({
      length,
      source: turn === undefined ? source : "turn",
      instructions: `${instructions[length]} ${preserve}`,
    }),
  );
}

type Failure<T> = {
  check: string;
  blocker: string;
  reference: string;
  report: string;
  handoff: T;
  next?: string;
  evidence?: string;
};

/** Format the chat surface independently of the complete report and machine handoff. */
export function failedReply<T>(reply: { length: keyof typeof instructions }, failure: Failure<T>) {
  const { check, blocker, reference, report, handoff, next, evidence } = failure;
  const lines = [`${check} failed: ${blocker}. Full report: ${reference}`];

  if (reply.length !== "short" && next) lines.push(next);
  if (reply.length === "detailed" && evidence) lines.push(evidence);

  return { message: lines.join("\n"), report, handoff };
}
