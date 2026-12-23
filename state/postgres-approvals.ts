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

/** Callers supply the approval's scope, including project, approval, and request identifiers. */
type Scope = Approval["scope"];

/** Callers receive an approval outcome with optional reason, revocation flag, and operation ID. */
type Decision = {
  /** Decisions report pending review, cancellation, rejection, consumption, successful retry validation, or denial. */
  result:
    /** A new approval request awaits a decision. */
    | "pending"
    /** The ledger confirms cancellation of the approval request. */
    | "cancelled"
    /** The ledger records a negative answer to the approval request. */
    | "rejected"
    /** The ledger consumed the approval and created an operation intent. */
    | "consumed"
    /** The ledger confirms that the existing operation remains valid for retry. */
    | "valid"
    /** The ledger refused the attempted approval action. */
    | "denied";

  /** Callers may receive a reason explaining the approval decision. */
  reason?: string;

  /** Callers may learn whether this decision newly revoked an existing approval. */
  revoked?: boolean;

  /** The decision may identify the operation associated with this approval. */
  operationId?:
    /** A text identifier links the decision to a specific operation. */
    | string
    /** The decision supplies no operation identifier to the caller. */
    | undefined;
};

/** Callers without the auditor role receive an audit access error. */
class AuditForbidden extends Data.TaggedError("AuditForbidden") {}

/** Lock the project and approval pair for the transaction, even before approval creation. */
const lock = Effect.fn(function* (scope: Scope) {
  const sql = yield* SqlClient.SqlClient;

  const { projectId, approvalId } = scope;

  // Serialize initial creation even before a row exists.
  const key = JSON.stringify([projectId, approvalId]);

  yield* sql`select pg_advisory_xact_lock(hashtextextended(${key},0))`;
});

/** Lock any existing approval and return status, scope match, and optional operation ID. */
const lookup = Effect.fn(function* (scope: Scope) {
  const sql = yield* SqlClient.SqlClient;

  const { projectId, approvalId } = scope;

  const [row] =
    yield* sql<Stored>`select status,scope=${JSON.stringify(scope)}::jsonb as matches,operation_id
 from tessera_approvals a left join tessera_intents using(project_id,approval_id)
 where project_id=${projectId} and approval_id=${approvalId} for update of a`;

  return row;
});

/** Prefer locally verified submitted scope, otherwise use matching live scope or return nothing. */
function auditScope(
  scope: Scope,
  { caller, live }: Facts,
  prior:
    /** A prior approval indicates whether the submitted scope matches the stored scope. */
    | Stored
    /** Without prior approval data, audit attribution requires matching live identifiers. */
    | undefined,
) {
  /** The submitted or live project ID differs from the caller's project ID. */
  function hasCallerProjectMismatch() {
    return scope.projectId !== caller.projectId || live.projectId !== caller.projectId;
  }

  if (hasCallerProjectMismatch()) {
    return undefined;
  }

  // A matching locked row identifies the approval we changed, even if live authority drifted.
  if (prior?.matches) {
    return scope;
  }

  /** The live approval ID or request ID differs from its submitted counterpart. */
  function hasLiveIdentifierMismatch() {
    return live.approvalId !== scope.approvalId || live.requestId !== scope.requestId;
  }

  if (hasLiveIdentifierMismatch()) {
    return undefined;
  }

  return live;
}

/** Record the decision under the caller's project and redact unverified scope details. */
const audit = Effect.fn(function* (
  input: Approval,
  facts: Facts,
  prior:
    /** A stored approval lets the audit use a matching submitted scope. */
    | Stored
    /** Without prior approval data, the audit uses matching live details or redacts them. */
    | undefined,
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

/** A new request has a durable gate but no operation yet. */
function pending(): Decision {
  return {
    result: "pending",
  };
}

/** A conflicting or forbidden request cannot expose an earlier intent. */
function denied(reason: string): Decision {
  return {
    result: "denied",
    reason,
  };
}

/** A new operation is usable only after its intent is persisted. */
function consumed(operationId: string): Decision {
  return {
    result: "consumed",
    operationId,
  };
}

/** A retry reuses the previously committed operation. */
function validated(operationId: string): Decision {
  return {
    result: "valid",
    operationId,
  };
}

/** Retain the original operation for auditing even if live authority changed. */
function revoked(
  reason: string,
  prior:
    /** A recorded approval may carry a prior operation ID. */
    | Stored
    /** No persisted approval was found. */
    | undefined,
): Decision {
  return {
    result: "denied",
    reason,
    revoked: prior !== undefined,
    operationId: prior?.operation_id ?? undefined,
  };
}

/** A local refusal leaves the underlying approval intact. */
function refused(
  reason: string,
  prior:
    /** A recorded approval may carry a prior operation ID. */
    | Stored
    /** No persisted approval was found. */
    | undefined,
): Decision {
  return {
    result: "denied",
    reason,
    operationId: prior?.operation_id ?? undefined,
  };
}

/** Redact operation identity at the public boundary, after auditing. */
function publicDenial(reason: Decision["reason"]) {
  return {
    result: "denied",
    reason,
    operationId: undefined,
  } as const;
}

/** Create a pending approval or deny the request on a uniqueness conflict. */
const open = Effect.fn(function* (scope: Scope) {
  const sql = yield* SqlClient.SqlClient;

  const { projectId, approvalId, requestId } = scope;

  const rows =
    yield* sql`insert into tessera_approvals(project_id,approval_id,request_id,scope,status)
 values(${projectId},${approvalId},${requestId},${JSON.stringify(scope)}::jsonb,'pending')
 on conflict do nothing returning approval_id`;

  return rows.length ? pending() : denied("conflict");
});

/** Set the approval status for the specified project and approval ID. */
const transition = Effect.fn(function* (scope: Scope, status: Stored["status"]) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update tessera_approvals set status=${status}
 where project_id=${scope.projectId} and approval_id=${scope.approvalId}`;
});

/** Consume the approval, record an operation intent, and return its new identifier. */
const consume = Effect.fn(function* (scope: Scope) {
  const sql = yield* SqlClient.SqlClient;

  const operationId = `OP-${randomUUID()}`;

  yield* transition(scope, "consumed");

  yield* sql`insert into tessera_intents(project_id,approval_id,operation_id)
 values(${scope.projectId},${scope.approvalId},${operationId})`;

  return consumed(operationId);
});

/** Apply approval events, treating retries without a stored operation ID as fatal errors. */
const apply = Effect.fn(function* (
  input: Approval,
  prior:
    /** The stored approval can supply the operation ID required for retries. */
    | Stored
    /** Callers supply no prior approval, which makes retries fail fatally. */
    | undefined,
) {
  const { event, scope } = input;

  if (event === "request") {
    return yield* open(scope);
  }

  if (event === "approve") {
    return yield* consume(scope);
  }

  if (event === "retry") {
    if (!prior?.operation_id) {
      return yield* Effect.die("Missing consumed intent");
    }

    return validated(prior.operation_id);
  }

  const result = event === "cancel" ? "cancelled" : "rejected";

  yield* transition(scope, result);

  return {
    result,
  } as const;
});

/** Determine the invalidation reason using database time, treating missing clock data as expired. */
const invalidReason = Effect.fn(function* (input: Approval, facts: Facts) {
  const sql = yield* SqlClient.SqlClient;

  const [clock] = yield* sql<{
    /** The database reports whether epoch time in milliseconds meets or exceeds expiration. */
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

  if (facts._tag === "None") {
    return "forbidden";
  }

  if (!permitted(input, facts.value)) {
    return "forbidden";
  }

  // A stop or refusal does not require repository write access.

  /** The replay concerns either a cancellation or a rejection. */
  function isCancellationOrRejection() {
    return input.event === "cancel" || input.event === "reject";
  }

  if (isCancellationOrRejection()) {
    return undefined;
  }

  const prior = yield* lookup(input.scope);
  if (!prior?.matches) {
    return "mismatch";
  }

  if (prior.status === "revoked") {
    return "revoked";
  }

  return yield* invalidReason(input, facts.value);
});

/** Keep resources acquired after authority resolution until the caller's claim settles. */
export type GrantChecks<R> = {
  /** Callers supply an inspection reporting checkout problems, access problems, or neither. */
  inspect: Effect.Effect<
    /** The inspection identifies checkout as grounds for refusing the grant. */
    | "checkout"
    /** The inspection reports insufficient access to the target. */
    | "access"
    /** The inspection reports no checkout or access problem. */
    | undefined,
    never,
    R
  >;

  /** Callers supply a function reporting access, policy, or staleness concerns, if any. */
  refusal: () =>
    /** The local review cites insufficient access as grounds for refusal. */
    | "access"
    /** The local review identifies policy as the reason for refusal. */
    | "policy"
    /** The local review cites stale information as grounds for refusal. */
    | "stale"
    /** The local review supplies no reason to refuse the grant. */
    | undefined;
};

/** Detect an expected grant that is not the operation of the stored approval. */
function expectsOtherGrant(
  prior:
    /** The stored approval names its operation, if it has one. */
    | Stored
    /** Without a stored approval no expected grant can match. */
    | undefined,
  expected?: string,
) {
  if (expected === undefined) {
    return false;
  }

  return prior?.operation_id !== expected;
}

/**
 * Evaluate approval events, giving revocation of invalid grants priority over local refusals.
 * An expected grant of another operation is denied before both, and the approval stays as it is.
 */
const evaluate = Effect.fn(function* <R>(
  input: Approval,
  facts: Facts,
  prior:
    /** Callers supply an existing approval for validation and possible revocation. */
    | Stored
    /** Without prior approval data, evaluation cannot revoke an approval or recover an operation ID. */
    | undefined,
  checks?: GrantChecks<R>,
  expected?: string,
) {
  const rejected = guard(input, facts, prior);
  if (rejected) {
    return denied(rejected);
  }

  // The holder of a foreign grant must not be able to revoke this approval.
  if (expectsOtherGrant(prior, expected)) {
    return denied("mismatch");
  }

  // Inspection may outlast the grant. Revocation takes precedence over a local refusal.
  const target = checks ? yield* checks.inspect : undefined;

  const reason = yield* invalidReason(input, facts);

  if (reason) {
    if (prior) {
      yield* transition(input.scope, "revoked");
    }

    return revoked(reason, prior);
  }

  const refusal = target ?? checks?.refusal();
  if (refusal) {
    return refused(refusal, prior);
  }

  return yield* apply(input, prior);
});

/**
 * Decode the request, then decide and audit it together in one transaction.
 * With an expected grant only the approval that created this operation is accepted.
 */
const recordDecision = Effect.fn("Approval.decide")(function* <E, R = never>(
  raw: unknown,
  resolve: Effect.Effect<unknown, E>,
  checks?: GrantChecks<R>,
  expected?: string,
) {
  const input = yield* decodeApproval(raw);

  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(
    Effect.gen(
      /** Lock the approval, resolve authority, evaluate the event, and audit the decision. */
      function* decideAndAuditApproval() {
        yield* lock(input.scope);

        const facts = yield* decodeAuthority(yield* resolve);

        const prior = permitted(input, facts) ? yield* lookup(input.scope) : undefined;

        const decision: Decision = yield* evaluate(input, facts, prior, checks, expected);

        yield* audit(input, facts, prior, decision);

        return decision;
      },
    ),
  );
});

/** Resolve identity and the current plan under lock. Denials commit their own audit entry. */
export const decideApproval = Effect.fn(function* <E>(
  raw: unknown,
  resolve: Effect.Effect<unknown, E>,
) {
  const decision = yield* recordDecision(raw, resolve);
  if (decision.result !== "denied") {
    return decision;
  }

  // A denial must not disclose a previously consumed operation.
  return publicDenial(decision.reason);
});

/**
 * Distinguish a new revocation from observing a gate that was already closed.
 * A grant of another operation is audited as "mismatch" and never revokes the approval.
 */
export const verifyGrant = Effect.fn(function* <E, R = never>(
  scope: Scope,
  grant: string,
  resolve: Effect.Effect<unknown, E>,
  checks?: GrantChecks<R>,
) {
  const decision = yield* recordDecision(
    {
      scope,
      event: "retry",
    },
    resolve,
    checks,
    grant,
  );
  if (decision.revoked) {
    return "revoked" as const;
  }

  /** The retry confirms validity and its operation ID matches the supplied grant. */
  function isValidMatchingGrant() {
    return decision.result === "valid" && decision.operationId === grant;
  }

  return isValidMatchingGrant() ? ("valid" as const) : ("denied" as const);
});

/** Audit access is project-scoped and independent of journal retention. */
export const auditHistory = Effect.fn("Approval.history")(function* (
  id: unknown,
  resolve: Effect.Effect<unknown>,
) {
  const caller = yield* decodeAuditor(yield* resolve);
  if (caller.role !== "auditor") {
    return yield* new AuditForbidden();
  }

  const requestId = yield* decodeRequestId(id);

  const sql = yield* SqlClient.SqlClient;

  return yield* sql`select recorded_at,project_id,request_id,approval_id,actor_id,action,target,policy,event,result,reason,operation_id
 from tessera_audit where project_id=${caller.projectId} and request_id=${requestId} order by id`;
});
