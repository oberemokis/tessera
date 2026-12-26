import { Data, Effect } from "effect";
import type { Lease, Project } from "./allocation.ts";
import { whileCandidate } from "./checkpoint.ts";
import { advance, obstruction, targetTip, witnessed } from "./delivery-git.ts";
import {
  DeliveryMismatch,
  integrated,
  blocked,
  record,
  recorded,
  reserve,
  type Intent,
  type Outcome,
} from "./delivery-log.ts";
import { approvedOperation, deliveryPlan, type DeliveryPlan } from "./delivery-plan.ts";
import { verifyCheckout } from "./git-root.ts";
import { provision } from "./roots.ts";

/** Callers receive an invalid delivery error when planning fails. */
class InvalidDelivery extends Data.TaggedError("InvalidDelivery") {}

/** Callers receive a denial when inspection or dispatch lacks matching approval. */
class DeliveryDenied extends Data.TaggedError("DeliveryDenied") {}

/** Callers receive an availability error for access failures other than delivery mismatches. */
class DeliveryUnavailable extends Data.TaggedError("DeliveryUnavailable") {}

/** Return the full, freshly checked approval and its ledger retry decision. */
type Authorize<E, R> = (
  scope: DeliveryPlan["scope"],
  phase:
    /** Request initial approval to identify the operation before reserving it. */
    | "inspect"
    /** Reconfirm approval for the same operation before advancing the target. */
    | "dispatch",
) => Effect.Effect<unknown, E, R>;

/** The checked work behind a delivery. Only the host supplies it, never the delivery input. */
export type VerifiedWork = {
  /** Lease of the checkout in which the work was checked. Keep it until the delivery ends. */
  readonly lease: Lease;

  /** Checkpoint of the checked content, taken while HEAD was the exact commit on offer. */
  readonly checkpointId: string;

  /** Digests of the evidence with which the checkpoint was taken, in the same order. */
  readonly artifacts: readonly string[];
};

/** Run cancellable delivery work, preserving mismatches and reporting other failures as unavailability. */
function access<A>(run: (signal: AbortSignal) => Promise<A>) {
  /** Preserve delivery mismatches and convert other failures into availability errors. */
  function deliveryFailure(error: unknown) {
    return error instanceof DeliveryMismatch ? error : new DeliveryUnavailable();
  }

  return Effect.tryPromise({
    try: run,
    catch: deliveryFailure,
  });
}

/** A missing receipt is not a rejection; only a witness can establish success. */
function uncertainDelivery(observed: Awaited<ReturnType<typeof targetTip>>) {
  return {
    status: "uncertain",
    observed,
  } as const;
}

/** Report the originally integrated revision separately from the live branch tip. */
function confirmedDelivery(revision: string, observed: Awaited<ReturnType<typeof targetTip>>) {
  return {
    ...integrated(),
    revision,
    observed,
  };
}

/** Keep the recorded refusal even if the obstruction has since cleared. */
function refusedDelivery(
  reason: Parameters<typeof blocked>[0],
  observed: Awaited<ReturnType<typeof targetTip>>,
) {
  return {
    ...blocked(reason),
    observed,
  };
}

/** Report the observed target tip, recovering witnessed integrations or marking unresolved deliveries uncertain. */
async function reconcile(
  root: string,
  plan: DeliveryPlan,
  intent: Intent,
  outcome:
    /** Supply the outcome from dispatch or a previous delivery record. */
    | Outcome
    /** Indicate that no outcome exists for this delivery intent. */
    | null,
) {
  // A replay can inspect a receipt but must not publish the same response again.
  if (intent.fresh) {
    if (outcome !== null) {
      // A later tip read can fail. Persist the known outcome now so replay can still recover it.
      await record(intent, outcome);
    }
  }

  const observed = await targetTip(root, plan);

  /** No outcome exists, but Git confirms integration for this intent's nonce. */
  async function isIntegrationWitnessedWithoutOutcome() {
    return outcome === null && (await witnessed(root, plan, intent.nonce, observed));
  }

  if (await isIntegrationWitnessedWithoutOutcome()) {
    outcome = integrated();

    await record(intent, outcome);
  }

  if (!outcome) {
    return uncertainDelivery(observed);
  }

  return outcome.status === "integrated"
    ? confirmedDelivery(plan.scope.candidate, observed)
    : refusedDelivery(outcome.reason, observed);
}

/** Bind the approval provider, never the proof: dispatch must recheck the operation after inspection. */
function createDeliveryAccess<E, R>(authorize: Authorize<E, R>) {
  /** Require an operation bound to this exact project, branch and revision in both phases. */
  function* approvedId(plan: DeliveryPlan, phase: Parameters<Authorize<E, R>>[1]) {
    const proof = yield* authorize(plan.scope, phase);

    const operationId = approvedOperation(plan.scope, proof);
    if (!operationId) {
      return yield* new DeliveryDenied();
    }

    return operationId;
  }

  return approvedId;
}

/**
 * Compare the leased checkout with the checked work and advance the target under one lease lock.
 * A changed checkout blocks the delivery. An aborted signal still aborts the Git transaction.
 */
async function advanceCheckedWork(
  project: Project,
  plan: DeliveryPlan,
  nonce: string,
  verified: VerifiedWork,
  signal: AbortSignal,
): Promise<
  /** A confirmed outcome reports integration, changed work or a conflict of the branches. */
  | Outcome
  /** Null leaves the update unresolved without triggering another attempt. */
  | null
> {
  /** Keep a failure of the update as a value, because the lease lock would replace it. */
  async function settleAdvance() {
    const [settled] = await Promise.allSettled([advance(project.root, plan, nonce, signal)]);

    return settled;
  }

  const guarded = await Effect.runPromise(
    whileCandidate(
      project,
      verified.lease,
      verified.checkpointId,
      verified.artifacts,
      plan.scope.candidate,
      settleAdvance,
    ),
    {
      signal,
    },
  );

  if (!guarded.matches) {
    // The requester reads this outcome, so the changed paths of the checkout stay out of it.
    return blocked("Changed");
  }

  const { result } = guarded;

  if (result.status === "rejected") {
    throw result.reason;
  }

  return result.value;
}

/** Report obstructions, deny mismatched approval, and compare the checked work before advancing. */
const dispatch = Effect.fn(function* <E, R>(
  project: Project,
  plan: DeliveryPlan,
  intent: Intent,
  operationId: string,
  approvedId: ReturnType<typeof createDeliveryAccess<E, R>>,
  verified: VerifiedWork,
) {
  /** Return any reason the delivery plan cannot advance the target. */
  function targetObstruction() {
    return obstruction(project.root, plan);
  }

  const reason = yield* access(targetObstruction);
  if (reason) {
    return blocked(reason);
  }

  // Inspection cannot authorize a later Git write after the grant has changed.
  const currentId = yield* approvedId(plan, "dispatch");
  if (currentId !== operationId) {
    return yield* new DeliveryDenied();
  }

  /** Verify the project's checkout at its configured root. */
  function verifyProjectCheckout() {
    return verifyCheckout(project, project.root);
  }

  yield* access(verifyProjectCheckout);

  /** Attempt to advance the target using the intent's nonce and cancellation signal. */
  function advanceDeliveryTarget(signal: AbortSignal) {
    return advanceCheckedWork(project, plan, intent.nonce, verified, signal);
  }

  // Approval can take a person minutes. Comparing any earlier would miss an edit made meanwhile.
  return yield* access(advanceDeliveryTarget);
});

/**
 * Bind one project's live authorization provider and the checked work, never a request, proof or
 * operation ID. A delivery of another candidate than the checked commit is blocked.
 */
export function createDeliveryRunner<E, R>(
  project: Project,
  authorize: Authorize<E, R>,
  verified: VerifiedWork,
) {
  const approvedId = createDeliveryAccess(authorize);

  /** Validate and authorize each input afresh, including retries of a prior request. */
  function deliver(input: unknown) {
    /** Authorize delivery, dispatch only fresh intents, and return reconciliation details with the operation ID. */
    return Effect.gen(function* () {
      /** Build the project's delivery plan from the supplied input. */
      function planDelivery() {
        return deliveryPlan(project, input);
      }

      /** Convert planning failures into an invalid delivery error. */
      function invalidDelivery() {
        return new InvalidDelivery();
      }

      const plan = yield* Effect.try({
        try: planDelivery,
        catch: invalidDelivery,
      });

      const operationId = yield* approvedId(plan, "inspect");

      const { state, root } = yield* provision(project, project.root);

      /** Reserve a delivery intent for the approved operation and plan. */
      function reserveDeliveryIntent() {
        return reserve(state, operationId, plan);
      }

      const intent = yield* access(reserveDeliveryIntent);

      /** Retrieve the outcome previously recorded for this delivery intent, if any. */
      function readRecordedOutcome() {
        return recorded(intent);
      }

      // Even an absent receipt cannot prove that the original dispatch failed.
      const outcome = intent.fresh
        ? yield* dispatch(project, plan, intent, operationId, approvedId, verified)
        : yield* access(readRecordedOutcome);

      /** Return the delivery status and observed target tip, recovering witnessed integrations. */
      function reconcileDeliveryOutcome() {
        return reconcile(root, plan, intent, outcome);
      }

      const result = yield* access(reconcileDeliveryOutcome);

      return {
        ...result,
        operationId,
      };
    });
  }

  return deliver;
}

/**
 * Apply one verified Git snapshot under a fresh approval. Replays inspect the original
 * operation only. An uncertain result requires reconciliation, never another dispatch.
 * Changed work is blocked and spends its approval: it needs a new checkpoint, check and approval.
 */
export function integrate<E, R>(
  project: Project,
  input: unknown,
  authorize: Authorize<E, R>,
  verified: VerifiedWork,
) {
  const deliver = createDeliveryRunner(project, authorize, verified);

  return deliver(input);
}
