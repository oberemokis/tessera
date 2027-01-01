import { Effect } from "effect";
import type { SqlClient } from "effect/sql";
import { type CommitFailure, commitWork } from "./acceptance-commit.ts";
import {
  type ApprovedDelivery,
  type Installation,
  type Integrated,
  type Receipt,
  type Rejected,
  RouteStopped,
  type Steps,
} from "./acceptance-contract.ts";
import {
  type CandidateFailure,
  deliverChange,
  type DeliveryFailure,
  freezeCandidate,
  obtainApproval,
} from "./acceptance-delivery.ts";
import { confirmEvidence } from "./acceptance-evidence.ts";
import { keepItem } from "./acceptance-execution.ts";
import { runStages, type StageFailure } from "./acceptance-stages.ts";
import {
  approvePlan,
  finishRun,
  freezePlan,
  startRun,
  type WorkFailure,
} from "./acceptance-work.ts";

export {
  type Accounts,
  type ApprovedDelivery,
  type Change,
  type Check,
  type ClientStep,
  type DeliveryInput,
  type DeliveryScope,
  type DeliveryWrite,
  type Finding,
  type Installation,
  type Integrated,
  type Kept,
  type Receipt,
  type Rejected,
  type ReviewAnswer,
  RouteStopped,
  type Step,
  type Steps,
  type StopReason,
  type Studied,
  type StudyRequest,
} from "./acceptance-contract.ts";
export { acceptStudy, type StudyFailure } from "./acceptance-study.ts";

/**
 * Name every failure of the route: its own, and those of the product without a change. The JSDoc of
 * `RouteStopped` lists the product errors that a stop replaces. Each of them stays as its `cause`.
 */
export type RouteFailure =
  /** Plan, start, approve and finish the run. */
  | WorkFailure
  /** Commit the change. */
  | CommitFailure
  /** Freeze the candidate. */
  | CandidateFailure
  /** Take the engineering stages. */
  | StageFailure
  /** Obtain the approval and deliver. */
  | DeliveryFailure
  /** Stop without a result. */
  | RouteStopped;

/**
 * Tell how an approved delivery ended. This makes the same call as the route, which reads a recorded
 * operation and never repeats it. In one case it dispatches for the first time: if the earlier call
 * never began, or failed before it recorded the operation.
 *
 * It can tell the end only while the approval is valid, the operator still has access and all
 * evidence is readable. `Installation` states what a host that collects artifacts must do for that.
 * A call after the approval expired or the access ended makes the ledger revoke the approval for
 * good, so no later call can tell the end either. Then a comparison of the target branch with the
 * commit tells it.
 * @param installation Trusted project, accounts and authority.
 * @param delivery Approved delivery from `RouteStopped` or `Installation.keep`.
 * @returns The receipt if the target branch moved. Every failure is a `RouteStopped` at `delivery`
 * that names the delivery. Its reason is `Uncertain` if this call could not tell the end. Then
 * `cause` holds the failure that prevented the answer, if there was one. A delivery that itself
 * reports `uncertain` has none.
 */
export function inspectDelivery(
  installation: Installation,
  delivery: ApprovedDelivery,
): Effect.Effect<Receipt, RouteStopped, SqlClient.SqlClient> {
  /** Keep a stop of the delivery, and report every other failure as an end that nobody knows. */
  function asOpenEnd(failure: DeliveryFailure) {
    // An authority that the host cannot resolve stops at `approval`, which does not tell the end.
    const tellsEnd = failure instanceof RouteStopped && failure.at === "delivery";

    if (tellsEnd) {
      return failure;
    }

    return new RouteStopped({
      at: "delivery",
      reason: "Uncertain",
      delivery,
      cause: failure,
    });
  }

  return deliverChange(installation, delivery).pipe(Effect.mapError(asOpenEnd));
}

/**
 * Take one issue through plan, isolated work, review and delivery.
 * @param installation Trusted hosts, project and branches.
 * @param steps What the clients, the reviewer and the approver do.
 * @returns The delivered change with its receipt and its evidence, or the refused change with the
 * stored review. Every other end is a failure.
 */
export function acceptRoute(
  installation: Installation,
  steps: Steps,
): Effect.Effect<Integrated | Rejected, RouteFailure, SqlClient.SqlClient> {
  return Effect.gen(
    /** Take the steps in the order of the route. */
    function* takeRoute() {
      const stored = yield* freezePlan(installation);

      const started = yield* startRun(installation, steps, stored);

      yield* approvePlan(steps, started);

      const finished = yield* finishRun(installation, started);

      const work = yield* commitWork(installation, stored, finished);

      const frozen = yield* freezeCandidate(installation, work);

      const judged = yield* runStages({
        installation,
        steps,
        frozen,
      });

      if (judged._tag === "Rejected") {
        return judged;
      }

      const { snapshot, references } = judged;

      const delivery = yield* obtainApproval(installation, steps, frozen, snapshot);

      // The target can move although this program is lost, so the host stores the delivery first.
      yield* keepItem(installation, {
        _tag: "Delivery",
        delivery,
      });

      const receipt = yield* deliverChange(installation, delivery);

      yield* confirmEvidence(steps, references, delivery);

      return {
        _tag: "Integrated",
        references,
        receipt,
      } as const;
    },
  );
}
