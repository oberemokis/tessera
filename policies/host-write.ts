import type { HostEvidence, HostIntent, HostReceipt, HostState } from "../core/host-operation.ts";
import type { RepositoryBinding } from "../core/repository.ts";
import { jsonDigest } from "../digest.ts";
import type { Approval } from "./approval.ts";

/** Pair a write with the approval that is said to cover it. */
export type HostAuthority = {
  /** Describe the write. */
  readonly intent: HostIntent;

  /** Supply the terms of the approval. */
  readonly scope: Approval["scope"];

  /** Supply the operation ID that the consumed approval created. */
  readonly grant: string;
};

/** List the identity of a change in a fixed order, or null for the repository itself. */
function changeInputs({ object }: RepositoryBinding) {
  if (!object) {
    return null;
  }

  return [object.kind, object.number, object.sourceRepositoryId, object.targetRepositoryId];
}

/** List what decides about the adapter in a fixed order, without the origin of its choice. */
function adapterInputs({ binding }: RepositoryBinding) {
  return [
    binding.stage,
    binding.contract.id,
    binding.contract.version,
    binding.adapter,
    binding.required,
    binding.optional,
    binding.gaps,
    binding.settings,
  ];
}

/** List what decides about the target in a fixed order, without the release of the host. */
function targetInputs(target: RepositoryBinding) {
  return [
    target.version,
    adapterInputs(target),
    target.projectId,
    target.action,
    target.alias,
    target.webOrigin,
    target.apiRoot,
    target.apiVersion,
    target.repositoryId,
    target.principalId,
    changeInputs(target),
  ];
}

/**
 * Identify the inputs of a write, so that a changed input is noticed under the same request ID.
 * The digest leaves out the release of each binding and the origin of its adapter choice, because
 * both can change without a change of the target.
 * @param intent Decoded description of the write.
 * @returns Lowercase hexadecimal SHA-256 digest over the inputs in a fixed order.
 */
export function hostInputDigest(intent: HostIntent): string {
  // Stored digests depend on this order. A change would turn every later replay into a conflict.
  return jsonDigest([
    intent.projectId,
    intent.actorId,
    intent.requestId,
    intent.runId,
    intent.action,
    targetInputs(intent.source),
    intent.sourceRevision,
    targetInputs(intent.destination),
    intent.locator,
    intent.expected,
    intent.candidate,
    intent.payloadDigest,
  ]);
}

/** Collect the effects that carry the operation ID, whether or not they match the write. */
function claimedEffects(evidence: readonly HostEvidence[], operationId: string) {
  /** Match an effect that the host links to this operation. */
  function carriesOperation(effect: HostEvidence) {
    return effect.operationId === operationId;
  }

  return evidence.filter(carriesOperation);
}

/** Compare an effect with the account, the repository, the locator and the content of a write. */
function matchesWrite(effect: HostEvidence, { destination, locator, payloadDigest }: HostIntent) {
  return (
    effect.principalId === destination.principalId &&
    effect.repositoryId === destination.repositoryId &&
    effect.locator === locator &&
    effect.payloadDigest === payloadDigest
  );
}

/**
 * Find the one effect that belongs to an operation.
 * It carries the operation ID and matches the account, the repository, the locator and the content.
 * @param intent Decoded description of the write.
 * @param operationId Identifier that the request carried.
 * @param evidence Effects from one reply or one observation.
 * @returns The receipt of that effect, or nothing while the outcome stays open.
 */
export function attribute(
  intent: HostIntent,
  operationId: string,
  evidence: readonly HostEvidence[],
):
  /** Exactly one effect belongs to the operation. */
  | HostReceipt
  /** No effect or more than one could belong to it, so the outcome stays open. */
  | undefined {
  // Count before matching: a second effect with this ID leaves the outcome open, even a wrong one.
  const [effect, ...others] = claimedEffects(evidence, operationId);

  if (!effect) {
    return undefined;
  }

  if (others.length > 0) {
    return undefined;
  }

  if (!matchesWrite(effect, intent)) {
    return undefined;
  }

  return {
    effectId: effect.effectId,
    revision: effect.revision,
  };
}

/** Detect a state in which no earlier request has an effect or can have one later. */
function hasNoOpenRequest(state: HostState) {
  return state === "recorded" || state === "absent";
}

/**
 * Decide whether a request can be sent without the risk of a second effect.
 * An expected revision is no argument here: a ref that moved back accepts the same update twice.
 * @param state What is known about earlier requests.
 * @param idempotencyMs Time in which the host recognizes a repeated operation ID.
 * @param elapsedMs Milliseconds since the first request was sent. A recorded operation ignores it.
 * @returns Whether the state and the host's guarantee rule out a second effect.
 */
export function mayDispatch(
  state: HostState,
  idempotencyMs:
    /** The host recognizes a repeated operation ID for this many milliseconds. */
    | number
    /** The host treats every request as a new one. */
    | null,
  elapsedMs: number,
): boolean {
  if (hasNoOpenRequest(state)) {
    return true;
  }

  if (state === "observed") {
    return false;
  }

  return idempotencyMs !== null && elapsedMs < idempotencyMs;
}
