import { Effect } from "effect";
import { startupEvidence } from "./opencode-settings.ts";
import type { ControlEvidence } from "./restrictions.ts";
import { RuntimeFailure } from "./runtime.ts";

/** Report that no answer arrived. The cause can name the address, so it is dropped. */
function reportNoAnswer() {
  return new RuntimeFailure({
    reason: "UnknownOutcome",
  });
}

/** Ask for the status of an anonymous request within 15 seconds. */
function anonymousStatus(baseUrl: string, send: typeof fetch) {
  return Effect.tryPromise({
    /** Send one request that opens no project and starts no plugin or server. */
    try: async function requestStatus(signal) {
      const response = await send(new URL("/api/info", baseUrl), {
        // The target of a redirect could ask for a password that this service does not need.
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      });

      // The status alone decides. An open service could send anything in the body.
      await response.body?.cancel();

      return response.status;
    },
    catch: reportNoAnswer,
  });
}

/** Refuse a service that anybody on this machine can control, whatever the stage can run without. */
function openServiceFailure(stage: string) {
  /** Explain one startup control under the name of the stage. */
  function toBlocker({ control, verdict, source, rule }: ControlEvidence) {
    return {
      stage,
      control,
      verdict,
      source,
      rule,
    };
  }

  return new RuntimeFailure({
    reason: "Denied",
    blockers: startupEvidence("service", "Unapproved").map(toBlocker),
  });
}

/**
 * Require that a service refuses requests without credentials. Sends one `GET /api/info`, because
 * some other addresses of OpenCode answer everybody even with a password.
 * @param baseUrl Bare origin of the service.
 * @param send Transport that adds no credentials.
 * @param stage Name of the restricted stage, which each blocker repeats.
 * @returns Nothing if the service answers 401. The effect fails with `Denied` and one blocker for
 * each startup control on any other answer, and with `UnknownOutcome` without an answer.
 */
export function requireAuthenticated(
  baseUrl: string,
  send: typeof fetch,
  stage: string,
): Effect.Effect<void, RuntimeFailure> {
  return Effect.gen(
    /** Send the request once and accept only a refusal. */
    function* requireRefusal() {
      const status = yield* anonymousStatus(baseUrl, send);

      if (status !== 401) {
        return yield* openServiceFailure(stage);
      }
    },
  );
}
