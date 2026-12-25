import { Effect, Schema as S } from "effect";
import type { HostIntent } from "../core/host-operation.ts";
import { Command, DomainEvent, StageId } from "../core/vocabulary.ts";
import { authorize } from "./access.ts";
import { CiAction } from "./ci-control.ts";

const { actorId, projectId, requestId } = Command.members[0].fields;
const { approvalId, inputDigest } = DomainEvent.members[1].fields;

/** Use 1 to 128 ASCII letters, digits, underscores, or hyphens per reference. */
const reference = S.String.check(S.isPattern(/^[a-zA-Z0-9_-]{1,128}$/u));

/** Specify the approval's project, request, participants, operation, candidate, policy, input digest, and expiration. */
const Scope = S.Struct({
  /** Identify the project to which this approval applies. */
  projectId,

  /** Identify the request that needs this approval. */
  requestId,

  /** Supply the identifier for this specific approval. */
  approvalId,

  /** Identify the original actor whose access governs the proposed operation. */
  actorId,

  /** Identify the approver assigned to accept or reject the request. */
  approverId: actorId,

  /** Choose a repository read or write, execution start, CI action, or merge for approval. */
  action: S.Literals([
    /** Seek approval to read from the target repository. */
    "repository.read",
    /** Seek approval to write to the target repository. */
    "repository.write",
    /** Seek approval to start execution for the target. */
    "execution.start",
    /** Seek approval to start a workflow in the CI of the target repository. */
    "ci.run",
    /** Seek approval to repeat a CI run of the target repository. */
    "ci.retry",
    /** Seek approval to stop a CI run of the target repository. */
    "ci.cancel",
    /** Seek approval to merge a change into a branch of the target repository. */
    "change.merge",
  ]),

  /** Specify the stage in which the approval applies. */
  stageId: StageId,

  /** Supply the environment reference for the proposed operation. */
  environment: reference,

  /** Supply the target reference for the proposed operation. */
  target: reference,

  /** Identify the candidate to which the approval applies. */
  candidate: reference,

  /** Identify the policy that governs the proposed operation. */
  policy: reference,

  /** Supply the digest that identifies the proposed operation's inputs. */
  inputDigest,

  /** Set a positive Unix timestamp in milliseconds; the approval expires at that instant. */
  expiresAt: S.Int.check(S.isGreaterThan(0)),
});

/** Identify the caller by actor identifier, project identifier, and role. */
const Caller = S.Struct({
  /** Identify the actor submitting the approval event. */
  actorId,

  /** Identify the caller's project for comparison with both approval scopes. */
  projectId,

  /** Specify whether the caller acts as operator, approver, or auditor. */
  role: S.Literals([
    /** Operators may request, cancel, or retry approvals for their own operations. */
    "operator",
    /** Approvers may approve or reject only when both scopes name them as approver. */
    "approver",
    /** Auditors lack permission to perform any approval event. */
    "auditor",
  ]),
});

/** Supply the approval scope and one event without extra properties. */
const Input = S.Struct({
  /** Supply the original approval terms, including the assigned actor and approver. */
  scope: Scope,

  /** Choose whether to request, approve, reject, cancel, retry, or override. */
  event: S.Literals([
    /** Operators request a new approval when no prior record exists. */
    "request",
    /** The assigned approver accepts a pending approval request. */
    "approve",
    /** The assigned approver declines a pending approval request. */
    "reject",
    /** The original operator withdraws a pending approval request. */
    "cancel",
    /** The original operator retries an operation with a previously consumed approval. */
    "retry",
    /** The policy denies override attempts from every caller. */
    "override",
  ]),
});

/** Supply trusted caller details, current approval scope, and access facts. */
const Authority = S.Struct({
  /** Supply the caller's trusted identity, project, and role. */
  caller: Caller,
  /** Supply the current approval scope for comparison with the submitted scope. */
  live: Scope,
  /** Supply access facts in any form for separate validation. */
  access: S.Unknown,
});

const strict = {
  onExcessProperty: "error",
} as const;

/** Decode untrusted commands separately from fresh trusted identity and plan facts. */
export const decodeApproval = S.decodeUnknownEffect(Input, strict);

/** Validate the current authority before applying approval policy. */
export const decodeAuthority = S.decodeUnknownEffect(Authority, strict);

/** Require an identified caller for the audit decision. */
export const decodeAuditor = S.decodeUnknownEffect(Caller, strict);

/** Validate the retry identity separately from the approval scope. */
export const decodeRequestId = S.decodeUnknownEffect(requestId);

/** An approval command pairs a proposed event with its scope. */
export type Approval = typeof Input.Type;

/** Trusted facts combine caller identity, current scope, and access data. */
export type Facts = typeof Authority.Type;

/** Stored approvals report status, match information, and an operation identifier or null. */
export type Stored = {
  /** Report the approval's pending, consumed, cancelled, rejected, or revoked status. */
  status:
    /** Pending requests await approval, rejection, or cancellation. */
    | "pending"
    /** Only consumed approvals satisfy the status requirement for retries. */
    | "consumed"
    /** A cancelled approval records withdrawal of the request. */
    | "cancelled"
    /** A rejected approval records the approver's refusal. */
    | "rejected"
    /** A revoked approval no longer qualifies for decisions or retries. */
    | "revoked";

  /** Indicate whether the stored record matches the submitted approval. */
  matches: boolean;

  /** Supply the associated operation identifier or null if none exists. */
  operation_id:
    /** A string identifies the operation associated with this approval. */
    | string
    /** Null means the approval record lists no operation identifier. */
    | null;
};

/** Answers require both the frozen assignment and the current one. */
export function permitted({ event, scope }: Approval, { caller, live }: Facts) {
  if (live.projectId !== caller.projectId) {
    return false;
  }

  /** The caller and submitted scope name different projects, or the event requests an override. */
  function hasProjectMismatchOrOverride() {
    return caller.projectId !== scope.projectId || event === "override";
  }

  if (hasProjectMismatchOrOverride()) {
    return false;
  }

  /** The caller submits an approval or rejection event. */
  function isApprovalOrRejection() {
    return event === "approve" || event === "reject";
  }

  if (isApprovalOrRejection()) {
    return (
      caller.role === "approver" &&
      caller.actorId === scope.approverId &&
      caller.actorId === live.approverId
    );
  }

  return caller.role === "operator" && caller.actorId === scope.actorId;
}

/** Flag requests with records, retries lacking consumed approvals, and other events lacking pending approvals. */
function statusConflict(
  event: Approval["event"],
  prior:
    /** Supply the existing approval so its status can constrain the event. */
    | Stored
    /** Without a prior approval, only new requests pass the status check. */
    | undefined,
) {
  if (event === "request") {
    return prior !== undefined;
  }

  return prior?.status !== (event === "retry" ? "consumed" : "pending");
}

/** Authority and row identity precede any state change, including invalidation. */
export function guard(
  input: Approval,
  facts: Facts,
  prior:
    /** Supply the stored approval for status and identity comparisons. */
    | Stored
    /** Only an authorized new request passes without a prior record. */
    | undefined,
) {
  if (!permitted(input, facts)) {
    return "forbidden";
  }

  if (statusConflict(input.event, prior)) {
    return "conflict";
  }

  /** A prior approval exists but does not match the submitted approval. */
  function hasMismatchedPriorApproval() {
    return prior && !prior.matches;
  }

  if (hasMismatchedPriorApproval()) {
    return "mismatch";
  }

  return undefined;
}

/** Supply the stage and environment from the current access facts. */
const accessContext = S.Struct({
  /** Identify the access stage that must match the approval stage. */
  stageId: StageId,
  /** Supply the access environment reference that must match the approval environment. */
  environment: reference,
});

/** Return a validation failure for incomplete or invalid access context. */
const decodeContext = S.decodeUnknownResult(accessContext);

/**
 * Judge fresh facts without the ledger, for a release that cannot wait on the database again.
 * @param input - Approval whose stored status and expiry the caller has just verified.
 * @param facts - Authority resolved after that verification.
 * @returns The reason the grant no longer holds, or undefined while it does.
 */
export const currentDenial = Effect.fn(function* (input: Approval, facts: Facts) {
  if (!permitted(input, facts)) {
    return "forbidden";
  }

  return yield* invalidation(input, facts, false);
});

/** Prior approval never replaces a current grant for the original actor. */
export const invalidation = Effect.fn(function* (input: Approval, facts: Facts, expired: boolean) {
  const { scope, event } = input;

  /** The event cancels or rejects the request, bypassing further validity checks. */
  function isCancellationOrRejection() {
    return event === "cancel" || event === "reject";
  }

  if (isCancellationOrRejection()) {
    return undefined;
  }

  if (expired) {
    return "expired";
  }

  if (!S.toEquivalence(Scope)(scope, facts.live)) {
    return "stale";
  }

  const context = decodeContext(facts.access);

  /** The access context fails validation or its stage or environment differs from the scope. */
  function hasInvalidOrMismatchedContext() {
    return (
      context._tag === "Failure" ||
      context.success.stageId !== scope.stageId ||
      context.success.environment !== scope.environment
    );
  }

  if (hasInvalidOrMismatchedContext()) {
    return "invalid";
  }

  const { actorId, projectId, action, target } = scope;

  const access = yield* Effect.result(
    authorize(
      {
        actorId,
        projectId,
        action,
        target,
      },
      Effect.succeed(facts.access),
    ),
  );

  return access._tag === "Failure" ? access.failure.reason : undefined;
});

/** List the actions that only an approval of the identical action covers. */
const separateActions: readonly string[] = [...CiAction.literals, "change.merge"];

/** Name the action that an approval must allow. Every other write is a repository write. */
function requiredAction({ action }: HostIntent): string {
  return separateActions.includes(action) ? action : "repository.write";
}

/**
 * Decide whether an approval covers exactly this remote write.
 * It must allow the identical action for a CI action or a merge, and "repository.write" for every
 * other write. So an approval of a start covers no retry, and one of a repository write neither
 * starts a workflow nor merges a change. The project, actor, request, candidate and inputs must be
 * the same, and its target must be the alias of the destination. Expiry and revocation are checked
 * elsewhere.
 * @param scope Terms of the approval.
 * @param intent Decoded description of the write.
 * @param inputDigest Digest of the write's inputs.
 * @returns Whether every term matches the write.
 */
export function approvesIntent(
  scope: Approval["scope"],
  intent: HostIntent,
  inputDigest: string,
): boolean {
  return (
    scope.action === requiredAction(intent) &&
    scope.projectId === intent.projectId &&
    scope.actorId === intent.actorId &&
    scope.requestId === intent.requestId &&
    scope.target === intent.destination.alias &&
    scope.candidate === intent.candidate &&
    scope.inputDigest === inputDigest
  );
}
