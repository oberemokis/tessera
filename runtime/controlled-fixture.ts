import { Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import {
  agentContract,
  type Executor,
  type Lifecycle,
  type NativeExtension,
  type Registration,
  type Support,
} from "./adapters.ts";
import type { ControlEvidence } from "./restrictions.ts";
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

  /** Name the capabilities that only an operation's own session proves, standard or not. */
  readonly unverified?: readonly string[];

  /** Leave those capabilities unproven even after the session exists. */
  readonly proves?: false;

  /** Declare whether creating a session keeps project code inactive. It does by default. */
  readonly preparation?: Support["preparation"];

  /** Declare, offer and supply the usage report. */
  readonly extension?: true;

  /** Report these observations with every probe. Without them the offer has no such key. */
  readonly observations?: readonly ControlEvidence[];
};

/** Record effects by operation. Repeated effects stay visible because nothing is deduplicated. */
type Ledger = {
  /** List the operation behind every created session. */
  readonly created: string[];

  /** List the operation behind every accepted prompt. */
  readonly prompted: string[];

  /** List the capabilities enabled for every accepted prompt, in the same order. */
  readonly enabled: (readonly string[])[];
};

/** Supply an operation and the session the host saved for it. */
type Work = {
  /** Identify the operation to submit or look up. */
  readonly target: Target;

  /** Supply the session identifier from the saved cursor. */
  readonly session: string;
};

/** Add the capabilities that negotiation enabled to the submitted work. */
type Prompt = Work & {
  /** List the capabilities the host allows this prompt to use. */
  readonly enabled: readonly string[];
};

/** Report what an operation spent, which the shared contract does not cover. */
type UsageReader = {
  /** Count one token for each accepted prompt of the operation, without changing it. */
  readonly read: (target: Target) => Effect.Effect<
    {
      /** Receive zero while no prompt was accepted. */
      readonly tokens: number;
    },
    RuntimeFailure
  >;
};

/** Read usage from a controlled runtime that supplies this feature. */
export class UsageReport extends Context.Service<UsageReport, UsageReader>()(
  "tessera/controlled/UsageReport",
) {}

/** Offer the usage report under the capability that negotiation must enable. */
export const usageReport: NativeExtension<UsageReport, UsageReader> = {
  capability: "controlled/usage-report",
  service: UsageReport,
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

/** Fix what one registration offers and how it replies, across every step that binds it. */
type Behavior = {
  /** Deliver each reply, or lose the chosen one once. */
  readonly deliver: ReturnType<typeof replies>;

  /** Supply the declared support that a probe refines. */
  readonly support: Support;

  /** Specify whether a session proves the capabilities declared unverified. */
  readonly proves: boolean;

  /** Specify whether the registration supplies the usage report. */
  readonly extension: boolean;

  /** Supply the observations that every probe adds to its offer, or no key. */
  readonly observed: Pick<Offer, "observations">;
};

/** Declare support without listing a capability both as provided and as unverified. */
function declareSupport({
  unverified = [],
  preparation = "isolated",
  extension,
}: ExecutorOptions): Support {
  const available = extension ? [...capabilities, usageReport.capability] : capabilities;

  /** The registration provides this capability without a session. */
  function isAlwaysProvided(name: string) {
    return !unverified.includes(name);
  }

  return {
    capabilities: available.filter(isAlwaysProvided),
    unverified,
    preparation,
  };
}

/** Keep the observations key out of the offer unless the registration sets the option. */
function declareObservations({ observations }: ExecutorOptions): Behavior["observed"] {
  if (!observations) {
    return {};
  }

  return {
    observations,
  };
}

/** Offer every declared name once proven. Until then, keep the unverified names apart. */
function offeredSupport(
  { capabilities: provided, unverified }: Support,
  proven: boolean,
): Pick<
  Offer,
  /** Receive the names the runtime offers now. */
  | "capabilities"
  /** Receive the names still waiting for a session, or no key when none wait. */
  | "unverified"
> {
  /** No declared name waits for a session. */
  function isSettled() {
    return proven || unverified.length === 0;
  }

  if (isSettled()) {
    return {
      capabilities: [...provided, ...unverified],
    };
  }

  return {
    capabilities: provided,
    unverified,
  };
}

/** Build a probe that reads the ledger, because only an existing session can prove a capability. */
function probing(ledger: Ledger, { support, proves, observed }: Behavior) {
  /** Report the operation's current support, without limits or estimates. */
  function probe(target: Target, phase: Offer["phase"]) {
    const proven = proves && ledger.created.includes(target.operationId);

    return Effect.succeed({
      ...offeredSupport(support, proven),
      ...observed,
      target,
      phase,
      hard: {},
      estimates: {},
    });
  }

  return probe;
}

/** Build a usage reader over the shared ledger. */
function usageReader(ledger: Ledger): UsageReader {
  /** Count the operation's accepted prompts as its tokens. */
  function read({ operationId }: Target) {
    /** The prompt belongs to the requested operation. */
    function belongsToOperation(prompted: string) {
      return prompted === operationId;
    }

    return Effect.succeed({
      tokens: ledger.prompted.filter(belongsToOperation).length,
    });
  }

  return {
    read,
  };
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

/** Build the lifecycle services over the shared ledger, with the usage report if declared. */
function services(
  ledger: Ledger,
  behavior: Behavior,
  sql: SqlClient.SqlClient,
  permit: SubmissionGuard,
): Context.Context<Lifecycle> {
  const { deliver, extension } = behavior;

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
  const submit = Effect.fn(function* ({ target, enabled }: Prompt) {
    const permitted = yield* claim;

    if (permitted !== true) {
      return yield* new RuntimeFailure({
        reason: "Denied",
      });
    }

    ledger.prompted.push(target.operationId);

    ledger.enabled.push(enabled);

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

  const lifecycle = Context.make(AgentRuntime, {
    probe: probing(ledger, behavior),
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

  if (!extension) {
    return lifecycle;
  }

  return Context.add(lifecycle, UsageReport, usageReader(ledger));
}

/**
 * Build an in-memory agent runtime for tests that must not depend on OpenCode.
 * Every registration it returns shares the same sessions and counters.
 */
export function controlledRuntime() {
  const ledger: Ledger = {
    created: [],
    prompted: [],
    enabled: [],
  };

  /** Register the runtime under one endpoint, varied only by the supplied options. */
  function executor(options: ExecutorOptions = {}): Registration<Executor> {
    const { endpoint = "controlled://default", lose, proves = true, extension = false } = options;

    const support = declareSupport(options);

    // The host binds again at every step, so the loss must be remembered outside bind.
    const behavior = {
      deliver: replies(lose),
      support,
      proves,
      extension,
      observed: declareObservations(options),
    };

    /** Build the services for one step. The place does not affect this runtime. */
    function bind(_place: unknown, permit: SubmissionGuard) {
      /** Build the services once the step's database client is known. */
      function withDatabase(sql: SqlClient.SqlClient) {
        return services(ledger, behavior, sql, permit);
      }

      return Layer.effectContext(Effect.map(SqlClient.SqlClient, withDatabase));
    }

    return {
      adapter: "controlled",
      contract: agentContract,
      support,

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

    /** List the capabilities enabled for each accepted prompt, in order. */
    enabled: (): readonly (readonly string[])[] => [...ledger.enabled],
  };
}
