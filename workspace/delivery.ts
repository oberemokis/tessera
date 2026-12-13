import { Data, Effect } from "effect";
import type { Project } from "./allocation.ts";
import { advance, obstruction, targetTip, witnessed } from "./delivery-git.ts";
import {
  DeliveryMismatch,
  record,
  recorded,
  reserve,
  type Intent,
  type Outcome,
} from "./delivery-log.ts";
import { approvedOperation, deliveryPlan, type DeliveryPlan } from "./delivery-plan.ts";
import { verifyCheckout } from "./git-root.ts";
import { provision } from "./roots.ts";

class InvalidDelivery extends Data.TaggedError("InvalidDelivery") {}
class DeliveryDenied extends Data.TaggedError("DeliveryDenied") {}
class DeliveryUnavailable extends Data.TaggedError("DeliveryUnavailable") {}

/** Return the full, freshly checked approval and its ledger retry decision. */
type Authorize<E, R> = (
  scope: DeliveryPlan["scope"],
  phase: "inspect" | "dispatch",
) => Effect.Effect<unknown, E, R>;

function access<A>(run: (signal: AbortSignal) => Promise<A>) {
  return Effect.tryPromise({
    try: run,
    catch: (error) => (error instanceof DeliveryMismatch ? error : new DeliveryUnavailable()),
  });
}

async function reconcile(
  root: string,
  plan: DeliveryPlan,
  intent: Intent,
  outcome: Outcome | null,
) {
  if (intent.fresh && outcome) await record(intent, outcome);

  const observed = await targetTip(root, plan);

  if (outcome === null && (await witnessed(root, plan, intent.nonce, observed))) {
    outcome = { status: "integrated" };
    await record(intent, outcome);
  }

  if (!outcome) return { status: "uncertain", observed } as const;

  return outcome.status === "integrated"
    ? { ...outcome, revision: plan.scope.candidate, observed }
    : { ...outcome, observed };
}

const dispatch = Effect.fn(function* <E, R>(
  project: Project,
  plan: DeliveryPlan,
  intent: Intent,
  operationId: string,
  authorize: Authorize<E, R>,
) {
  const reason = yield* access(() => obstruction(project.root, plan));
  if (reason) return { status: "blocked", reason } as const;

  const proof = yield* authorize(plan.scope, "dispatch");
  if (approvedOperation(plan.scope, proof) !== operationId) return yield* new DeliveryDenied();

  yield* access(() => verifyCheckout(project, project.root));

  return yield* access((signal) => advance(project.root, plan, intent.nonce, signal));
});

/**
 * Apply one verified Git snapshot under a fresh approval. Replays inspect the original
 * operation only. An uncertain result requires reconciliation, never another dispatch.
 */
export function integrate<E, R>(project: Project, input: unknown, authorize: Authorize<E, R>) {
  return Effect.gen(function* () {
    const plan = yield* Effect.try({
      try: () => deliveryPlan(project, input),
      catch: () => new InvalidDelivery(),
    });

    const proof = yield* authorize(plan.scope, "inspect");
    const operationId = approvedOperation(plan.scope, proof);
    if (!operationId) return yield* new DeliveryDenied();

    const { state, root } = yield* provision(project, project.root);
    const intent = yield* access(() => reserve(state, operationId, plan));

    const outcome = intent.fresh
      ? yield* dispatch(project, plan, intent, operationId, authorize)
      : yield* access(() => recorded(intent));

    const result = yield* access(() => reconcile(root, plan, intent, outcome));

    return { ...result, operationId };
  });
}
