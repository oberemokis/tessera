import { Result } from "effect";
import type { Evaluation } from "./core/harness.ts";
import type { HarnessHost } from "./harness.ts";
import { createRegistry } from "./runtime/adapters.ts";
import { openCodeExecutor, type Options } from "./runtime/opencode.ts";

export const revision = "a".repeat(40);

/** Report a successful fixture stage with the original observation or input reference. */
function passed(reference: unknown) {
  return {
    status: "passed",
    reference,
  };
}

/** Request another attempt with feedback identifying the failed input. */
function retry(reference: string) {
  return {
    status: "retry",
    reference,
  };
}

/** Reject a mismatched revision or an unrecognized fixture rule permanently. */
function failed(reference: string) {
  return {
    status: "failed",
    reference,
  };
}

/** Keep the observed revision in the evidence even when the comparison fails. */
function verifyRevision(actual: string) {
  const reference = `revision:${actual}`;

  return actual === revision ? passed(reference) : failed(reference);
}

/** Pass agent stages, evaluate other stages by rule, and fail unknown rules. */
function evaluate({ stage, objective, attempt, observation }: Evaluation) {
  if (stage._tag === "agent") {
    return passed(observation);
  }

  switch (stage.rule) {
    case "revision":
      return verifyRevision(objective.revision);
    case "linked":
      return passed(attempt.input?.reference);
    case "correct":
      return attempt.feedback ? passed(`corrected:${attempt.feedback}`) : retry("missing-input");
    case "retry":
      return retry(`failure:${attempt.number}`);
    default:
      return failed("unknown-rule");
  }
}

/** Trust OpenCode as the only executor, at the directory and workspace its caller supplied. */
function openCodeOnly(service: Options) {
  const { directory, workspace } = service;

  return {
    executors: Result.getOrThrow(createRegistry([openCodeExecutor(service)])),
    place: {
      directory,
      workspace,
    },
  };
}

/** Omit the executors and their place for the default in-process host. */
function fixtureExecutors(service?: Options) {
  return service ? openCodeOnly(service) : {};
}

/** Create a permissive harness host with fixture evaluation and, given a service, one executor. */
export function client(service?: Options): HarnessHost {
  return {
    /** Grant every permission request the fixture host receives. */
    allow: () => true,

    /** Approve every admission request to the fixture host. */
    admit: () => true,
    evaluatorVersion: "fixture-v1",
    evaluate,
    ...fixtureExecutors(service),
  };
}
