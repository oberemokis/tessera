import { Schema as S } from "effect";
import { DomainEvent, OperationId } from "../core/vocabulary.ts";
import { EngineeringSnapshot, fingerprint } from "../workflows/artifacts.ts";
import { engineeringRoute } from "../workflows/engineering.ts";
import type { Project } from "./allocation.ts";

const { approvalId, inputDigest } = DomainEvent.members[1].fields;
const { projectId, base: revision } = EngineeringSnapshot.fields.plan.fields;

/** Branch names allow 1-128 lowercase letters, digits, underscores and hyphens, with no leading punctuation. */
const branch = S.String.check(S.isPattern(/^[a-z0-9][a-z0-9_-]{0,127}$/u));

/** Match the exact specification subtree state on one side of the change. */
const specificationTree = S.Union([
  /** Require a tree at the path with exactly this Git object ID. */
  revision,
  /** Require the path to be absent; no existing tree is acceptable. */
  S.Null,
]);

/** Supply the specification path and its revisions before and after the change. */
const specification = S.Struct({
  /** Use nonempty slash-separated path segments containing only ASCII letters, digits, underscores and hyphens. */
  path: S.String.check(S.isPattern(/^[\w-]+(?:\/[\w-]+)*$/u)),

  /** Require this tree state at the base revision. */
  before: specificationTree,

  /** Require this tree state at the candidate revision. */
  after: specificationTree,
});

/** Supply an approval ID, source and target branches, specification change and engineering snapshot. */
const proposal = S.Struct({
  /** Identify the approval request for the proposed delivery. */
  approvalId,

  /** Name the branch that would receive the proposed changes. */
  target: branch,

  /** Name the branch that supplies the proposed changes. */
  source: branch,

  /** Describe the specification change with its path and both revision values. */
  specification,

  /** Supply the engineering snapshot for evaluating acceptance of the proposed changes. */
  engineering: EngineeringSnapshot,
});

/** Define the repository write by project, approval, target branch, candidate revision and input digest. */
const scope = S.Struct({
  /** Identify the project from the engineering plan for this write. */
  projectId,

  /** Identify the approval request that covers this repository write. */
  approvalId,

  /** Limit the approval scope to repository writes. */
  action: S.Literal("repository.write"),

  /** Name the target branch this write approval covers. */
  target: branch,

  /** Specify the accepted revision proposed for the target branch. */
  candidate: revision,

  /** Supply the digest binding checkout identity, write details and delivery evidence. */
  inputDigest,
});

/** Supply the write scope and a valid decision identifying the authorized operation. */
const grant = S.Struct({
  /** Specify the exact repository write the grant covers. */
  scope,

  /** Supply a valid approval decision and its operation ID. */
  decision: S.Struct({
    /** Mark the decision as valid; no other outcome qualifies. */
    result: S.Literal("valid"),
    /** Identify the operation this approval decision authorizes. */
    operationId: OperationId,
  }),
});

/** Require a strict delivery proposal before recomputing its approval scope. */
const decode = S.decodeUnknownSync(proposal, {
  onExcessProperty: "error",
});

/** Treat malformed approval grants as absent. */
const authorization = S.decodeUnknownOption(grant);

/** Compare the full approved scope, including the candidate and destination. */
const sameScope = S.toEquivalence(scope);

/** Require an accepted change between distinct branches before freezing its evidence. */
function acceptedDelivery(request: typeof proposal.Type) {
  const { engineering, source, target } = request;
  const { base, projectId } = engineering.plan;

  const acceptance = engineeringRoute(engineering);

  if (acceptance.status !== "accepted") {
    throw Error("Invalid delivery");
  }

  if (source === target) {
    throw Error("Invalid delivery");
  }

  const candidate = acceptance.artifact.revision;
  if (candidate === base) {
    throw Error("No changeset");
  }

  const snapshot = {
    source,
    base,
    acceptance: acceptance.reference,
    specification: Object.freeze(request.specification),
  };

  return {
    projectId,
    target,
    candidate,
    snapshot,
  };
}

/** Replay authenticated receipts against fresh evidence before requesting or checking approval. */
export function deliveryPlan(project: Project, input: unknown) {
  const request = decode(input);

  const { projectId, target, candidate, snapshot } = acceptedDelivery(request);

  // A grant for the same branch name in another checkout must not authorize this write.
  const registration = [project.root, String(project.device), String(project.inode)];

  const subject = {
    projectId,
    approvalId: request.approvalId,
    action: "repository.write",
    target,
    candidate,
  } as const;

  const inputDigest = fingerprint({
    registration,
    subject,
    snapshot,
  });

  return Object.freeze({
    ...snapshot,
    scope: Object.freeze({
      ...subject,
      inputDigest,
    }),
  });
}

/** Receive a frozen delivery plan containing evidence and a checkout-specific write scope. */
export type DeliveryPlan = ReturnType<typeof deliveryPlan>;

/** Match only a fresh ledger retry decision for this exact write. */
export function approvedOperation(expected: DeliveryPlan["scope"], proof: unknown) {
  const current = authorization(proof);

  if (current._tag === "None") {
    return;
  }

  if (!sameScope(expected, current.value.scope)) {
    return;
  }

  return current.value.decision.operationId;
}
