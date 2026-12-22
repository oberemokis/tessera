import { Effect, Layer, Result, Schema as S } from "effect";
import { expect, test } from "vitest";
import { negotiate, type Stage } from "./negotiation.ts";
import {
  AgentRuntime,
  Cancellation,
  Dispatch,
  Observation,
  Reconciliation,
  Sessions,
  RuntimeFailure,
  Target,
  type Offer,
} from "./runtime.ts";

const target = S.decodeUnknownSync(Target)({
  projectId: "PROJECT-a",
  runId: "RUN-one",
  executionId: "EXEC-one",
  stageId: "STAGE-build",
  attemptId: "ATTEMPT-one",
  operationId: "OP-one",
  workspace: "left",
  snapshot: "tree",
});

const stage: Stage = {
  target,
  required: ["tools"],
  optional: ["usage"],
  permitted: ["tools", "usage"],
  hard: {},
};

/** Offer tools, a four-call limit, and a 30-token estimate, defaulting to entry. */
function offer(
  phase:
    /** The default offer describes capabilities at initial stage entry. */
    | "entry"
    /** A resume offer describes capabilities when work resumes. */
    | "resume" = "entry",
): Offer {
  return {
    target,
    phase,
    capabilities: ["tools"],
    hard: {
      calls: 4,
    },
    estimates: {
      tokens: 30,
    },
  };
}

/** Negotiate stage entry using the supplied report as the runtime probe response. */
function check(request: Stage, report: Offer) {
  return Effect.runPromise(
    negotiate(request, "entry").pipe(
      Effect.provideService(AgentRuntime, {
        /** Return the supplied runtime report without inspecting the stage or phase. */
        probe: () => Effect.succeed(report),
      }),
    ),
  );
}

test(
  "expose missing usage and refuse to turn estimates or reports into enforceable budgets",
  /** Negotiation exposes missing usage and rejects estimates or reports as enforceable token limits. */
  async function rejectUnenforceableTokenLimits() {
    const optional = await check(stage, offer());

    expectNegotiation(optional, {
      ready: true,
      optionalGaps: ["usage"],
      estimates: {
        tokens: 30,
      },
    });

    const limited = {
      ...stage,
      hard: {
        tokens: 100,
      },
    };

    expectNegotiation(await check(limited, offer()), {
      ready: false,
      optionalGaps: ["usage"],
      unsupported: ["tokens"],
    });

    const reporting = {
      ...offer(),
      capabilities: ["tools", "usage"],
    };

    expectNegotiation(await check(limited, reporting), {
      ready: false,
      optionalGaps: [],
      unsupported: ["tokens"],
    });
  },
);

/**
 * Check the stage decision and the limits or gaps relevant to the request.
 * @param observed - Decision returned by the runtime probe.
 * @param expected - Required fields of the negotiated decision.
 * @returns Nothing; a mismatch fails the scenario.
 */
function expectNegotiation(observed: Awaited<ReturnType<typeof check>>, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** Advertise cancellation confirmation and metering on initial entry. */
function entryOffer(): Offer {
  return {
    ...offer("entry"),
    capabilities: ["confirmCancellation", "usage"],
  };
}

/** Advertise only session loading with no hard limits after restart. */
function resumeOffer(): Offer {
  return {
    ...offer("resume"),
    capabilities: ["loadSession"],
    hard: {},
  };
}

test(
  "reprobe on resume and separate session loading from confirmed termination",
  /** Resume negotiation probes again and distinguishes session loading from confirmed cancellation. */
  async function reassessCapabilitiesOnResume() {
    const request = {
      ...stage,
      required: ["confirmCancellation"],
      permitted: ["confirmCancellation", "loadSession", "usage"],
      hard: {
        calls: 2,
      },
    };

    /** Negotiate entry and then resume for the same stage, returning both decisions. */
    const run = Effect.gen(function* () {
      const entry = yield* negotiate(request, "entry");

      const resume = yield* negotiate(request, "resume");

      return {
        entry,
        resume,
      };
    });

    const result = await Effect.runPromise(
      run.pipe(
        Effect.provideService(AgentRuntime, {
          /** Offer cancellation confirmation and usage at entry, then only session loading on resume. */
          probe: (_, phase) => Effect.succeed(phase === "entry" ? entryOffer() : resumeOffer()),
        }),
      ),
    );

    expectNegotiation(result.entry, {
      ready: true,
      hard: {
        calls: 2,
      },
      optionalGaps: [],
    });

    expectNegotiation(result.resume, {
      ready: false,
      missing: ["confirmCancellation"],
      optionalGaps: ["usage"],
      unsupported: ["calls"],
    });
  },
);

test(
  "never grant a capability from runtime support alone",
  /** Runtime support alone cannot enable capabilities outside the stage's permission list. */
  async function requireCapabilityPermission() {
    const report = {
      ...offer(),
      capabilities: ["tools", "usage", "write"],
    };

    const restricted = await check(
      {
        ...stage,
        permitted: ["tools"],
      },
      report,
    );

    expectNegotiation(restricted, {
      ready: true,
      enabled: ["tools"],
      optionalGaps: ["usage"],
    });

    expectNegotiation(
      await check(
        {
          ...stage,
          permitted: [],
        },
        report,
      ),
      {
        ready: false,
        denied: ["tools"],
      },
    );
  },
);

test(
  "reject reports for another checkout, attempt or phase and malformed ceilings",
  /** Negotiation rejects mismatched reports, unexpected fields, and invalid runtime or stage limits. */
  async function rejectInvalidReportsAndLimits() {
    for (const report of [
      {
        ...offer(),
        target: {
          ...target,
          workspace: "right",
        },
      },
      {
        ...offer(),
        target: {
          ...target,
          snapshot: "different",
        },
      },
      {
        ...offer(),
        target: S.decodeUnknownSync(Target)({
          ...target,
          attemptId: "ATTEMPT-new",
        }),
      },
      offer("resume"),
      {
        ...offer(),
        hard: {
          calls: NaN,
        },
      },
      {
        ...offer(),
        sdk: "wire",
      },
    ]) {
      await expectNegotiationFailure(check(stage, report), {
        reason: "InvalidReport",
      });
    }

    await expectNegotiationFailure(
      check(
        {
          ...stage,
          hard: {
            tokens: -1,
          },
        },
        offer(),
      ),
      {
        reason: "InvalidStage",
      },
    );
  },
);

/**
 * Require the failed negotiation to identify the invalid input.
 * @param observed - Pending stage negotiation.
 * @param expected - Failure fields for the invalid report or stage.
 * @returns Completion after matching the rejection.
 */
async function expectNegotiationFailure(observed: ReturnType<typeof check>, expected: object) {
  await expect(observed).rejects.toMatchObject(expected);
}

test(
  "retain the tighter runtime ceiling and a zero cost constraint",
  /** Negotiation preserves the tighter runtime call limit and the stage's zero-cost ceiling. */
  async function retainTighterLimits() {
    const report = {
      ...offer(),
      hard: {
        calls: 2,
        cost: 10,
      },
      estimates: {
        cost: 0.2,
      },
    };

    const result = await check(
      {
        ...stage,
        hard: {
          calls: 20,
          cost: 0,
        },
      },
      report,
    );

    expectNegotiation(result, {
      ready: true,
      hard: {
        calls: 2,
        cost: 0,
      },
      estimates: {
        cost: 0.2,
      },
    });
  },
);

test(
  "propagate a failed probe without inferring support from the last session",
  /** A failed resume probe propagates unavailability instead of reusing prior session capabilities. */
  async function propagateResumeProbeFailure() {
    const result = await Effect.runPromise(
      Effect.result(
        negotiate(stage, "resume").pipe(
          Effect.provideService(AgentRuntime, {
            /** Fail the runtime probe by reporting that the runtime is unavailable. */
            probe: () =>
              Effect.fail(
                new RuntimeFailure({
                  reason: "Unavailable",
                }),
              ),
          }),
        ),
      ),
    );

    /** Return the runtime refusal, or false if the request unexpectedly succeeded. */
    function runtimeFailureReason() {
      return Result.isFailure(result) && result.failure.reason;
    }

    expectRuntimeUnavailable(runtimeFailureReason(), "Unavailable");
  },
);

/** Resume negotiation preserves runtime unavailability as the failure reason. */
function expectRuntimeUnavailable(observed: unknown, expected: string) {
  expect(observed).toBe(expected);
}

// Two incompatible external session representations stay behind the same Effect keys.

/** Observation sees accepted work in flight. */
function runningWork() {
  return {
    state: "running",
  } as const;
}

/** No remote status can be inferred for an unaccepted operation. */
function unknownWork() {
  return {
    state: "unknown",
  } as const;
}

/** Reconciliation supplies the report for previously accepted work. */
function completedWork() {
  return {
    state: "completed",
    reference: "report:1",
  } as const;
}

/** Build runtime test services that store sessions by operation and expose external identifiers. */
function adapter<A>(create: () => A, externalId: (value: A) => string) {
  const sessions = new Map<string, A>();

  const accepted = new Set<string>();

  return Layer.mergeAll(
    Layer.succeed(AgentRuntime, {
      /** Return the default entry offer regardless of the requested phase. */
      probe: () => Effect.succeed(offer()),
    }),
    Layer.succeed(Sessions, {
      /** Create a session for the operation and return its external identifier. */
      create: (scope) =>
        Effect.sync(
          /** Store the new session under the operation identifier and return its external identifier. */
          function storeOperationSession() {
            const session = create();

            sessions.set(scope.operationId, session);

            return externalId(session);
          },
        ),

      /** Return the operation's external session identifier or nothing if no session exists. */
      locate: (scope) =>
        Effect.sync(
          /** Convert the stored session to its external identifier only when present. */
          function findSessionIdentifier() {
            const session = sessions.get(scope.operationId);

            return session === undefined ? undefined : externalId(session);
          },
        ),
    }),
    Layer.succeed(Dispatch, {
      /** Accept only check requests with a hard limit of four calls. */
      submit: (request) =>
        Effect.sync(
          /** Record the operation identifier for a check payload with a four-call limit. */
          function recordAcceptedOperation() {
            /** The request specifies a check payload and a hard limit of four calls. */
            function isFourCallCheckRequest() {
              return request.payload === "check" && request.hard.calls === 4;
            }

            if (isFourCallCheckRequest()) {
              accepted.add(request.target.operationId);
            }
          },
        ),
    }),
    Layer.succeed(Observation, {
      /** Report accepted operations as running and all others as unknown. */
      observe: (work) =>
        Effect.succeed(accepted.has(work.target.operationId) ? runningWork() : unknownWork()),
    }),
    Layer.succeed(Cancellation, {
      /** Acknowledge the cancellation request without confirming that work has stopped. */
      cancel: () => Effect.succeed("requested"),
    }),
    Layer.succeed(Reconciliation, {
      /** Report completion referencing report 1 for accepted operations and unknown status otherwise. */
      reconcile: (work) =>
        Effect.succeed(accepted.has(work.target.operationId) ? completedWork() : unknownWork()),
    }),
  );
}

/** Reconcile dispatched work only after confirming readiness, session identity, and running status. */
const procedure = Effect.gen(function* () {
  const route = yield* negotiate(stage, "entry");
  if (!route.ready) {
    return "blocked";
  }

  const sessions = yield* Sessions;

  const session = yield* sessions.create(target);

  const work = {
    target,
    session,
  };

  const dispatch = yield* Dispatch;

  yield* dispatch.submit({
    ...work,
    payload: "check",
    hard: route.hard,
    enabled: route.enabled,
  });

  const located = yield* sessions.locate(target);
  if (located !== session) {
    return "missing";
  }

  const observer = yield* Observation;

  const progress = yield* observer.observe(work);
  if (progress.state !== "running") {
    return "unexpected";
  }

  const resolver = yield* Reconciliation;

  return yield* resolver.reconcile(work);
});

test(
  "replace the adapter without changing the specification or acceptance predicate",
  /** Numeric and object sessions follow the same procedure and acceptance rules. */
  async function swapSessionAdapters() {
    /** Use the number 42 as the adapter's session. */
    function createNumericSession() {
      return 42;
    }

    /** Convert the numeric session identifier to its external text representation. */
    function formatNumericSessionId(id: number) {
      return String(id);
    }

    /** Create a session object with a fixed remote handle. */
    function createObjectSession() {
      return {
        handle: "remote",
      };
    }

    /** Return the session's handle as its external identifier. */
    function extractSessionIdentifier(session: ReturnType<typeof createObjectSession>) {
      return session.handle;
    }

    const numeric = adapter(createNumericSession, formatNumericSessionId);

    const object = adapter(createObjectSession, extractSessionIdentifier);

    for (const services of [numeric, object]) {
      const result = await Effect.runPromise(procedure.pipe(Effect.provide(services)));

      expectSameCompletionReport(result, {
        state: "completed",
        reference: "report:1",
      });
    }
  },
);

/** Both adapters complete the operation with the same reference to report 1. */
function expectSameCompletionReport(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}
