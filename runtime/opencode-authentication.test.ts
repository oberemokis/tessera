import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { requireAuthenticated } from "./opencode-authentication.ts";
import { remote } from "./opencode.ts";
import type { Control } from "./restrictions.ts";
import { startupControls } from "./route-fixture.ts";
import { RuntimeFailure } from "./runtime.ts";

/** The synthetic origin of the service. */
const baseUrl = "http://127.0.0.1:4096";

/** The synthetic name of the restricted stage. */
const stage = "synthetic-stage";

/** Keep what a test can observe of one sent request. */
type Sent = {
  /** The full address of the request. */
  readonly url: string;

  /** What the transport does with a redirect. */
  readonly redirect: string;

  /** The credentials of the request, or null without any. */
  readonly authorization: string | null;
};

/** Record each request and answer it in the given way. */
function transport(answer: () => Response) {
  const requests: Sent[] = [];

  const send = vi.fn<typeof fetch>(
    /** Keep the request and give the answer of the test. */
    async function sendRequest(input, init) {
      const request = new Request(input, init);

      requests.push({
        url: request.url,
        redirect: request.redirect,
        authorization: request.headers.get("authorization"),
      });

      return answer();
    },
  );

  return {
    send,
    requests,
  };
}

/** Answer every request with one status. */
function answering(status: number) {
  /** Build a fresh response without a body. */
  function answer() {
    return new Response(null, {
      status,
    });
  }

  return transport(answer);
}

/** Answer no request at all. */
function unanswering() {
  /** Fail as a transport without a connection does. */
  function fail(): Response {
    throw new TypeError("synthetic transport failure");
  }

  return transport(fail);
}

/** Require authentication of the synthetic service over one transport. */
function requireOver(send: typeof fetch) {
  return requireAuthenticated(baseUrl, send, stage, remote);
}

/** Describe the blocker of one startup control for a service that anybody can control. */
function openBlocker(control: Control) {
  return {
    stage,
    control,
    verdict: "deny",
    source: "service",
    rule: "Unapproved",
  };
}

/** The service is refused with one blocker for each startup control, and no other one. */
function expectDenied(failure: unknown) {
  expect(failure).toBeInstanceOf(RuntimeFailure);

  expect(failure).toHaveProperty("reason", "Denied");

  expect(failure).toHaveProperty("blockers", startupControls.map(openBlocker));
}

/** The outcome of the request is unknown. */
function expectUnknown(failure: unknown) {
  expect(failure).toBeInstanceOf(RuntimeFailure);

  expect(failure).toHaveProperty("reason", "UnknownOutcome");
}

/** The service is admitted without a value. */
function expectAdmitted(outcome: unknown) {
  expect(outcome).toBeUndefined();
}

/** One anonymous request went to the information address and follows no redirect. */
function expectAnonymousRequest(requests: readonly Sent[]) {
  expect(requests).toStrictEqual([
    {
      url: `${baseUrl}/api/info`,
      redirect: "manual",
      authorization: null,
    },
  ]);
}

describe(
  "requireAuthenticated",
  /** Cover the judgement of the answer to an anonymous request. */
  function coverAuthentication() {
    it.each([200, 302, 403, 500])(
      "refuse a service that answers %i without credentials",
      /** The same stage passes over a service that answers 401. */
      async function refuseOpenService(status) {
        const open = answering(status);

        const closed = answering(401);

        const failure = await Effect.runPromise(Effect.flip(requireOver(open.send)));

        const admitted = await Effect.runPromise(requireOver(closed.send));

        expectDenied(failure);

        expectAdmitted(admitted);
      },
    );

    it(
      "report an unknown outcome when no answer arrives",
      /** The same stage passes once the service answers 401. */
      async function reportSilentService() {
        const silent = unanswering();

        const closed = answering(401);

        const failure = await Effect.runPromise(Effect.flip(requireOver(silent.send)));

        const admitted = await Effect.runPromise(requireOver(closed.send));

        expectUnknown(failure);

        expectAdmitted(admitted);
      },
    );

    it(
      "send one anonymous request to the information address",
      /** The request carries no credentials and follows no redirect. */
      async function sendAnonymously() {
        const closed = answering(401);

        const admitted = await Effect.runPromise(requireOver(closed.send));

        expectAdmitted(admitted);

        expectAnonymousRequest(closed.requests);
      },
    );
  },
);
