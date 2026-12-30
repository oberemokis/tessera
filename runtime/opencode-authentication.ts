import { Effect } from "effect";
import { startupEvidence } from "./opencode-settings.ts";
// The module of the adapter imports this one, so a value of it would close a cycle.
import type { remote } from "./opencode.ts";
import { findingFor, type ControlEvidence } from "./restrictions.ts";
import { RuntimeFailure } from "./runtime.ts";

/** Refuse a service that anybody on this machine can control, whatever the stage can run without. */
function openServiceFailure(stage: string) {
  /** Explain one startup control under the name of the stage. */
  function explain(item: ControlEvidence) {
    return findingFor(stage, item);
  }

  return new RuntimeFailure({
    reason: "Denied",
    blockers: startupEvidence("service", "Unapproved").map(explain),
  });
}

/**
 * Require that a service refuses requests without credentials. Sends one `GET /api/info`, because
 * some other addresses of OpenCode answer everybody even with a password.
 * @param baseUrl Bare origin of the service.
 * @param send Transport that adds no credentials.
 * @param stage Name of the restricted stage, which each blocker repeats.
 * @param bounded Transport limit of the adapter, which sets the deadline and hides the cause.
 * @returns Nothing if the service answers 401. The effect fails with `Denied` and one blocker for
 * each startup control on any other answer, and with `UnknownOutcome` without an answer.
 */
export function requireAuthenticated(
  baseUrl: string,
  send: typeof fetch,
  stage: string,
  bounded: typeof remote,
): Effect.Effect<void, RuntimeFailure> {
  /** Send one request that opens no project and starts no plugin or server. */
  async function requestStatus(signal: AbortSignal) {
    const response = await send(new URL("/api/info", baseUrl), {
      // The target of a redirect could ask for a password that this service does not need.
      redirect: "manual",
      signal,
    });

    // The status alone decides. An open service could send anything in the body.
    await response.body?.cancel();

    return response.status;
  }

  return Effect.gen(
    /** Send the request once and accept only a refusal. */
    function* requireRefusal() {
      const status = yield* bounded(requestStatus);

      if (status !== 401) {
        return yield* openServiceFailure(stage);
      }
    },
  );
}
