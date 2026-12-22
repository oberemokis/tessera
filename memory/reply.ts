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
  /** Provide the responding agent's resolved preference values by setting name. */
  values: Readonly<Record<string, unknown>>;

  /** List each setting's sources in order; the last identifies its effective source. */
  origins: Readonly<Record<string, readonly string[]>>;
};

/** Accept only short, standard, or detailed reply lengths. */
function valid(value: unknown): value is keyof typeof instructions {
  return typeof value === "string" && Object.hasOwn(instructions, value);
}

/** Identify the layer responsible for an invalid response preference. */
function invalidResponseLength(source: string) {
  return Result.fail({
    reason: "ResponseLength",
    source,
  });
}

/** Keep the mandatory handoff instructions independent of the selected response length. */
function responsePreference(length: keyof typeof instructions, source: string) {
  return Result.succeed(
    Object.freeze({
      length,
      source,
      instructions: `${instructions[length]} ${preserve}`,
    }),
  );
}

/** Only the current response sees the explicit turn request. */
export function replyInstructions(settings: Preferences, turn?: string) {
  const saved = Object.hasOwn(settings.values, key) ? settings.values[key] : "short";

  const source = settings.origins[key]?.at(-1) ?? "platform";
  // A turn override must not mask a broken saved preference.
  if (!valid(saved)) {
    return invalidResponseLength(source);
  }

  const length = turn ?? saved;
  if (!valid(length)) {
    return invalidResponseLength("turn");
  }

  return responsePreference(length, turn === undefined ? source : "turn");
}

/** Supply failure details, a report reference, the full report, and a handoff. */
type Failure<T> = {
  /** Name the failed check for the chat message. */
  check: string;

  /** Explain what caused the check to fail. */
  blocker: string;

  /** Provide the full report reference for every reply length. */
  reference: string;

  /** Supply the complete report that the reply returns unchanged. */
  report: string;

  /** Supply the machine handoff that the reply returns unchanged. */
  handoff: T;

  /** Optionally provide a next step for standard and detailed replies. */
  next?: string;

  /** Optionally provide supporting evidence for detailed replies only. */
  evidence?: string;
};

/** Keep the blocker and full report link even in the shortest response. */
function failureSummary(check: string, blocker: string, reference: string) {
  return `${check} failed: ${blocker}. Full report: ${reference}`;
}

/** Add a proposed next step only when one was supplied. */
function standardFailure(summary: string, next?: string) {
  return next ? `${summary}\n${next}` : summary;
}

/** Preserve the selected next step before appending evidence. */
function detailedFailure(message: string, evidence?: string) {
  return evidence ? `${message}\n${evidence}` : message;
}

/** Format the chat surface independently of the complete report and machine handoff. */
export function failedReply<T>(
  reply: {
    /** Short covers the failure, standard allows next steps, and detailed also allows evidence. */
    length: keyof typeof instructions;
  },
  failure: Failure<T>,
) {
  const { check, blocker, reference, report, handoff, next, evidence } = failure;

  const summary = failureSummary(check, blocker, reference);

  const message = reply.length === "short" ? summary : standardFailure(summary, next);

  return {
    message: reply.length === "detailed" ? detailedFailure(message, evidence) : message,
    report,
    handoff,
  };
}
