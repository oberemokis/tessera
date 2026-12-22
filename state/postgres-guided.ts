import { sha256 } from "../digest.ts";
import { Effect, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import {
  Blocked,
  Launch,
  Progress,
  control,
  failedProgress,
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

const strict = {
  onExcessProperty: "error",
} as const;

const stale = new Blocked({
  reason: "Stale",
});

const denied = new Blocked({
  reason: "Denied",
});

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

/** Lock and load the run with events, rejecting missing records or digest mismatches. */
const readRecord = Effect.fn(function* (key: Key) {
  const { start, events } = yield* lockRun(key);

  const sql = yield* SqlClient.SqlClient;

  const { projectId, runId, executionId } = key;

  const [row] = yield* sql<{
    /** Receive the exact stored launch JSON, including its original key order. */
    definition: string;

    /** Receive the stored hexadecimal SHA-256 digest of the launch JSON. */
    digest: string;

    /** Receive the highest recorded step number for this guided run. */
    cursor: number;

    /** Receive the latest step's stored progress before validation. */
    progress: unknown;
  }>`
 select definition,digest,cursor,progress from tessera_guided join tessera_guided_steps using(project_id,run_id)
 where project_id=${projectId} and run_id=${runId} and execution_id=${executionId}
 order by cursor desc limit 1`;

  if (!row) {
    return yield* stale;
  }

  if (sha256(row.definition) !== row.digest) {
    return yield* stale;
  }

  const json = yield* Effect.try(
    /** Parse the stored launch definition as JSON, throwing on malformed input. */
    function parseLaunchDefinition() {
      return JSON.parse(row.definition);
    },
  );

  const definition = yield* S.decodeUnknownEffect(Launch, strict)(json);

  const progress = yield* S.decodeUnknownEffect(Progress, strict)(row.progress);

  const ticket = {
    projectId,
    runId,
    executionId,
    cursor: row.cursor,
    digest: row.digest,
  };

  const run = {
    ticket,
    definition,
    start,
    progress,
  } satisfies Run;

  return {
    run,
    events,
  };
});

/** Recovery inspection only, under the caller's transaction and read authorization. */
export const readHeldGuided = Effect.fn(function* (key: Key) {
  yield* requireDatabase("held");

  return yield* readRecord(key);
});

/** Require a live database and return the locked run without its event list. */
const loadLocked = Effect.fn(function* (key: Key) {
  yield* requireDatabase("live");

  return (yield* readRecord(key)).run;
});

/** Return whether the ticket matches the run's cursor and definition digest. */
function matches(ticket: Ticket, run: Run) {
  return run.ticket.cursor === ticket.cursor && run.ticket.digest === ticket.digest;
}

/** Return the locked run or reject a mismatched cursor or digest as stale. */
const current = Effect.fn(function* (ticket: Ticket) {
  const run = yield* loadLocked(ticket);
  if (!matches(ticket, run)) {
    return yield* stale;
  }

  return run;
});

/** One consistent view. Callers must authorize reads before resolving the key. */
export const loadGuided = Effect.fn(function* (key: Key) {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(loadLocked(key));
});

/** Resolve authority for the run's scope and decide the approval event. */
const approval = Effect.fn(function* (run: Run, event: Approval["event"], resolve: Authority) {
  const scope = yield* scopeFor(run);

  return yield* decideApproval(
    {
      event,
      scope,
    },
    resolve(scope, event),
  );
});

/** Pin the supplied input digest under the actor who submitted it. */
function reviewInput(
  ownerId: Launch["command"]["actorId"],
  digest: NonNullable<Launch["inputEvidence"]>,
) {
  return {
    ownerId,
    digest,
  };
}

/** Verify any report or pending review input before publishing this step in the same transaction. */
const prepareStepEvidence = Effect.fn(function* (
  actor: Launch["command"],
  input: Launch["inputEvidence"],
  progress: Progress,
  report?: Uint8Array,
) {
  const ref = report ? yield* storeArtifact(actor, report, 0) : undefined;

  /** The step claims success without a report digest matching its evidence. */
  function isSuccessMissingMatchingReport() {
    return progress._tag === "succeeded" && ref?.digest !== progress.evidence;
  }

  if (isSuccessMissingMatchingReport()) {
    return yield* new Blocked({
      reason: "Evidence",
    });
  }

  /** Use a waiting run's input digest when it is present and nonempty. */
  function selectEvidence() {
    if (progress._tag !== "waiting") {
      return ref;
    }

    if (input === undefined) {
      return ref;
    }

    if (input === "") {
      return ref;
    }

    // The review input belongs to the owner, not to the producer of a later report.
    return reviewInput(actor.actorId, input);
  }

  const evidence = selectEvidence();

  if (evidence) {
    yield* requireEvidence(actor, [evidence]);
  }

  return {
    ref,
    evidence,
  };
});

/** Publish and store the next step, rejecting success without matching report evidence. */
const append = Effect.fn(function* (run: Run, next: Progress, report?: Uint8Array) {
  const sql = yield* SqlClient.SqlClient;

  const progress = yield* S.decodeUnknownEffect(Progress, strict)(withRetirement(run, next));

  const { projectId, runId } = run.ticket;

  const ticket = {
    ...run.ticket,
    cursor: run.ticket.cursor + 1,
  };

  const updated = {
    ...run,
    ticket,
    progress,
  };

  const actor = run.definition.command;

  const { ref, evidence } = yield* prepareStepEvidence(
    actor,
    run.definition.inputEvidence,
    progress,
    report,
  );

  const sequence = yield* publish(updated, run.progress);

  if (evidence) {
    yield* pinEvidence(actor, sequence, [evidence]);
  }

  yield* sql`insert into tessera_guided_steps values(${projectId},${runId},${ticket.cursor},
 ${JSON.stringify(progress)}::jsonb,${ref?.digest ?? null})`;

  return updated;
});

/** The denial is already audited. Only a committed transition also needs a public receipt. */
export class RecordedDenial extends Blocked {
  /** Receive the optional run ticket associated with an audited denial. */
  readonly ticket:
    /** Use the ticket to identify the transition requiring a public receipt. */
    | Ticket
    /** Receive the audited denial without an associated run ticket. */
    | undefined;

  /** Supply an optional run ticket when creating a recorded denial. */
  constructor(ticket?: Ticket) {
    super({
      reason: "Denied",
    });

    this.ticket = ticket;
  }
}

/** Require a consumed approval before the first workspace operation. */
function authorizedProgress(grant: typeof OperationId.Type): Progress {
  return {
    _tag: "ready",
    grant,
  };
}

/** Expose the last durable state when review cannot accept a result. */
function unacceptedReview(run: Run) {
  return {
    accepted: false,
    run,
  } as const;
}

/** Return the committed state, including any terminal retirement instructions. */
function acceptedReview(run: Run) {
  return {
    accepted: true,
    run,
  } as const;
}

/** Record approval failure and return a denial carrying the updated ticket. */
const failApproval = Effect.fn(function* (run: Run) {
  const failed = yield* append(run, failedProgress("approval"));

  return new RecordedDenial(failed.ticket);
});

/** Supply the callback that authorizes the execution's start. */
type Authorize = Parameters<typeof commitStart>[1];

/** Initialize the approval gate at cursor zero only for a newly inserted launch. */
function waitingForApproval(definition: Launch, start: Run["start"], digest: string): Run {
  const { projectId, runId, executionId } = definition.command;

  const ticket = {
    projectId,
    runId,
    executionId,
    digest,
    cursor: 0,
  };

  return {
    ticket,
    start,
    definition,
    progress: {
      _tag: "waiting",
    },
  };
}

/** Only the launch event at the head of this journal can initialize the approval gate. */
function mismatchedStart(receipt: StartReceipt, start: Run["start"]) {
  return receipt.sequence !== 1 || receipt.eventId !== start.eventId;
}

/** Only compatibility with earlier runs selected this adapter. */
function isLegacyChoice({ origin }: NonNullable<Launch["bindings"]>[number]) {
  return origin._tag === "legacy";
}

/**
 * Digest the launch as a host without bindings would have stored it.
 * @param launch Submitted definition, whose registration formula has not changed.
 * @returns Nothing when settings chose an adapter, because no earlier run could have recorded that.
 */
function digestBeforeBindings({ bindings, ...launch }: Launch) {
  if (!bindings?.every(isLegacyChoice)) {
    return undefined;
  }

  return sha256(JSON.stringify(launch));
}

/** Reuse the locked plan only if it matches this submission, as sent or as stored before bindings. */
function* existingLaunch(definition: Launch, digest: string) {
  const prior = yield* loadLocked(definition.command);

  // A start repeated after an upgrade gains a binding that the original run never stored.
  const accepted = [digest, digestBeforeBindings(definition)];

  if (!accepted.includes(prior.ticket.digest)) {
    return yield* stale;
  }

  return prior;
}

/** Open the first gate, recording a terminal denial inside the start transaction. */
function* requestFirstApproval(run: Run, resolve: Authority) {
  const decision = yield* approval(run, "request", resolve);
  if (decision.result === "pending") {
    return yield* append(run, run.progress);
  }

  // Start was authorized, but a rejected gate cannot leave an orphaned execution.
  return yield* failApproval(run);
}

/** Verify the start receipt, then reuse a matching run or request approval. */
const initialize = Effect.fn(function* (
  definition: Launch,
  receipt: StartReceipt,
  resolve: Authority,
) {
  const { command } = definition;
  const { projectId, runId, executionId } = command;

  const { start } = yield* lockRun(command);

  if (mismatchedStart(receipt, start)) {
    return yield* stale;
  }

  const sql = yield* SqlClient.SqlClient;

  const bytes = JSON.stringify(definition);

  const digest = sha256(bytes);

  const inserted =
    yield* sql`insert into tessera_guided values(${projectId},${runId},${executionId},${bytes},${digest})
 on conflict do nothing returning run_id`;

  if (!inserted.length) {
    return yield* existingLaunch(definition, digest);
  }

  const run = waitingForApproval(definition, start, digest);

  return yield* requestFirstApproval(run, resolve);
});

// Commit a denial audit and any terminal state before notifying the caller.

/** Return the run, propagate recorded denials, and deny missing decisions by default. */
const acceptedRun = Effect.fn(function* (
  result:
    /** Receive the accepted guided run without further changes. */
    | Run
    /** Receive the original audited denial as a failure. */
    | RecordedDenial
    /** A missing decision triggers the default denial. */
    | undefined,
) {
  if (!result) {
    return yield* denied;
  }

  if (result instanceof RecordedDenial) {
    return yield* result;
  }

  return result;
});

/** Execute the supplied decision within one database transaction. */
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

  /** Convert an unauthorized start into a recorded denial without a ticket. */
  function returnStartDenial() {
    return Effect.succeed(new RecordedDenial());
  }

  const result = yield* commitStart(
    definition.command,
    authorize,
    /** Initialize the selected launch using its start receipt and approval authority. */
    function initializeGuidedRun(receipt) {
      return initialize(definition, receipt, resolve);
    },
  ).pipe(Effect.catchTag("Unauthorized", returnStartDenial));

  return yield* acceptedRun(result);
});

/** Audit a denied retry with unresolved identity and redacted target and policy. */
const refuseIdentity = Effect.fn(function* (scope: Approval["scope"]) {
  const sql = yield* SqlClient.SqlClient;

  // Only the persisted run identifies the request. No ACTOR- identity was verified.
  yield* sql`insert into tessera_audit(project_id,request_id,actor_id,action,target,policy,event,result,reason)
 values(${scope.projectId},${scope.requestId},'unresolved','approval','redacted','redacted',
 'retry','denied','forbidden')`;

  return "denied" as const;
});

/** Verify the run's retry grant, deny missing grants, and audit identity denials. */
const checkGrant = Effect.fn(function* <R = never>(
  run: Run,
  resolve: Authority,
  checks?: GrantChecks<R>,
) {
  if (!("grant" in run.progress)) {
    return "denied" as const;
  }

  const scope = yield* scopeFor(run);

  /** Identify blocked grant errors that explicitly report denial as their reason. */
  function isBlockedDenial(error: unknown) {
    return error instanceof Blocked && error.reason === "Denied";
  }

  /** Audit the retry under an unresolved identity and return denial. */
  function auditUnresolvedRetry() {
    return refuseIdentity(scope);
  }

  return yield* verifyGrant(scope, run.progress.grant, resolve(scope, "retry"), checks).pipe(
    Effect.catchIf(isBlockedDenial, auditUnresolvedRetry),
  );
});

/** Run inside the adapter's claim transaction, after remote checks and before prompt I/O. */
export const claimGuided = Effect.fn(function* <R>(
  ticket: Ticket,
  resolve: Authority,
  checks: GrantChecks<R>,
) {
  const run = yield* current(ticket);
  if (run.progress._tag !== "send") {
    return yield* stale;
  }

  const grant = yield* checkGrant(run, resolve, checks);
  if (grant !== "valid") {
    return false;
  }

  yield* append(run, {
    ...run.progress,
    _tag: "observe",
  });

  return true;
});

/** Decide and audit cancellation rights, redacting approval details for other projects. */
const authorizeStop = Effect.fn(function* (run: Run, resolve: Authority) {
  const scope = yield* scopeFor(run);

  const facts = yield* decodeAuthority(yield* resolve(scope, "cancel"));

  const allowed = permitted(
    {
      scope,
      event: "cancel",
    },
    facts,
  );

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

/** Return whether exactly one revoked approval matches the project and approval ID. */
const revokedPlan = Effect.fn(function* (run: Run) {
  const { projectId, approvalId } = yield* scopeFor(run);

  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql`select 1 from tessera_approvals
 where project_id=${projectId} and approval_id=${approvalId} and status='revoked'`;

  return rows.length === 1;
});

/** Request plan approval or rejection, or cancel, pause, or resume execution. */
type Action =
  /** Request approval of the plan awaiting a decision. */
  | "approve"
  /** Request rejection of the plan awaiting a decision. */
  | "reject"
  /** Request cancellation of a pending approval or ongoing execution. */
  | "cancel"
  /** Request a temporary pause in guided execution. */
  | "pause"
  /** Request continuation of a paused guided run. */
  | "resume";

/** Map starts to requests and pauses or resumes to retries, preserving other actions. */
function approvalEvent(
  action:
    /** Supply a plan decision or run control to select its approval event. */
    | Action
    /** Select the initial approval request for a new launch. */
    | "start",
): Approval["event"] {
  if (action === "start") {
    return "request";
  }

  /** The action requests a pause or resumption of execution. */
  function isPauseOrResume(candidate: typeof action) {
    return candidate === "pause" || candidate === "resume";
  }

  if (isPauseOrResume(action)) {
    return "retry";
  }

  return action;
}

/** Check disclosure rights without consuming or revoking the approval on a stale request. */
export const disclosure = Effect.fn(function* (
  run: Run,
  action:
    /** Choose a run action to evaluate disclosure rights without changing approval. */
    | Action
    /** Evaluate disclosure rights for the initial approval request at launch. */
    | "start",
  resolve: Authority,
) {
  const scope = yield* scopeFor(run);

  const event = approvalEvent(action);

  /** Treat denial as forbidden disclosure and propagate other guided failures. */
  function translateDisclosureDenial(error: Blocked) {
    return error.reason === "Denied" ? Effect.succeed("forbidden") : Effect.fail(error);
  }

  const reason = yield* replayDenial(
    {
      scope,
      event,
    },
    resolve(scope, event),
  ).pipe(Effect.catchTag("GuidedBlocked", translateDisclosureDenial));

  return {
    scope,
    event,
    reason,
  };
});

/** Apply approval or rejection to waiting runs, treating other states as stale. */
const answerPlan = Effect.fn(function* (
  run: Run,
  answer:
    /** Request approval to obtain an execution grant for the waiting run. */
    | "approve"
    /** Choose rejection to mark the waiting run as failed. */
    | "reject",
  resolve: Authority,
) {
  if (run.progress._tag !== "waiting") {
    return yield* stale;
  }

  const decision = yield* approval(run, answer, resolve);
  if (decision.result === "rejected") {
    return yield* append(run, failedProgress("rejected"));
  }

  if (decision.result === "consumed") {
    const grant = yield* S.decodeUnknownEffect(OperationId)(decision.operationId);

    return yield* append(run, authorizedProgress(grant));
  }

  // A forbidden answer cannot affect the run. A revoked gate can never be answered.

  /** Look for a revoked plan only after the current decision permits disclosure. */
  const isRevokedAndNotForbidden = Effect.fn(function* () {
    return decision.reason !== "forbidden" && (yield* revokedPlan(run));
  });

  if (yield* isRevokedAndNotForbidden()) {
    return yield* failApproval(run);
  }

  return undefined;
});

/** Keep a committed revocation distinct from an unrecorded refusal. */
const controlPermission = Effect.fn(function* (run: Run, action: Action, resolve: Authority) {
  if (run.progress._tag === "waiting") {
    const decision = yield* approval(run, "cancel", resolve);

    return decision.result === "cancelled" ? (true as const) : undefined;
  }

  if (action === "cancel") {
    return (yield* authorizeStop(run, resolve)) ? (true as const) : undefined;
  }

  const status = yield* checkGrant(run, resolve);
  if (status === "revoked") {
    return new RecordedDenial(run.ticket);
  }

  return status === "denied" ? undefined : (true as const);
});

/** Authorize the requested action against the current ticket and append permitted transitions. */
const decide = Effect.fn(function* (ticket: Ticket, action: Action, resolve: Authority) {
  const run = yield* current(ticket);

  /** The action requests approval or rejection of the plan. */
  function isApprovalOrRejection(candidate: typeof action) {
    return candidate === "approve" || candidate === "reject";
  }

  if (isApprovalOrRejection(action)) {
    return yield* answerPlan(run, action, resolve);
  }

  const next = control(run.progress, action);
  if (!next) {
    return yield* stale;
  }

  const permission = yield* controlPermission(run, action, resolve);
  if (permission !== true) {
    return permission;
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
  if ((yield* checkGrant(run, resolve)) !== "valid") {
    return yield* denied;
  }
});

/** Record review failure and return the failed run without accepting the report. */
const failedReview = Effect.fn(function* (
  run: Run,
  reason:
    /** Attribute review failure to revocation of the plan's approval. */
    | "approval"
    /** Attribute review failure to a policy that disallows review. */
    | "policy",
) {
  const failed = yield* append(run, failedProgress(reason));

  return unacceptedReview(failed);
});

/** Return the committed state even on denial so the host can retire a terminal writer. */
export const finishGuidedReview = Effect.fn(function* (
  ticket: Ticket,
  report: {
    /** Supply the proposed run progress to record upon report acceptance. */
    progress: Progress;
    /** Supply the raw report bytes to store as evidence. */
    bytes: Uint8Array;
  },
  resolve: Authority,
  allowsReview: () => boolean,
) {
  const run = yield* current(ticket);
  if (run.progress._tag !== "checking") {
    return yield* stale;
  }

  if ((yield* checkGrant(run, resolve)) !== "valid") {
    if (yield* revokedPlan(run)) {
      return yield* failedReview(run, "approval");
    }

    return unacceptedReview(run);
  }

  if (!allowsReview()) {
    return yield* failedReview(run, "policy");
  }

  const reviewed = yield* append(run, report.progress, report.bytes);

  return acceptedReview(reviewed);
}, commitDecision);

/** Internal writer: fence each transition on its original cursor. */
export const saveGuided = Effect.fn(function* (ticket: Ticket, next: Progress) {
  const sql = yield* SqlClient.SqlClient;

  /** Append the requested progress to the run matching the ticket. */
  function appendGuidedStep(run: Run) {
    return append(run, next);
  }

  return yield* sql.withTransaction(Effect.flatMap(current(ticket), appendGuidedStep));
});
