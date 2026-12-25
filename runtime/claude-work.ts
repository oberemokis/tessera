import { Effect } from "effect";
import { judgeGone, provenEnd, readSessionEnding, stateOnly } from "./claude-evidence.ts";
import type { Assignment, SavedSession } from "./claude-place.ts";
import { findChild, interruptChild } from "./claude-process.ts";
import { uncertain, unknownOperationOutcome } from "./operations.ts";
import type {
  Cancellation,
  Observation,
  ObservationResult,
  Reconciliation,
  RuntimeFailure,
  Target,
} from "./runtime.ts";

/** Receive the work that is read or stopped. */
type Work = Parameters<typeof Observation.Service.observe>[0];

/** Receive the state of an operation, which can also be absent. */
type WorkState = Effect.Success<ReturnType<typeof Reconciliation.Service.reconcile>>;

/** Report work that was never sent. */
const absent: WorkState = {
  state: "absent",
};

/** Require work that was sent, because an observation cannot report absence. */
function requireSubmitted(state: WorkState): Effect.Effect<ObservationResult, RuntimeFailure> {
  return state.state === "absent" ? Effect.fail(uncertain) : Effect.succeed(state);
}

/** Tell whether a session may still work. An unknown one can have a child that nobody has found. */
function mayStillWork({ state }: ObservationResult) {
  return state === "running" || state === "unknown";
}

/**
 * Read a too large event file as an unknown state, so that its session can still be stopped. Every
 * other failure stays.
 */
function unknownIfOversized(failure: RuntimeFailure): Effect.Effect<WorkState, RuntimeFailure> {
  // Only the event file fails with this reason, and the row has confirmed the session before.
  if (failure.reason === "InvalidReport") {
    return Effect.succeed(stateOnly("unknown"));
  }

  return Effect.fail(failure);
}

/** Receive the answer to a cancellation. */
type CancelAnswer = Effect.Success<ReturnType<typeof Cancellation.Service.cancel>>;

/** Confirm a cancellation only if an observation shows it. */
function cancelAnswer({ state }: ObservationResult): CancelAnswer {
  return state === "cancelled" ? "confirmed" : "requested";
}

/**
 * Read the state of submitted work and stop it. Nothing here starts a process.
 * @param assigned The configuration of one place with its guard.
 * @returns The two reads and the cancellation, each of which asks for access.
 */
export function bindWork({ guarded, operationOf, childOf }: Assignment) {
  /** Decide about a submitted session. */
  function observeSubmitted(target: Target, saved: SavedSession) {
    const child = childOf(saved.session);

    return Effect.gen(
      /** Ask the event file first and the process only if the file proves no end. */
      function* weighEvidence() {
        const proven = provenEnd(yield* readSessionEnding(child), saved);

        if (proven) {
          return proven;
        }

        const found = yield* findChild(child, saved.identity ?? undefined);

        // A failed attempt releases the workspace, which a living child could still change.
        if (found !== "gone") {
          return stateOnly("running");
        }

        // The child can write its result between the first read and its end.
        const ending = yield* readSessionEnding(child);

        // The wish to stop is saved before the signal, so read the row after the file.
        const { stopping } = (yield* operationOf(target).lookup) ?? saved;

        // An identity saved after the search belongs to a child that the search could not find.
        return judgeGone(ending, {
          stopping,
          identity: saved.identity,
        });
      },
    );
  }

  /** Decide about the work of a session. */
  function decide({ target, session }: Work): Effect.Effect<WorkState, RuntimeFailure> {
    return Effect.gen(
      /** Compare the session before the claim, because absence is said only of the saved one. */
      function* decideFromRow() {
        const saved = yield* operationOf(target).lookup;

        if (!saved) {
          return absent;
        }

        if (saved.session !== session) {
          return yield* uncertain;
        }

        if (!saved.submitted) {
          return absent;
        }

        return yield* observeSubmitted(target, saved);
      },
    );
  }

  /** Report the state of the work, or that it was never sent. */
  function reconcile(work: Work) {
    return guarded(work.target, "observe", decide(work));
  }

  /** Report the state of submitted work. */
  function observe(work: Work) {
    return Effect.flatMap(reconcile(work), requireSubmitted);
  }

  /** Interrupt the child of a session, if one is left, and give it time to end. */
  function interruptLeftChild({ session, identity }: SavedSession) {
    const child = childOf(session);

    return Effect.gen(
      /** Search by the arguments alone only if no identity was saved. */
      function* findAndInterrupt() {
        const found = identity ?? (yield* findChild(child));

        // Whether the child ended in time is left to the observation that follows.
        if (found !== "gone") {
          yield* interruptChild(found, child);
        }
      },
    );
  }

  /** Stop a session that may still work and answer with what an observation shows then. */
  function stop(work: Work) {
    const { target, session } = work;

    const operation = operationOf(target);

    const stopping = Effect.gen(
      /** Save the wish before the signal, because an abort counts as cancelled only with it. */
      function* saveAndInterrupt() {
        yield* operation.stopping(session);

        // The host that started the child can have saved its identity in the meantime.
        const saved = yield* operation.lookup;

        if (!saved) {
          return yield* uncertain;
        }

        yield* interruptLeftChild(saved);

        const state = yield* decide(work);

        return cancelAnswer(yield* requireSubmitted(state));
      },
    );

    // The stop can be saved and the signal sent by now, so no failure may look like a refusal.
    return stopping.pipe(Effect.mapError(unknownOperationOutcome));
  }

  /** Ask to stop submitted work. A proven end leaves the session without a signal or saved stop. */
  function cancel(work: Work) {
    const cancelling = Effect.gen(
      /** Read the state first, because a later stop must not claim an earlier end. */
      function* stopUnfinished() {
        const decided = yield* decide(work).pipe(
          Effect.catchTag("RuntimeFailure", unknownIfOversized),
        );

        const state = yield* requireSubmitted(decided);

        if (!mayStillWork(state)) {
          return cancelAnswer(state);
        }

        return yield* stop(work);
      },
    );

    return guarded(work.target, "requestCancellation", cancelling);
  }

  return {
    observe,
    reconcile,
    cancel,
  };
}
