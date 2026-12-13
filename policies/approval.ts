import { Effect, Schema as S } from "effect";
import { Command, DomainEvent, StageId } from "../core/vocabulary.ts";
import { authorize } from "./access.ts";

const { actorId, projectId, requestId } = Command.members[0].fields;
const { approvalId, inputDigest } = DomainEvent.members[1].fields;
const reference = S.String.check(S.isPattern(/^[a-zA-Z0-9_-]{1,128}$/u));

const Scope = S.Struct({
  projectId,
  requestId,
  approvalId,
  actorId,
  approverId: actorId,
  action: S.Literals(["repository.read", "repository.write", "execution.start"]),
  stageId: StageId,
  environment: reference,
  target: reference,
  candidate: reference,
  policy: reference,
  inputDigest,
  expiresAt: S.Int.check(S.isGreaterThan(0)),
});

const Caller = S.Struct({
  actorId,
  projectId,
  role: S.Literals(["operator", "approver", "auditor"]),
});
const Input = S.Struct({
  scope: Scope,
  event: S.Literals(["request", "approve", "reject", "cancel", "retry", "override"]),
});
const Authority = S.Struct({ caller: Caller, live: Scope, access: S.Unknown });

const strict = { onExcessProperty: "error" } as const;

/** Decode untrusted commands separately from fresh trusted identity and plan facts. */
export const decodeApproval = S.decodeUnknownEffect(Input, strict);
export const decodeAuthority = S.decodeUnknownEffect(Authority, strict);
export const decodeAuditor = S.decodeUnknownEffect(Caller, strict);
export const decodeRequestId = S.decodeUnknownEffect(requestId);

export type Approval = typeof Input.Type;
export type Facts = typeof Authority.Type;
export type Stored = {
  status: "pending" | "consumed" | "cancelled" | "rejected" | "revoked";
  matches: boolean;
  operation_id: string | null;
};

/** Answers require both the frozen assignment and the current one. */
export function permitted({ event, scope }: Approval, { caller, live }: Facts) {
  if (live.projectId !== caller.projectId) return false;

  if (caller.projectId !== scope.projectId || event === "override") return false;

  if (event === "approve" || event === "reject") {
    return (
      caller.role === "approver" &&
      caller.actorId === scope.approverId &&
      caller.actorId === live.approverId
    );
  }

  return caller.role === "operator" && caller.actorId === scope.actorId;
}

function statusConflict(event: Approval["event"], prior: Stored | undefined) {
  if (event === "request") return prior !== undefined;

  return prior?.status !== (event === "retry" ? "consumed" : "pending");
}

/** Authority and row identity precede any state change, including invalidation. */
export function guard(input: Approval, facts: Facts, prior: Stored | undefined) {
  if (!permitted(input, facts)) return "forbidden";
  if (statusConflict(input.event, prior)) return "conflict";
  if (prior && !prior.matches) return "mismatch";

  return undefined;
}

const accessContext = S.Struct({ stageId: StageId, environment: reference });
const decodeContext = S.decodeUnknownResult(accessContext);

/** Prior approval never replaces a current grant for the original actor. */
export const invalidation = Effect.fn(function* (input: Approval, facts: Facts, expired: boolean) {
  const { scope, event } = input;
  if (event === "cancel" || event === "reject") return undefined;

  if (expired) return "expired";
  if (!S.toEquivalence(Scope)(scope, facts.live)) return "stale";

  const context = decodeContext(facts.access);
  if (
    context._tag === "Failure" ||
    context.success.stageId !== scope.stageId ||
    context.success.environment !== scope.environment
  )
    return "invalid";

  const { actorId, projectId, action, target } = scope;
  const access = yield* Effect.result(
    authorize({ actorId, projectId, action, target }, Effect.succeed(facts.access)),
  );

  return access._tag === "Failure" ? access.failure.reason : undefined;
});
