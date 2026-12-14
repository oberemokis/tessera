import { randomUUID } from "node:crypto";
import { Data, Effect } from "effect";
import { SqlClient } from "effect/sql";
import {
  decodeApproval,
  decodeAuthority,
  decodeAuditor,
  decodeRequestId,
  guard,
  permitted,
  invalidation,
  type Approval,
  type Facts,
  type Stored,
} from "../policies/approval.ts";

type Scope = Approval["scope"];
type Decision = {
  result: "pending" | "cancelled" | "rejected" | "consumed" | "valid" | "denied";
  reason?: string;
  revoked?: boolean;
  operationId?: string | undefined;
};

class AuditForbidden extends Data.TaggedError("AuditForbidden") {}

const lock = Effect.fn(function* (scope: Scope) {
  const sql = yield* SqlClient.SqlClient;
  const { projectId, approvalId } = scope;

  // Serialize initial creation even before a row exists.
  const key = JSON.stringify([projectId, approvalId]);
  yield* sql`select pg_advisory_xact_lock(hashtextextended(${key},0))`;
});

const lookup = Effect.fn(function* (scope: Scope) {
  const sql = yield* SqlClient.SqlClient;
  const { projectId, approvalId } = scope;

  const [row] =
    yield* sql<Stored>`select status,scope=${JSON.stringify(scope)}::jsonb as matches,operation_id
 from tessera_approvals a left join tessera_intents using(project_id,approval_id)
 where project_id=${projectId} and approval_id=${approvalId} for update of a`;

  return row;
});

function auditScope(scope: Scope, { caller, live }: Facts, prior: Stored | undefined) {
  if (scope.projectId !== caller.projectId || live.projectId !== caller.projectId) return undefined;

  // A matching locked row identifies the approval we changed, even if live authority drifted.
  if (prior?.matches) return scope;

  if (live.approvalId !== scope.approvalId || live.requestId !== scope.requestId) return undefined;

  return live;
}

const audit = Effect.fn(function* (
  input: Approval,
  facts: Facts,
  prior: Stored | undefined,
  decision: Decision,
) {
  const sql = yield* SqlClient.SqlClient;
  const { projectId, actorId } = facts.caller;
  const { requestId } = input.scope;
  const scope = auditScope(input.scope, facts, prior);

  yield* sql`insert into tessera_audit(project_id,request_id,approval_id,actor_id,action,target,policy,event,result,reason,operation_id)
 values(${projectId},${requestId},${scope?.approvalId ?? null},${actorId},${scope?.action ?? "approval"},
 ${scope?.target ?? "redacted"},${scope?.policy ?? "redacted"},${input.event},${decision.result},
 ${decision.reason ?? decision.result},${decision.operationId ?? null})`;
});

const open = Effect.fn(function* (scope: Scope) {
  const sql = yield* SqlClient.SqlClient;
  const { projectId, approvalId, requestId } = scope;

  const rows =
    yield* sql`insert into tessera_approvals(project_id,approval_id,request_id,scope,status)
 values(${projectId},${approvalId},${requestId},${JSON.stringify(scope)}::jsonb,'pending')
 on conflict do nothing returning approval_id`;

  return rows.length
    ? ({ result: "pending" } as const)
    : ({ result: "denied", reason: "conflict" } as const);
});

const transition = Effect.fn(function* (scope: Scope, status: Stored["status"]) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update tessera_approvals set status=${status}
 where project_id=${scope.projectId} and approval_id=${scope.approvalId}`;
});

const consume = Effect.fn(function* (scope: Scope) {
  const sql = yield* SqlClient.SqlClient;
  const operationId = `OP-${randomUUID()}`;

  yield* transition(scope, "consumed");

  yield* sql`insert into tessera_intents(project_id,approval_id,operation_id)
 values(${scope.projectId},${scope.approvalId},${operationId})`;

  return { result: "consumed", operationId } as const;
});

const apply = Effect.fn(function* (input: Approval, prior: Stored | undefined) {
  const { event, scope } = input;

  if (event === "request") return yield* open(scope);
  if (event === "approve") return yield* consume(scope);

  if (event === "retry") {
    if (!prior?.operation_id) return yield* Effect.die("Missing consumed intent");

    return { result: "valid", operationId: prior.operation_id } as const;
  }

  const result = event === "cancel" ? "cancelled" : "rejected";
  yield* transition(scope, result);

  return { result } as const;
});

const invalidReason = Effect.fn(function* (input: Approval, facts: Facts) {
  const sql = yield* SqlClient.SqlClient;
  const [clock] = yield* sql<{
    expired: boolean;
  }>`select extract(epoch from clock_timestamp())*1000>=${input.scope.expiresAt} as expired`;

  return yield* invalidation(input, facts, clock?.expired ?? true);
});

/** Return a denial reason without consuming or revoking the gate again on replay. */
export const replayDenial = Effect.fn(function* <E>(
  input: Approval,
  resolve: Effect.Effect<unknown, E>,
) {
  yield* lock(input.scope);

  const facts = yield* decodeAuthority(yield* resolve).pipe(Effect.option);
  if (facts._tag === "None" || !permitted(input, facts.value)) return "forbidden";

  // A stop or refusal does not require repository write access.
  if (input.event === "cancel" || input.event === "reject") return undefined;

  const prior = yield* lookup(input.scope);
  if (!prior?.matches) return "mismatch";
  if (prior.status === "revoked") return "revoked";

  return yield* invalidReason(input, facts.value);
});

/** Keep resources acquired after authority resolution until the caller's claim settles. */
export type GrantChecks<R> = {
  inspect: Effect.Effect<"checkout" | "access" | undefined, never, R>;
  refusal: () => "access" | "policy" | "stale" | undefined;
};

const evaluate = Effect.fn(function* <R>(
  input: Approval,
  facts: Facts,
  prior: Stored | undefined,
  checks?: GrantChecks<R>,
) {
  const rejected = guard(input, facts, prior);
  if (rejected) return { result: "denied", reason: rejected } as const;

  // Inspection may outlast the grant. Revocation takes precedence over a local refusal.
  const target = checks ? yield* checks.inspect : undefined;
  const reason = yield* invalidReason(input, facts);

  if (reason) {
    if (prior) yield* transition(input.scope, "revoked");

    return {
      result: "denied",
      reason,
      revoked: prior !== undefined,
      operationId: prior?.operation_id ?? undefined,
    } as const;
  }

  const refusal = target ?? checks?.refusal();
  if (refusal)
    return {
      result: "denied",
      reason: refusal,
      operationId: prior?.operation_id ?? undefined,
    } as const;

  return yield* apply(input, prior);
});

const recordDecision = Effect.fn("Approval.decide")(function* <E, R = never>(
  raw: unknown,
  resolve: Effect.Effect<unknown, E>,
  checks?: GrantChecks<R>,
) {
  const input = yield* decodeApproval(raw);
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* lock(input.scope);
      const facts = yield* decodeAuthority(yield* resolve);

      const prior = permitted(input, facts) ? yield* lookup(input.scope) : undefined;

      const decision: Decision = yield* evaluate(input, facts, prior, checks);
      yield* audit(input, facts, prior, decision);

      return decision;
    }),
  );
});

/** Resolve identity and the current plan under lock. Denials commit their own audit entry. */
export const decideApproval = Effect.fn(function* <E>(
  raw: unknown,
  resolve: Effect.Effect<unknown, E>,
) {
  const decision = yield* recordDecision(raw, resolve);
  if (decision.result !== "denied") return decision;

  // A denial must not disclose a previously consumed operation.
  return { result: "denied", reason: decision.reason, operationId: undefined } as const;
});

/** Distinguish a new revocation from observing a gate that was already closed. */
export const verifyGrant = Effect.fn(function* <E, R = never>(
  scope: Scope,
  grant: string,
  resolve: Effect.Effect<unknown, E>,
  checks?: GrantChecks<R>,
) {
  const decision = yield* recordDecision({ scope, event: "retry" }, resolve, checks);
  if (decision.revoked) return "revoked" as const;

  return decision.result === "valid" && decision.operationId === grant
    ? ("valid" as const)
    : ("denied" as const);
});

/** Audit access is project-scoped and independent of journal retention. */
export const auditHistory = Effect.fn("Approval.history")(function* (
  id: unknown,
  resolve: Effect.Effect<unknown>,
) {
  const caller = yield* decodeAuditor(yield* resolve);
  if (caller.role !== "auditor") return yield* new AuditForbidden();

  const requestId = yield* decodeRequestId(id);
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`select recorded_at,project_id,request_id,approval_id,actor_id,action,target,policy,event,result,reason,operation_id
 from tessera_audit where project_id=${caller.projectId} and request_id=${requestId} order by id`;
});
