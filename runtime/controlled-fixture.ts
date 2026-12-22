import { Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { agentContract, type Executor, type Registration } from "./adapters.ts";
import {
  AgentRuntime,
  Cancellation,
  Dispatch,
  Observation,
  Reconciliation,
  RuntimeFailure,
  Sessions,
  type Offer,
  type SubmissionGuard,
  type Target,
} from "./runtime.ts";

const capabilities = ["loadSession", "dispatch", "observe", "requestCancellation"];

const unknownOutcome = new RuntimeFailure({
  reason: "UnknownOutcome",
});

/** Choose which reply a faulty executor loses after it has recorded the effect. */
type LostReply =
  /** Lose the identifier of a session that now exists. */
  | "session"
  /** Lose the receipt of a prompt that was accepted. */
  | "prompt";

/** Vary one registration without changing the runtime behind it. */
type ExecutorOptions = {
  /** Supply another service identity to simulate a moved endpoint. */
  readonly endpoint?: string;

  /** Lose exactly one reply of the chosen kind. */
  readonly lose?: LostReply;
};

/** Record effects by operation. Repeated effects stay visible because nothing is deduplicated. */
type Ledger = {
  /** List the operation behind every created session. */
  readonly created: string[];

  /** List the operation behind every accepted prompt. */
  readonly prompted: string[];
};

/** Supply an operation and the session the host saved for it. */
type Work = {
  /** Identify the operation to submit or look up. */
  readonly target: Target;

  /** Supply the session identifier from the saved cursor. */
  readonly session: string;
};

/** Derive the session identifier, so that a lookup needs only the operation. */
function sessionFor({ operationId }: Target) {
  return `controlled-${operationId}`;
}

/** Hide the cause of a failed claim, as a remote adapter would. */
function reportUnknownOutcome() {
  return unknownOutcome;
}

/** Build the reply path of one registration, which loses at most one reply. */
function replies(lose?: LostReply) {
  let pending = lose;

  /** Return the reply, or fail once if this is the kind to lose. */
  function deliver<A>(kind: LostReply, reply: A): Effect.Effect<A, RuntimeFailure> {
    if (pending !== kind) {
      return Effect.succeed(reply);
    }

    pending = undefined;

    return Effect.fail(unknownOutcome);
  }

  return deliver;
}

/** Offer exactly the declared capabilities, without limits or estimates. */
function probe(target: Target, phase: Offer["phase"]) {
  return Effect.succeed({
    target,
    phase,
    capabilities,
    hard: {},
    estimates: {},
  });
}

/** Accept a cancellation request without acting on it. */
function cancel() {
  return Effect.succeed("requested" as const);
}

/** Report finished work under a reference derived from its session. */
function completedWork(session: string) {
  return {
    state: "completed",
    reference: `${session}:done`,
  } as const;
}

/** Report that no prompt ever reached the runtime. */
function absentWork() {
  return {
    state: "absent",
  } as const;
}

/** Report work that an observer cannot find. */
function unknownWork() {
  return {
    state: "unknown",
  } as const;
}

/** Build the lifecycle services over the shared ledger. */
function services(
  ledger: Ledger,
  deliver: ReturnType<typeof replies>,
  sql: SqlClient.SqlClient,
  permit: SubmissionGuard,
) {
  /** Record the session before the reply, because a lost reply does not undo it. */
  const create = Effect.fn(function* (target: Target) {
    ledger.created.push(target.operationId);

    return yield* deliver("session", sessionFor(target));
  });

  /** Find the session without creating one. */
  function locate(target: Target) {
    const known = ledger.created.includes(target.operationId);

    return Effect.succeed(known ? sessionFor(target) : undefined);
  }

  // The scope encloses the transaction, so the permit's locks outlive its commit.
  const claim = Effect.scoped(sql.withTransaction(permit)).pipe(
    Effect.mapError(reportUnknownOutcome),
  );

  /** Count a prompt only after its permit commits, then deliver or lose the receipt. */
  const submit = Effect.fn(function* ({ target }: Work) {
    const permitted = yield* claim;

    if (permitted !== true) {
      return yield* new RuntimeFailure({
        reason: "Denied",
      });
    }

    ledger.prompted.push(target.operationId);

    return yield* deliver("prompt", undefined);
  });

  /** Look the prompt up in the ledger, the authority on whether it was accepted. */
  function wasPrompted({ target }: Work) {
    return ledger.prompted.includes(target.operationId);
  }

  /** Report completion for any accepted prompt. */
  function observe(work: Work) {
    return Effect.succeed(wasPrompted(work) ? completedWork(work.session) : unknownWork());
  }

  /** Report completion or prove that no prompt was accepted. */
  function reconcile(work: Work) {
    return Effect.succeed(wasPrompted(work) ? completedWork(work.session) : absentWork());
  }

  return Context.make(AgentRuntime, {
    probe,
  }).pipe(
    Context.add(Sessions, {
      create,
      locate,
    }),
    Context.add(Dispatch, {
      submit,
    }),
    Context.add(Observation, {
      observe,
    }),
    Context.add(Reconciliation, {
      reconcile,
    }),
    Context.add(Cancellation, {
      cancel,
    }),
  );
}

/**
 * Build an in-memory agent runtime for tests that must not depend on OpenCode.
 * Every registration it returns shares the same sessions and counters.
 */
export function controlledRuntime() {
  const ledger: Ledger = {
    created: [],
    prompted: [],
  };

  /** Register the runtime under one endpoint, optionally with a single lost reply. */
  function executor({
    endpoint = "controlled://default",
    lose,
  }: ExecutorOptions = {}): Registration<Executor> {
    // The host binds again at every step, so the loss must be remembered outside bind.
    const deliver = replies(lose);

    /** Build the services for one step. The place does not affect this runtime. */
    function bind(_place: unknown, permit: SubmissionGuard) {
      /** Build the services once the step's database client is known. */
      function withDatabase(sql: SqlClient.SqlClient) {
        return services(ledger, deliver, sql, permit);
      }

      return Layer.effectContext(Effect.map(SqlClient.SqlClient, withDatabase));
    }

    return {
      adapter: "controlled",
      contract: agentContract,
      support: {
        capabilities,
        unverified: [],
        preparation: "isolated",
      },

      /** Identify only the endpoint, whatever place the work uses. */
      identity: () => [endpoint],

      implementation: {
        bind,
      },
    };
  }

  return {
    executor,

    /** Count every session creation, including a repeated one. */
    sessions: () => ledger.created.length,

    /** Count every accepted prompt, including a repeated one. */
    prompts: () => ledger.prompted.length,
  };
}
