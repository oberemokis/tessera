import { Data, type Effect } from "effect";
import type { HostEvidence, HostIntent, HostReceipt, HostState } from "../core/host-operation.ts";
import type { RepositoryBinding } from "../core/repository.ts";
import { jsonDigest } from "../digest.ts";
import type { AccessDenied } from "./access.ts";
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

/** Report who reads now, and where the alias of a saved repository leads now. */
export type ReadAuthority = {
  /** Identify the authenticated caller. The value never comes from the intent. */
  readonly actorId: string;

  /** Identify the project that the caller works in. The value never comes from the intent. */
  readonly projectId: string;

  /** Identify the repository behind the alias in the current configuration. */
  readonly repository: Pick<
    RepositoryBinding,
    /** Select the host. */
    | "apiRoot"
    /** Select the repository at that host. */
    | "repositoryId"
  >;
};

/** Identify the caller whom the answer of a read check has to name. */
export type ExpectedCaller = Pick<
  ReadAuthority,
  /** Identify the actor who may read. */
  | "actorId"
  /** Identify the project in which the actor may read. */
  | "projectId"
>;

/** Refuse a read of the source or the destination, and name the caller whom a check confirmed. */
export class ReadDenied extends Data.TaggedError("ReadDenied")<{
  /** Identify who asked. The value comes from an answer of a read check, never from the intent. */
  readonly caller:
    /** A check answered for this actor and project. */
    | ExpectedCaller
    /** No check answered, so nobody is confirmed. */
    | null;
}> {}

/** Resolve the caller's current authority. Both checks run in a transaction without a network. */
export type HostChecks = {
  /** Check read access to the source and the destination of the write. */
  readonly read: Effect.Effect<unknown, ReadDenied>;

  /** Resolve the current facts for the approval. */
  readonly write: Effect.Effect<unknown, AccessDenied>;
};

/** Compare the authenticated caller with the expected actor and project. */
function isOriginalCaller(expected: ExpectedCaller, { actorId, projectId }: ReadAuthority) {
  return actorId === expected.actorId && projectId === expected.projectId;
}

/** Compare the repository behind an alias with the saved one. IDs are unique at one host only. */
function isOriginalRepository(saved: RepositoryBinding, { repository }: ReadAuthority) {
  return repository.apiRoot === saved.apiRoot && repository.repositoryId === saved.repositoryId;
}

/**
 * Decide whether a read check answers for the original caller and the original repository.
 * @param expected Actor and project that asked for the check, such as those of a write.
 * @param saved Source or destination that was checked.
 * @param authority Result of the check.
 * @returns Whether the caller, the project, the host and the repository are still the same.
 */
export function readsOriginal(
  expected: ExpectedCaller,
  saved: RepositoryBinding,
  authority: ReadAuthority,
): boolean {
  return isOriginalCaller(expected, authority) && isOriginalRepository(saved, authority);
}

/** List the source and the destination of a write, even if both are the same repository. */
export function boundRepositories({
  source,
  destination,
}: HostIntent): readonly RepositoryBinding[] {
  return [source, destination];
}

/**
 * Say whether saved repositories belong to a project, such as those of a write to its own project.
 * @param projectId Project that the repositories have to name.
 * @param repositories Saved repositories, such as the source and the destination of a write.
 * @returns Whether each repository names exactly this project. An empty list gives true.
 */
export function savedInProject(
  projectId: string,
  repositories: readonly RepositoryBinding[],
): boolean {
  /** Compare the project under which the repository was saved. */
  function belongsToProject(saved: RepositoryBinding) {
    return saved.projectId === projectId;
  }

  return repositories.every(belongsToProject);
}

/** Name the one project, saved repository and account that a recorded decision enables. */
export type RouteTarget = {
  /** Identify the project whose policy governs the write. */
  readonly projectId: string;

  /** Name the installation. */
  readonly adapter: string;

  /** Select the host. */
  readonly apiRoot: string;

  /** Select the repository at that host. */
  readonly repositoryId: string;

  /** Identify the account at that host that writes. */
  readonly principalId: string;
};

/** Compare a decision with the installation, the repository and the account of a saved target. */
function matchesDestination(route: RouteTarget, saved: RepositoryBinding) {
  // IDs are unique at one host only, so the address of the host belongs to the comparison.
  return (
    route.adapter === saved.binding.adapter &&
    route.apiRoot === saved.apiRoot &&
    route.repositoryId === saved.repositoryId &&
    route.principalId === saved.principalId
  );
}

/**
 * Say whether a decision names exactly the project, the repository and the account of a write.
 * @param route Target that the recorded decision enables.
 * @param projectId Project of the write.
 * @param saved Destination of the write. It must belong to the same project.
 * @returns Whether every part is the same. No part has a wildcard.
 */
export function coversTarget(
  route: RouteTarget,
  projectId: string,
  saved: RepositoryBinding,
): boolean {
  return (
    route.projectId === projectId &&
    saved.projectId === projectId &&
    matchesDestination(route, saved)
  );
}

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
 * @returns The receipt of that effect, "contested" if the ID is on several effects or on one that
 * does not match, or nothing if no effect carries it. Without a receipt the outcome stays open.
 */
export function attribute(
  intent: HostIntent,
  operationId: string,
  evidence: readonly HostEvidence[],
):
  /** Exactly one effect belongs to the operation. */
  | HostReceipt
  /** The operation ID is on several effects, or on one that does not match the write. */
  | "contested"
  /** No effect carries the operation ID. */
  | undefined {
  // Count before matching: a second effect with this ID contests the first, even a wrong one.
  const [effect, ...others] = claimedEffects(evidence, operationId);

  if (!effect) {
    return undefined;
  }

  if (others.length > 0) {
    return "contested";
  }

  if (!matchesWrite(effect, intent)) {
    return "contested";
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

/** Detect an age from zero up to the lifetime of an operation ID, without the lifetime itself. */
function isWithinLifetime(elapsedMs: number, lifetimeMs: number) {
  return elapsedMs >= 0 && elapsedMs < lifetimeMs;
}

/**
 * Decide whether a request can be sent without the risk of a second effect.
 * An expected revision is no argument here: a ref that moved back accepts the same update twice.
 *
 * A dispatched operation is repeated only at an age from zero up to the lifetime. A negative age
 * shows that the clock was set back. The true age is then unknown, and the host may already have
 * forgotten the operation ID.
 * @param state What is known about earlier requests.
 * @param idempotencyMs Time in which the host recognizes a repeated operation ID.
 * @param elapsedMs Milliseconds since the first request was sent. Only a dispatched operation
 * depends on it.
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

  if (idempotencyMs === null) {
    return false;
  }

  return isWithinLifetime(elapsedMs, idempotencyMs);
}
