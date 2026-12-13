import type { Evaluation } from "./core/harness.ts";
import type { HarnessHost } from "./harness.ts";
import type { Options } from "./runtime/opencode.ts";

export const revision = "a".repeat(40);

function evaluate({ stage, objective, attempt, observation }: Evaluation) {
  if (stage._tag === "agent") return { status: "passed", reference: observation };

  switch (stage.rule) {
    case "revision":
      return {
        status: objective.revision === revision ? "passed" : "failed",
        reference: `revision:${objective.revision}`,
      };
    case "linked":
      return { status: "passed", reference: attempt.input?.reference };
    case "correct":
      return attempt.feedback
        ? { status: "passed", reference: `corrected:${attempt.feedback}` }
        : { status: "retry", reference: "missing-input" };
    case "retry":
      return { status: "retry", reference: `failure:${attempt.number}` };
    default:
      return { status: "failed", reference: "unknown-rule" };
  }
}

export function client(service?: Options): HarnessHost {
  return {
    allow: () => true,
    admit: () => true,
    evaluatorVersion: "fixture-v1",
    evaluate,
    ...(service ? { service } : {}),
  };
}
