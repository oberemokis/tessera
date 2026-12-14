import { createHash } from "node:crypto";
import { Effect, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import {
  Blocked,
  Launch,
  Progress,
  control,
  withRetirement,
  type Key,
  type Ticket,
  type Run,
} from "../core/guided.ts";
import { OperationId } from "../core/vocabulary.ts";
import { decodeAuthority, permitted, type Approval } from "../policies/approval.ts";
import { commitStart, type StartReceipt } from "./postgres.ts";
import {
  decideApproval,
  replayDenial,
  verifyGrant,
  type GrantChecks,
} from "./postgres-approvals.ts";
import { pinEvidence, requireEvidence, storeArtifact } from "./postgres-artifacts.ts";
import { lockRun, publish, scopeFor } from "./guided-journal.ts";
import { requireDatabase } from "./restore-hold.ts";

const strict = { onExcessProperty: "error" } as const;
const stale = new Blocked({ reason: "Stale" });
const denied = new Blocked({ reason: "Denied" });

/** Resolve current principals under the approval lock. Fail with Denied on an identity mismatch. */
export type Authority = (
  scope: Approval["scope"],
  event: Approval["event"],
) => Effect.Effect<unknown, Blocked>;

/** Install after the journal. Keep the exact approved JSON bytes, including key order. */
export const migrateGuided = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`create table if not exists tessera_guided(
 project_id text,run_id text,execution_id text not null,
 definition text not null,digest text not null check(digest=encode(sha256(convert_to(definition,'UTF8')),'hex')),
 primary key(project_id,run_id),
 foreign key(project_id,run_id,execution_id) references tessera_executions)`;

  yield* sql`create table if not exists tessera_guided_steps(
 project_id text,run_id text,cursor integer check(cursor>0),progress jsonb not null,report text,
 primary key(project_id,run_id,cursor),foreign key(project_id,run_id) references tessera_guided)`;
});

function hash(bytes: string | Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

const readRecord = Effect.fn(function* (key: Key) {
  const { start, events } = yield* lockRun(key);
  const sql = yield* SqlClient.SqlClient;
  const { projectId, runId, executionId } = key;
  const [row] = yield* sql<{
    definition: string;
    digest: string;
    cursor: number;
    progress: unknown;
  }>`
 select definition,digest,cursor,progress from tessera_guided join tessera_guided_steps using(project_id,run_id)
 where project_id=${projectId} and run_id=${runId} and execution_id=${executionId}
 order by cursor desc limit 1`;
  if (!row || hash(row.definition) !== row.digest) return yield* stale;

  const json = yield* Effect.try(() => JSON.parse(row.definition));
  const definition = yield* S.decodeUnknownEffect(Launch, strict)(json);
  const progress = yield* S.decodeUnknownEffect(Progress, strict)(row.progress);
  const ticket = { projectId, runId, executionId, cursor: row.cursor, digest: row.digest };

  const run = { ticket, definition, start, progress } satisfies Run;

  return { run, events };
});

/** Recovery inspection only, under the caller's transaction and read authorization. */
export const readHeldGuided = Effect.fn(function* (key: Key) {
  yield* requireDatabase("held");

  return yield* readRecord(key);
});

const loadLocked = Effect.fn(function* (key: Key) {
  yield* requireDatabase("live");

  return (yield* readRecord(key)).run;
});

function matches(ticket: Ticket, run: Run) {
  return run.ticket.cursor === ticket.cursor && run.ticket.digest === ticket.digest;
}

const current = Effect.fn(function* (ticket: Ticket) {
  const run = yield* loadLocked(ticket);
  if (!matches(ticket, run)) return yield* stale;

  return run;
});

/** One consistent view. Callers must authorize reads before resolving the key. */
export const loadGuided = Effect.fn(function* (key: Key) {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(loadLocked(key));
});

const approval = Effect.fn(function* (run: Run, event: Approval["event"], resolve: Authority) {
  const scope = yield* scopeFor(run);

  return yield* decideApproval({ event, scope }, resolve(scope, event));
});

const append = Effect.fn(function* (run: Run, next: Progress, report?: Uint8Array) {
  const sql = yield* SqlClient.SqlClient;
  const progress = yield* S.decodeUnknownEffect(Progress, strict)(withRetirement(run, next));
  const { projectId, runId } = run.ticket;
  const ticket = { ...run.ticket, cursor: run.ticket.cursor + 1 };
  const updated = { ...run, ticket, progress };
  const actor = run.definition.command;

  const input = run.definition.inputEvidence;
  const ref = report ? yield* storeArtifact(actor, report, 0) : undefined;
  if (progress._tag === "succeeded" && ref?.digest !== progress.evidence)
    return yield* new Blocked({ reason: "Evidence" });

  // Pin the owner's review input with the approval request, separately from the final report.
  const evidence =
    progress._tag === "waiting" && input ? { ownerId: actor.actorId, digest: input } : ref;
  if (evidence) yield* requireEvidence(actor, [evidence]);

  const sequence = yield* publish(updated, run.progress);
  if (evidence) yield* pinEvidence(actor, sequence, [evidence]);

  yield* sql`insert into tessera_guided_steps values(${projectId},${runId},${ticket.cursor},
 ${JSON.stringify(progress)}::jsonb,${ref?.digest ?? null})`;

  return updated;
});

/** The denial is already audited. Only a committed transition also needs a public receipt. */
export class RecordedDenial extends Blocked {
  readonly ticket: Ticket | undefined;

  constructor(ticket?: Ticket) {
    super({ reason: "Denied" });

    this.ticket = ticket;
  }
}

const failApproval = Effect.fn(function* (run: Run) {
  const failed = yield* append(run, { _tag: "failed", reason: "approval" });

  return new RecordedDenial(failed.ticket);
});

type Authorize = Parameters<typeof commitStart>[1];

const initialize = Effect.fn(function* (
  definition: Launch,
  receipt: StartReceipt,
  resolve: Authority,
) {
  const { command } = definition;
  const { projectId, runId, executionId } = command;

  const { start } = yield* lockRun(command);
  if (receipt.sequence !== 1 || receipt.eventId !== start.eventId) return yield* stale;

  const sql = yield* SqlClient.SqlClient;
  const bytes = JSON.stringify(definition);
  const digest = hash(bytes);
  const inserted =
    yield* sql`insert into tessera_guided values(${projectId},${runId},${executionId},${bytes},${digest})
 on conflict do nothing returning run_id`;
  if (!inserted.length) {
    const prior = yield* loadLocked(command);
    if (prior.ticket.digest !== digest) return yield* stale;

    return prior;
  }

  const ticket = { projectId, runId, executionId, digest, cursor: 0 };
  const run: Run = { ticket, start, definition, progress: { _tag: "waiting" } };
  const decision = yield* approval(run, "request", resolve);
  if (decision.result === "pending") return yield* append(run, run.progress);

  // Start was authorized, but a rejected gate cannot leave an orphaned execution.
  return yield* failApproval(run);
});

// Commit a denial audit and any terminal state before notifying the caller.
const acceptedRun = Effect.fn(function* (result: Run | RecordedDenial | undefined) {
  if (!result) return yield* denied;
  if (result instanceof RecordedDenial) return yield* result;

  return result;
});

const commitDecision = Effect.fn(function* <A, E, R>(decision: Effect.Effect<A, E, R>) {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(decision);
});

/** Start, freeze the selected plan and open its approval in one commit. */
export const beginGuided = Effect.fn(function* (
  definition: Launch,
  authorize: Authorize,
  resolve: Authority,
) {
  yield* requireDatabase("live");

  const result = yield* commitStart(definition.command, authorize, (receipt) =>
    initialize(definition, receipt, resolve),
  ).pipe(Effect.catchTag("Unauthorized", () => Effect.succeed(new RecordedDenial())));

  return yield* acceptedRun(result);
});

const refuseIdentity = Effect.fn(function* (scope: Approval["scope"]) {
  const sql = yield* SqlClient.SqlClient;

  // Only the persisted run identifies the request. No ACTOR- identity was verified.
  yield* sql`insert into tessera_audit(project_id,request_id,actor_id,action,target,policy,event,result,reason)
 values(${scope.projectId},${scope.requestId},'unresolved','approval','redacted','redacted',
 'retry','denied','forbidden')`;

  return "denied" as const;
});

const checkGrant = Effect.fn(function* <R = never>(
  run: Run,
  resolve: Authority,
  checks?: GrantChecks<R>,
) {
  if (!("grant" in run.progress)) return "denied" as const;

  const scope = yield* scopeFor(run);

  return yield* verifyGrant(scope, run.progress.grant, resolve(scope, "retry"), checks).pipe(
    Effect.catchIf(
      (error) => error instanceof Blocked && error.reason === "Denied",
      () => refuseIdentity(scope),
    ),
  );
});

/** Run inside the adapter's claim transaction, after remote checks and before prompt I/O. */
export const claimGuided = Effect.fn(function* <R>(
  ticket: Ticket,
  resolve: Authority,
  checks: GrantChecks<R>,
) {
  const run = yield* current(ticket);
  if (run.progress._tag !== "send") return yield* stale;

  const grant = yield* checkGrant(run, resolve, checks);
  if (grant !== "valid") return false;

  yield* append(run, { ...run.progress, _tag: "observe" });

  return true;
});

const authorizeStop = Effect.fn(function* (run: Run, resolve: Authority) {
  const scope = yield* scopeFor(run);
  const facts = yield* decodeAuthority(yield* resolve(scope, "cancel"));
  const allowed = permitted({ scope, event: "cancel" }, facts);

  // The requester may stop their execution even after losing repository write access.
  const sql = yield* SqlClient.SqlClient;
  const { caller } = facts;
  const local = caller.projectId === scope.projectId;
  const result = allowed ? "allowed" : "denied";

  yield* sql`insert into tessera_audit(project_id,request_id,approval_id,actor_id,action,target,policy,event,result,reason)
 values(${caller.projectId},${scope.requestId},${local ? scope.approvalId : null},${caller.actorId},
 'execution.cancel',${local ? scope.target : "redacted"},${local ? scope.policy : "redacted"},
 'cancel',${result},${allowed ? "owner" : "forbidden"})`;

  return allowed;
});

const revokedPlan = Effect.fn(function* (run: Run) {
  const { projectId, approvalId } = yield* scopeFor(run);
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql`select 1 from tessera_approvals
 where project_id=${projectId} and approval_id=${approvalId} and status='revoked'`;

  return rows.length === 1;
});

type Action = "approve" | "reject" | "cancel" | "pause" | "resume";

function approvalEvent(action: Action | "start") {
  if (action === "start") return "request";
  if (action === "pause" || action === "resume") return "retry";

  return action;
}

/** Check disclosure rights without consuming or revoking the approval on a stale request. */
export const disclosure = Effect.fn(function* (
  run: Run,
  action: Action | "start",
  resolve: Authority,
) {
  const scope = yield* scopeFor(run);
  const event = approvalEvent(action);
  const reason = yield* replayDenial({ scope, event }, resolve(scope, event)).pipe(
    Effect.catchTag("GuidedBlocked", (error) =>
      error.reason === "Denied" ? Effect.succeed("forbidden") : Effect.fail(error),
    ),
  );

  return { scope, reason };
});

const answerPlan = Effect.fn(function* (
  run: Run,
  answer: "approve" | "reject",
  resolve: Authority,
) {
  if (run.progress._tag !== "waiting") return yield* stale;

  const decision = yield* approval(run, answer, resolve);
  if (decision.result === "rejected")
    return yield* append(run, { _tag: "failed", reason: "rejected" });

  if (decision.result === "consumed") {
    const grant = yield* S.decodeUnknownEffect(OperationId)(decision.operationId);

    return yield* append(run, { _tag: "ready", grant });
  }

  // A forbidden answer cannot affect the run. A revoked gate can never be answered.
  if (decision.reason !== "forbidden" && (yield* revokedPlan(run))) return yield* failApproval(run);

  return undefined;
});

const decide = Effect.fn(function* (ticket: Ticket, action: Action, resolve: Authority) {
  const run = yield* current(ticket);

  if (action === "approve" || action === "reject") return yield* answerPlan(run, action, resolve);

  const next = control(run.progress, action);
  if (!next) return yield* stale;

  if (run.progress._tag === "waiting") {
    const decision = yield* approval(run, "cancel", resolve);
    if (decision.result !== "cancelled") return undefined;
  } else if (action === "cancel") {
    if (!(yield* authorizeStop(run, resolve))) return undefined;
  } else {
    const status = yield* checkGrant(run, resolve);
    if (status === "revoked") return new RecordedDenial(run.ticket);
    if (status === "denied") return undefined;
  }

  return yield* append(run, next);
});

/** A stale ticket cannot approve a replacement plan or change a later state. */
export const controlGuided = Effect.fn(function* (
  ticket: Ticket,
  action: Action,
  resolve: Authority,
) {
  const decision = yield* commitDecision(decide(ticket, action, resolve));

  return yield* acceptedRun(decision);
});

/** Revalidate the consumed grant before scheduling work, including corrections. */
export const recheckGuided = Effect.fn(function* (run: Run, resolve: Authority) {
  if ((yield* checkGrant(run, resolve)) !== "valid") return yield* denied;
});

const failedReview = Effect.fn(function* (run: Run, reason: "approval" | "policy") {
  const failed = yield* append(run, { _tag: "failed", reason });

  return { accepted: false, run: failed } as const;
});

/** Return the committed state even on denial so the host can retire a terminal writer. */
export const finishGuidedReview = Effect.fn(function* (
  ticket: Ticket,
  report: { progress: Progress; bytes: Uint8Array },
  resolve: Authority,
  allowsReview: () => boolean,
) {
  const run = yield* current(ticket);
  if (run.progress._tag !== "checking") return yield* stale;

  if ((yield* checkGrant(run, resolve)) !== "valid") {
    if (yield* revokedPlan(run)) return yield* failedReview(run, "approval");

    return { accepted: false, run } as const;
  }

  if (!allowsReview()) return yield* failedReview(run, "policy");

  const reviewed = yield* append(run, report.progress, report.bytes);

  return { accepted: true, run: reviewed } as const;
}, commitDecision);

/** Internal writer: fence each transition on its original cursor. */
export const saveGuided = Effect.fn(function* (ticket: Ticket, next: Progress) {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(Effect.flatMap(current(ticket), (run) => append(run, next)));
});
