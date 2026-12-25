import { randomUUID } from "node:crypto";
import { Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { agentContract, type Executor, type Place, type Registration } from "./adapters.ts";
import {
  type Assignment,
  assignPlace,
  type ClaudeOptions,
  denied,
  type SavedSession,
} from "./claude-place.ts";
import { type ChildSpec, savePrompt, startChild } from "./claude-process.ts";
import { requireUsableProgram } from "./claude-program.ts";
import { claudeStore } from "./claude-store.ts";
import { bindWork } from "./claude-work.ts";
import { uncertain, unknownOperationOutcome } from "./operations.ts";
import {
  AgentRuntime,
  Cancellation,
  Dispatch,
  Observation,
  type Offer,
  Reconciliation,
  Sessions,
  type SubmissionGuard,
  type Target,
} from "./runtime.ts";

export type { ClaudeOptions, ClaudeTool } from "./claude-place.ts";

/** List what every session supports. */
const capabilities = Object.freeze(["loadSession", "dispatch", "observe", "requestCancellation"]);

/** Report the support for a target. */
function bindProbe({ options, guarded, operationOf }: Assignment) {
  /** Offer the lifecycle without a hard limit, because the program enforces none. */
  function probe(target: Target, phase: Offer["phase"]) {
    const offer: Offer = {
      target,
      phase,
      capabilities,
      hard: {},
      estimates: {},
    };

    return Effect.gen(
      /** Look for the operation before asking the program. */
      function* probeProgram() {
        const saved = yield* guarded(target, phase, operationOf(target).lookup);

        // Nothing more is sent for a submitted operation, so it needs no program.
        if (!saved?.submitted) {
          yield* guarded(target, phase, requireUsableProgram(options));
        }

        return offer;
      },
    );
  }

  return {
    probe,
  };
}

/** Read the session of a row, or nothing without a row. */
function sessionOf(saved?: SavedSession) {
  return saved?.session;
}

/** Create and find sessions. Neither starts a process. */
function bindSessions({ guarded, operationOf }: Assignment) {
  /** Save a new session. The program learns its ID only from the submission. */
  function create(target: Target) {
    const session = randomUUID();

    const reserving = Effect.as(operationOf(target).reserve(session), session);

    return guarded(target, "create", reserving);
  }

  /** Find the saved session of a target. */
  function locate(target: Target) {
    const finding = Effect.map(operationOf(target).lookup, sessionOf);

    return guarded(target, "loadSession", finding);
  }

  return {
    create,
    locate,
  };
}

/** Receive one submission with its prompt. */
type Submission = Parameters<typeof Dispatch.Service.submit>[0];

/** Tell whether the adapter does not declare a capability. */
function isUndeclared(name: string) {
  return !capabilities.includes(name);
}

/** Tell whether a submission asks for more than the adapter can do or enforce. */
function exceedsSupport({ hard, enabled, inputs = [] }: Submission) {
  const hasInputs = inputs.length > 0;

  const hasHardLimit = Object.keys(hard).length > 0;

  return hasInputs || hasHardLimit || enabled.some(isUndeclared);
}

/** Accept only the session of the row, and only before its submission. */
function canSubmit(session: string, saved?: SavedSession) {
  return saved !== undefined && saved.session === session && !saved.submitted;
}

/** Submit prompts with the permit of the host. */
function bindDispatch({ guarded, operationOf, childOf }: Assignment, permit: SubmissionGuard) {
  /** Start the child of a claimed session. Any failure is an unknown outcome. */
  function startClaimed(target: Target, child: ChildSpec) {
    return Effect.gen(
      /** Save the identity last, because only a started process has one. */
      function* startAndSave() {
        // The operation is spent by now, so even a refused start leaves its outcome open.
        const started = yield* startChild(child).pipe(Effect.mapError(unknownOperationOutcome));

        // A child that has already ended has no identity. Its event file shows the outcome.
        if (started !== "gone") {
          yield* operationOf(target).started(child.session, started);
        }
      },
    );
  }

  /** Start the session of the row with its only prompt. */
  function submit(request: Submission) {
    return Effect.gen(
      /** Commit the claim before the start, so that no failure leads to a second start. */
      function* submitOnce() {
        if (exceedsSupport(request)) {
          return yield* denied;
        }

        const { target, session, payload } = request;

        const operation = operationOf(target);

        const saved = yield* guarded(target, "dispatch", operation.lookup);

        if (!canSubmit(session, saved)) {
          return yield* uncertain;
        }

        const child = {
          ...childOf(session),
          prompt: payload,
        };

        // A prompt that cannot be saved must not spend the operation, so it comes first.
        const claiming = Effect.andThen(savePrompt(child), operation.claim(session, permit));

        // The permit can wait for long, so the start asks for access again.
        yield* guarded(target, "dispatch", claiming);

        yield* guarded(target, "dispatch", startClaimed(target, child));
      },
    );
  }

  return {
    submit,
  };
}

/** Collect the services of one place. */
function claudeServices(assigned: Assignment, permit: SubmissionGuard) {
  const { observe, reconcile, cancel } = bindWork(assigned);

  return Context.make(AgentRuntime, bindProbe(assigned)).pipe(
    Context.add(Sessions, bindSessions(assigned)),
    Context.add(Dispatch, bindDispatch(assigned, permit)),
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
 * Register Claude Code as an agent executor without starting the program. The registration fixes
 * everything but the access rule, which each binding reads again. The host has to run
 * `claudeStore.migrate` before it uses the executor.
 */
export function claudeExecutor(options: ClaudeOptions): Registration<Executor> {
  const { adapter } = claudeStore;

  // Copied, so that a later change of the options cannot part the program from its identity.
  const fixed = {
    ...options,
    tools: [...options.tools],
  };

  /** Identify the configuration without a version, because the program updates itself. */
  function identity() {
    const { executable, model, tools, stateDirectory } = fixed;

    // Saved bindings depend on this order.
    return [adapter, executable, model, ...tools, stateDirectory];
  }

  /** Build the services for the assigned place. */
  function bind(place: Place, permit: SubmissionGuard) {
    const current = {
      ...fixed,
      allow: options.allow,
    };

    /** Connect the services to the database of the host. */
    function connect(sql: SqlClient.SqlClient) {
      return claudeServices(assignPlace(current, place, sql), permit);
    }

    return Layer.effectContext(Effect.map(SqlClient.SqlClient, connect));
  }

  return {
    adapter,
    contract: agentContract,
    support: {
      capabilities,
      unverified: [],
      // A new session is only a row. Nothing runs before the submission.
      preparation: "isolated",
    },
    identity,
    implementation: {
      bind,
      store: claudeStore,
    },
  };
}
