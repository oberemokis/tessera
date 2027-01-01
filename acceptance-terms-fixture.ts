/** The authority and the terms under which a test delivers, and the switches that change them. */
import { Schema as S, Struct } from "effect";
import type { DeliveryWrite } from "./acceptance.ts";
import { Start } from "./api/operations.ts";
import { StageId } from "./core/vocabulary.ts";
import { initial, owner } from "./local-api-fixture.ts";
import type { Facts } from "./policies/approval.ts";

/** Name the stage and the approver of every delivery. */
const assignment = {
  stageId: S.decodeUnknownSync(StageId)("STAGE-delivery"),
  approverId: S.decodeUnknownSync(Start.fields.actorId)(initial.approverId),
};

const decodeRequestId = S.decodeUnknownSync(Start.fields.requestId);

/** Derive the request from its approval, because the ledger takes each ID only once in a project. */
function deliveryRequest({ approvalId }: Pick<DeliveryWrite, "approvalId">) {
  return decodeRequestId(`REQUEST-${approvalId.replace("APPROVAL-", "")}`);
}

/** Describe the present authority for one delivery. Only an implementer may write. */
function deliveryFacts(write: DeliveryWrite, role: string): Facts {
  const { projectId, target, action } = write;

  const stage = {
    projectId,
    actorId: owner.actorId,
    stageId: assignment.stageId,
    environment: "local",
  };

  return {
    caller: {
      projectId,
      actorId: owner.actorId,
      role: "operator",
    },
    live: {
      ...write,
      ...stage,
      approverId: assignment.approverId,
      requestId: deliveryRequest(write),
      policy: initial.policy,
      expiresAt: initial.expiresAt,
    },
    access: {
      ...stage,
      action,
      resource: {
        projectId,
        target,
      },
      lineage: [
        {
          ...stage,
          target,
          role,
        },
      ],
      tools: [action],
    },
  };
}

/**
 * Withdraw the right to write, and keep the terms of the same delivery.
 * @param facts Authority of the operator for one write.
 * @returns The same facts, in which the operator has only the role of a reviewer.
 */
export function revokeDelivery(facts: Facts): Facts {
  const { access } = deliveryFacts(
    {
      ...Struct.pick(facts.live, ["projectId", "approvalId", "target", "candidate", "inputDigest"]),
      action: "repository.write",
    },
    "reviewer",
  );

  return {
    ...facts,
    access,
  };
}

/** Name the terms that can change while an approval is open. */
type ChangedTerms = Partial<
  Pick<
    Facts["live"],
    /** Apply another policy. */
    | "policy"
    /** Assign another approver. */
    | "approverId"
  >
>;

/** Name the first event of the ledger that meets the changed terms. */
type ChangedFrom =
  /** The record of the answer. */
  | "answer"
  /**
   * The first use of the approval, which is the inspection of the delivery. The answer was still
   * recorded under the old terms, and the inspection comes before the reservation and the dispatch.
   */
  | "firstUse";

/** Resolve the facts of every delivery, and keep the terms that changed meanwhile. */
export function controlledTerms() {
  let changed: ChangedTerms = {};
  let unchangedReads = 0;

  return {
    /** Let the operator write exactly what the route names, under the terms that count now. */
    facts(write: DeliveryWrite): Facts {
      const facts = deliveryFacts(write, "implementer");

      if (unchangedReads > 0) {
        unchangedReads -= 1;

        return facts;
      }

      return {
        ...facts,
        live: {
          ...facts.live,
          ...changed,
        },
      };
    },

    /**
     * Change terms while the approver decides, so call it inside `approveDelivery`. After that the
     * route reads the facts once to record the answer, and then once for each use of the approval.
     * The first use is the inspection, which comes before the reservation.
     */
    changeTerms(next: ChangedTerms, from: ChangedFrom) {
      changed = next;

      unchangedReads = from === "firstUse" ? 1 : 0;
    },
  };
}
