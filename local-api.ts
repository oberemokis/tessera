import { Cause, Data, Effect, Layer, Option, Schema as S, Struct } from "effect";
import { SqlClient } from "effect/sql";
import type { Artifact, Control, Decision, Failure, Selection } from "./api/operations.ts";
import { Operations, Plan } from "./api/operations.ts";
import { Blocked, type Key, LaunchInput, type Run, type Ticket } from "./core/guided.ts";
import { commandDigest } from "./digest.ts";
import type { RunKey, Snapshot } from "./events/progress.ts";
import { snapshot, subscribe } from "./events/subscription.ts";
import {
  actGuided,
  type GuidedHost,
  readGuided,
  reconcileCancellation,
  startGuided,
} from "./guided.ts";
import {
  actionOf,
  type ClientSession,
  type Command,
  createSessionAccess,
  decodeCommand,
  profileRevoked,
  type Query,
  sameCaller,
  type SessionAccess,
} from "./local-access.ts";
import { progressSource } from "./local-progress.ts";
import { plan, publicSettings, status } from "./local-views.ts";
import { type Approval, currentDenial } from "./policies/approval.ts";
import { scopeFor } from "./state/guided-journal.ts";
import { disclosure, loadGuided, RecordedDenial } from "./state/postgres-guided.ts";
import { readArtifact } from "./state/postgres-artifacts.ts";
import {
  auditCommandGrant,
  auditRead,
  denyCommand,
  type Previous,
  priorCommand,
  replayOutcome,
  submitOnce,
} from "./state/postgres-commands.ts";
import { checkStartAccess } from "./state/postgres.ts";

export type { ClientSession } from "./local-access.ts";

const denied = {
  _tag: "Denied",
} as const;

const missing = {
  _tag: "Missing",
} as const;

const unavailable = {
  _tag: "Unavailable",
} as const;

/** Hide internal configuration, journal and audit errors from the caller. */
function serviceFailure() {
  return unavailable;
}

/** The host supplies the plan and approver; only the client supplies the command. */
const Settings = S.Struct({
  /** Retain the launch schema's validation for all trusted settings. */
  ...Struct.omit(LaunchInput.fields, ["command"]),
  /** Require a reachable approver before any launch is recorded. */
  approverId: Plan.fields.approverId,
});

/** Reject fields that could replace the authenticated command. */
const decodeSettings = S.decodeUnknownEffect(Settings, {
  onExcessProperty: "error",
});

/** A requested profile must match exactly, even if the host offers a fallback. */
function wrongProfile(
  requested:
    /** Require this exact profile. */
    | string
    /** Use the selected profile without an explicit override. */
    | undefined,
  actual: string,
) {
  return requested !== undefined && requested !== actual;
}

/** Resolve and validate the trusted inputs shared by preview and execution. */
const settings = Effect.fn(function* (session: ClientSession, selection: typeof Selection.Type) {
  const input = yield* session.prepare(selection);
  if (input === undefined) {
    return yield* Effect.fail(missing);
  }

  const result = yield* decodeSettings(input).pipe(Effect.mapError(serviceFailure));
  if (wrongProfile(selection.profile, result.snapshot.name)) {
    return yield* Effect.fail(missing);
  }

  return result;
});

/** Private read failure projected to the small set of public outcomes. */
type ReadError = {
  /** Identify artifact and guided failures without retaining diagnostics. */
  _tag: string;
  /** Present on a guided refusal, including missing or stale tickets. */
  reason?: unknown;
};

/** A missing version cannot distinguish a stale ticket from an invalid one. */
function unknownVersion(reason: unknown) {
  return reason === "Stale" || reason === "Invalid";
}

/** Conceal artifact existence while preserving an explicit host denial. */
function readFailure(error: ReadError): Failure {
  if (error._tag === "EvidenceUnavailable") {
    return missing;
  }

  if (error._tag !== "GuidedBlocked") {
    return unavailable;
  }

  if (error.reason === "Denied") {
    return denied;
  }

  return unknownVersion(error.reason) ? missing : unavailable;
}

/** Identify the resource in an authorized audit without copying the response. */
function readTarget({ input }: Query) {
  if ("taskId" in input) {
    return input.taskId;
  }

  if ("ownerId" in input) {
    return `${input.ownerId}:${input.digest}`;
  }

  return `${input.runId}:${input.executionId}`;
}

/** Only non-artifact resources distinguish authorized absence in the audit. */
function mayReportAbsence(query: Query, failure: Failure) {
  return failure._tag === "Missing" && query.operation !== "artifact";
}

/** Keep an absent artifact indistinguishable from a hidden one. */
function readReason(query: Query, failure: Failure) {
  if (failure._tag === "Denied") {
    return "forbidden";
  }

  if (mayReportAbsence(query, failure)) {
    return "allow";
  }

  return "unavailable";
}

/** Read against the caller's connection, after an initial grant and before its final check. */
type Load<A> = Effect.Effect<A, Failure, SqlClient.SqlClient>;

/** Losing access during a lookup must hide the result even when the lookup failed. */
const guardedRead = Effect.fn(function* <A>(access: SessionAccess, query: Query, load: Load<A>) {
  if (!access.allowed(query)) {
    return yield* Effect.fail(denied);
  }

  const result = yield* Effect.result(load);
  if (!access.canRead(query)) {
    return yield* Effect.fail(denied);
  }

  return yield* Effect.fromResult(result);
});

/** Attribute one read decision to the session, hiding storage errors from the caller. */
function recordRead(access: SessionAccess, query: Query, reason: Parameters<typeof auditRead>[3]) {
  return auditRead(access.session, query.operation, readTarget(query), reason).pipe(
    Effect.mapError(serviceFailure),
  );
}

/** The audit insert may have waited past the grant, so record a refusal and withhold the result. */
const confirmRead = Effect.fn(function* (access: SessionAccess, query: Query) {
  if (access.canRead(query)) {
    return;
  }

  yield* recordRead(access, query, "forbidden");

  return yield* Effect.fail(denied);
});

/** Record the host's decision before releasing any response, including a refusal. */
const read = Effect.fn(function* <A>(access: SessionAccess, query: Query, load: Load<A>) {
  const result = yield* Effect.result(guardedRead(access, query, load));

  const reason = result._tag === "Success" ? "allow" : readReason(query, result.failure);

  yield* recordRead(access, query, reason);

  // A refusal discloses nothing. Every other outcome, including absence, needs a current grant.
  if (reason !== "forbidden") {
    yield* confirmRead(access, query);
  }

  return yield* Effect.fromResult(result);
});

/** Translate private guided read failures at the public API boundary. */
function loadExecution(session: ClientSession, input: Key) {
  return readGuided(session.guided, input).pipe(Effect.mapError(readFailure));
}

/** Load the committed view for a plan or status request under both grants. */
function inspect(
  access: SessionAccess,
  operation:
    /** Inspect the frozen plan without advancing it. */
    | "plan"
    /** Read the currently committed execution state. */
    | "status",
  input: Key,
) {
  const load = loadExecution(access.session, input);

  return read(
    access,
    {
      operation,
      input,
    },
    load,
  );
}

/** Fail closed on internal command errors other than a missing selection. */
function commandFailure(error: {
  /** Public failure discriminator supplied by the command boundary. */
  _tag: string;
}): Failure {
  return error._tag === "Missing" ? missing : unavailable;
}

/** Attribute the denial to the authenticated session, naming the plan only once its scope is known. */
function refuse(access: SessionAccess, input: Command, reason: string, scope?: Approval["scope"]) {
  return denyCommand(access.session, input.requestId, actionOf(input), reason, scope);
}

/** Distinguish the preliminary grant from a journal-only disclosure that requires its own audit. */
type Purpose =
  /** Permit a later disclosure check against a guided plan. */
  | "preflight"
  /** Audit the conflict here because the journal has no plan. */
  | "journalConflict";

/** Reevaluate the live session and, for starts, the grant on the selected task. */
const authorize = Effect.fn(function* (
  access: SessionAccess,
  input: Command,
  purpose: Purpose = "preflight",
) {
  if (!access.canSubmit(input)) {
    return yield* refuse(access, input, "forbidden");
  }

  if ("action" in input) {
    return true;
  }

  return yield* checkStartAccess(
    Struct.omit(input, ["profile"]),
    access.bindHost(input).authorize,
    purpose,
  );
});

/** Require the same plan and execution at or beyond the cursor on the original receipt. */
function identifies(run: Run, ticket: Ticket) {
  const { projectId, runId, executionId, digest, cursor } = run.ticket;

  return (
    projectId === ticket.projectId &&
    runId === ticket.runId &&
    executionId === ticket.executionId &&
    digest === ticket.digest &&
    cursor >= ticket.cursor
  );
}

/** Only stale or invalid versions indicate the absence of a trustworthy plan. */
function absentPlan(error: Blocked) {
  return unknownVersion(error.reason) ? Effect.succeed(undefined) : Effect.fail(error);
}

/** A stored receipt must still point to the run selected by its command. */
function receiptMismatch(run: Run, ticket?: Ticket) {
  return ticket !== undefined && !identifies(run, ticket);
}

/** Recheck launch policy against the approved snapshot, never a new profile selection. */
function lostProfile(access: SessionAccess, input: Command, run: Run) {
  return actionOf(input) === "start" && profileRevoked(access.session, run.definition.snapshot);
}

/** Refuse a start whose frozen profile has lost a permission. Other commands pass. */
const requireProfile = Effect.fn(function* (access: SessionAccess, input: Command, run: Run) {
  return !lostProfile(access, input, run) || (yield* refuse(access, input, "forbidden"));
});

/** Prove the caller can see the original operation before exposing either replay or conflict. */
const visibleRun = Effect.fn(function* (access: SessionAccess, input: Command, ticket?: Ticket) {
  const run = yield* loadGuided(input).pipe(Effect.catchTag("GuidedBlocked", absentPlan));
  if (!run) {
    return yield* refuse(access, input, "forbidden");
  }

  if (receiptMismatch(run, ticket)) {
    return yield* refuse(access, input, "mismatch");
  }

  const { scope, event, reason } = yield* disclosure(
    run,
    actionOf(input),
    access.bindAuthority(input),
  );
  if (reason) {
    return yield* refuse(access, input, reason, scope);
  }

  // The host can withdraw either grant while resolving the approval.
  const allowed = yield* authorize(access, input);
  if (!allowed) {
    return false;
  }

  const permitted = yield* requireProfile(access, input, run);
  if (!permitted) {
    return false;
  }

  return {
    scope,
    event,
    run,
  };
});

/** A journal-only receipt cannot supply a plan for a disclosure check. */
function lacksPlan(prior: Previous) {
  return prior.source === "journal" && !prior.guided;
}

/** Both grants matter even if a changed payload targets a different task. */
const authorizeBoth = Effect.fn(function* (
  access: SessionAccess,
  submitted: Command,
  original: Command,
  purpose: Purpose,
) {
  const allowed = yield* authorize(access, submitted);
  if (!allowed) {
    return false;
  }

  const recorded = yield* authorize(access, original, purpose);
  if (!recorded) {
    return false;
  }

  // Waiting for the host's answer on the original may have outlasted the submitted grant.
  return access.canSubmit(submitted) || (yield* refuse(access, submitted, "forbidden"));
});

/** Recheck the recorded command and its run before revealing an earlier receipt or conflict. */
const replayScope = Effect.fn(function* (access: SessionAccess, input: Command, prior: Previous) {
  const allowed = yield* authorize(access, input);
  if (!allowed) {
    return undefined;
  }

  const ticket = prior.source === "client" ? prior.ticket : undefined;

  return yield* visibleRun(access, input, ticket);
});

/** Check the grants for a saved decision. Record refusals only, leaving the allowed entry to the caller. */
const recordedGrant = Effect.fn(function* (
  access: SessionAccess,
  submitted: Command,
  input: Command,
  prior: Previous,
) {
  const visible = yield* replayScope(access, input, prior);
  if (!visible) {
    return false;
  }

  const outcome = replayOutcome(prior);
  if (outcome === "revoked") {
    return yield* refuse(access, input, "revoked");
  }

  if (outcome === "conflict") {
    // The submitted task's grant may have expired while checking the original one.
    const stillAllowed = yield* authorize(access, submitted);
    if (!stillAllowed) {
      return false;
    }
  }

  return {
    ...visible,
    disclosure: outcome === "conflict" ? "conflict" : "replay",
  } as const;
});

/** Disclose a saved decision only under the current grant for the original command. */
const authorizeRecordedCommand = Effect.fn(function* (
  access: SessionAccess,
  submitted: Command,
  input: Command,
  prior: Previous,
) {
  const grant = yield* recordedGrant(access, submitted, input, prior);
  if (!grant) {
    return false;
  }

  const { scope, run, disclosure } = grant;

  yield* auditCommandGrant(input, actionOf(input), scope, run.start.operationId, disclosure);

  return true;
});

/** Check both command identities under the request lock without applying the command again. */
const canReplay = Effect.fn(function* (access: SessionAccess, submitted: Command, prior: Previous) {
  const decoded = yield* decodeCommand(prior.command).pipe(Effect.option);
  if (decoded._tag === "None") {
    return yield* refuse(access, submitted, "invalid");
  }

  const input = decoded.value;

  if (lacksPlan(prior)) {
    return yield* authorizeBoth(access, submitted, input, "journalConflict");
  }

  return yield* authorizeRecordedCommand(access, submitted, input, prior);
});

/** A refused identity means a lost grant. An unreachable host remains a separate failure. */
function refusedAuthority(error: Blocked) {
  return error.reason === "Denied" ? Effect.succeed(undefined) : Effect.fail(error);
}

/** Ask the host alone, because a ledger query may have waited past its previous answer. */
const lateDenial = Effect.fn(function* (
  access: SessionAccess,
  input: Command,
  { scope, event }: Approval,
) {
  const authority = access.bindAuthority(input);

  const facts = yield* authority(scope, event).pipe(
    Effect.catchTag("GuidedBlocked", refusedAuthority),
  );
  if (!facts) {
    return "forbidden";
  }

  return yield* currentDenial(
    {
      scope,
      event,
    },
    facts,
  );
});

/** Recheck a plan that may have changed hands since the command's audit was written. */
const planRelease = Effect.fn(function* (
  access: SessionAccess,
  input: Command,
  grant:
    /** The approval just verified against the ledger. */
    | Approval
    /** The ledger check has already recorded a refusal. */
    | false,
) {
  if (!grant) {
    return false;
  }

  const reason = yield* lateDenial(access, input, grant);

  return reason === undefined || (yield* refuse(access, input, reason, grant.scope));
});

/** Without a stored command only a version conflict remains, and it concerns the submitted target. */
const unrecordedRelease = Effect.fn(function* (access: SessionAccess, input: Command) {
  if (!("action" in input)) {
    return yield* authorize(access, input);
  }

  const visible = yield* visibleRun(access, input);

  return yield* planRelease(access, input, visible);
});

/** Repeat the disclosure checks for the command stored under this key. */
const recordedRelease = Effect.fn(function* (
  access: SessionAccess,
  submitted: Command,
  prior: Previous,
) {
  const input = yield* decodeCommand(prior.command);

  if (lacksPlan(prior)) {
    return yield* authorizeBoth(access, submitted, input, "preflight");
  }

  const grant = yield* recordedGrant(access, submitted, input, prior);
  if (!grant) {
    return false;
  }

  const released = yield* planRelease(access, input, grant);
  if (!released) {
    return false;
  }

  // The ledger queries above ran after the first task grants. Only the host is asked from here on.
  const allowed = yield* authorizeBoth(access, submitted, input, "preflight");
  if (!allowed) {
    return false;
  }

  // Those answers may have outlasted the launch profile, which is read without waiting.
  return yield* requireProfile(access, input, grant.run);
});

/**
 * Decide the release after the audit, commit and cleanup, any of which can outlive a grant.
 * Run outside a transaction so that a commit cannot wait after the host's last answer.
 */
const mayRelease = Effect.fn(function* (
  access: SessionAccess,
  submitted: Command,
  outcome: Settled,
) {
  // A version conflict stores nothing, so another command may have taken this key since.
  const prior = isVersionConflict(outcome)
    ? undefined
    : yield* priorCommand(submitted, commandDigest(submitted));

  if (!prior) {
    return yield* unrecordedRelease(access, submitted);
  }

  return yield* recordedRelease(access, submitted, prior);
});

/** A versioned decision or control for an existing plan. */
type PlanAction =
  /** An approval or rejection for the current gate. */
  | typeof Decision.Type
  /** A pause, resume or cancellation of the current attempt. */
  | typeof Control.Type;

/** Apply one versioned decision or control and audit it using this command's own key. */
const recordAction = Effect.fn(function* (host: GuidedHost, input: PlanAction) {
  const { projectId, runId, executionId, digest, expectedVersion: cursor, action } = input;

  const ticket = {
    projectId,
    runId,
    executionId,
    digest,
    cursor,
  };

  const run = yield* actGuided(host, ticket, action);

  // The approval ledger uses the launch key. Record this command before its receipt commits.
  const scope = yield* scopeFor(run);

  yield* auditCommandGrant(input, action, scope, run.start.operationId);

  return run;
});

/** The caller lost access after the action was audited but before it committed. */
class RevokedAction extends Data.TaggedError("RevokedAction")<{
  /** Cause to record once the rollback has removed the allowed entry. */
  readonly reason: string;
  /** Plan that the refused action addressed. */
  readonly scope: Approval["scope"];
}> {}

/** Check the last grant before commit, when the transition can still be undone. */
const confirmAction = Effect.fn(function* (access: SessionAccess, input: PlanAction, run: Run) {
  const { reason, ...approval } = yield* disclosure(run, input.action, access.bindAuthority(input));

  // The ledger queries ran after the first authority lookup, so ask the host once more.
  const lost = reason ?? (yield* lateDenial(access, input, approval));
  if (lost !== undefined) {
    return yield* new RevokedAction({
      reason: lost,
      scope: approval.scope,
    });
  }
});

/** Single out a refusal, whose audit must survive. Any other failure leaves nothing to keep. */
function isRefusal(error: unknown): error is Blocked {
  return error instanceof Blocked && error.reason === "Denied";
}

/** Undo an action whose grant ended during its audit, then record the refusal outside the savepoint. */
const applyAction = Effect.fn(function* (access: SessionAccess, input: PlanAction) {
  const sql = yield* SqlClient.SqlClient;

  const host = access.bindHost(input);

  /** Ask for the grant once the action and its audit are written. A refusal has no grant to lose. */
  function confirm(result: Run | Blocked) {
    return result instanceof Blocked ? Effect.void : confirmAction(access, input, result);
  }

  /** Report the late loss like any other denial that is already in the audit. */
  const reject = Effect.fn(function* ({ reason, scope }: RevokedAction) {
    yield* refuse(access, input, reason, scope);

    return yield* new RecordedDenial();
  });

  // Keep a refusal as data. Failing here would roll back the audit it has written.
  const attempt = recordAction(host, input).pipe(
    Effect.catchIf(isRefusal, Effect.succeed),
    Effect.tap(confirm),
  );

  const result = yield* sql.withTransaction(attempt).pipe(Effect.catchTag("RevokedAction", reject));

  return result instanceof Blocked ? yield* result : result;
});

/** Both public and internal key collisions require a fresh grant before disclosure. */
function startConflict(error: Effect.Error<ReturnType<typeof startGuided>>) {
  if (error._tag === "GuidedBlocked") {
    return unknownVersion(error.reason);
  }

  return (
    error._tag === "VersionConflict" ||
    error._tag === "ExecutionConflict" ||
    error._tag === "RequestConflict"
  );
}

/** A lock wait can outlive the grant preceding the savepoint. */
const recheckConflict = Effect.fn(function* (host: GuidedHost, launch: typeof LaunchInput.Type) {
  const allowed = yield* checkStartAccess(launch.command, host.authorize, "preflight");
  if (!allowed) {
    return yield* new RecordedDenial();
  }
});

/** Propagate the original launch result unless a newer denial now protects the conflict. */
const launchRun = Effect.fn(function* (host: GuidedHost, launch: typeof LaunchInput.Type) {
  const result = yield* Effect.result(startGuided(host, launch));
  if (result._tag === "Success") {
    return result.success;
  }

  if (startConflict(result.failure)) {
    yield* recheckConflict(host, launch);
  }

  return yield* Effect.fail(result.failure);
});

/** Recheck access after preparation, before exposing a settings error or entering the savepoint. */
const execute = Effect.fn(function* (access: SessionAccess, input: Command) {
  if ("action" in input) {
    return yield* applyAction(access, input);
  }

  const command = Struct.omit(input, ["profile"]);

  const selection = Struct.pick(input, ["projectId", "taskId", "profile"]);

  const resolved = yield* Effect.result(settings(access.session, selection));

  const allowed = yield* authorize(access, input);
  if (!allowed) {
    return yield* new RecordedDenial();
  }

  const launch = yield* Effect.fromResult(resolved);

  const host = access.bindHost(input, launch.snapshot);

  return yield* launchRun(host, {
    command,
    ...launch,
  });
});

const versionConflict = {
  conflict: "version",
} as const;

/** A conflict about an existing plan requires a grant for the original operation. */
const discloseConflict = Effect.fn(function* (access: SessionAccess, input: Command) {
  // A start was already audited before the journal savepoint.
  if (!("action" in input)) {
    return versionConflict;
  }

  const visible = yield* visibleRun(access, input);
  if (!visible) {
    return undefined;
  }

  const { scope, run } = visible;

  yield* auditCommandGrant(input, input.action, scope, run.start.operationId, "conflict");

  return versionConflict;
});

/** A revoked approval reserves its key without returning a successful receipt. */
function deniedReceipt(ticket: Ticket) {
  return {
    ticket,
    denied: true,
  };
}

/** Keep transient refusals retryable and store a revocation only when the ledger has a ticket. */
const declined = Effect.fn(function* (access: SessionAccess, input: Command, error: Blocked) {
  if (unknownVersion(error.reason)) {
    return yield* discloseConflict(access, input);
  }

  if (error.reason !== "Denied") {
    return yield* error;
  }

  if (!(error instanceof RecordedDenial)) {
    yield* refuse(access, input, "forbidden");

    return undefined;
  }

  if (!error.ticket) {
    return undefined;
  }

  // The approval audit uses the start key. Bind a later revocation to its own command too.
  if ("action" in input) {
    yield* refuse(access, input, "revoked");
  }

  return deniedReceipt(error.ticket);
});

/** Project only the cursor needed by a successful receipt. */
function acceptedReceipt(run: Run) {
  return {
    ticket: run.ticket,
    denied: false,
  };
}

/** Preserve a version collision as data so the outer authorization audit can commit. */
function staleVersion() {
  return Effect.succeed(versionConflict);
}

/** Keep payload reuse distinct from a stale run version. */
function reusedKey() {
  return Effect.succeed({
    conflict: "request",
  } as const);
}

/** Convert expected failures after the transition has rolled back to its savepoint. */
function transition(access: SessionAccess, input: Command) {
  /** Check the original caller again before disclosing the failed transition. */
  function onBlocked(error: Blocked) {
    return declined(access, input, error);
  }

  return execute(access, input).pipe(
    Effect.map(acceptedReceipt),
    Effect.catchTag(["VersionConflict", "ExecutionConflict"], staleVersion),
    Effect.catchTag("RequestConflict", reusedKey),
    Effect.catchTag("GuidedBlocked", onBlocked),
  );
}

/** Bind the submitted command to the callbacks invoked under the journal lock. */
function submitCommand(access: SessionAccess, input: Command) {
  /** Reauthorize the stored payload even when this submission differs from it. */
  function replay(prior: Previous) {
    return canReplay(access, input, prior);
  }

  return submitOnce(input, commandDigest(input), {
    authorize: authorize(access, input),
    replay,
    execute: transition(access, input),
  });
}

/** Only cancellation receipts require reconciliation with the external runtime. */
function cancelsExecution(input: Command) {
  return "action" in input && input.action === "cancel";
}

/** Settled command, holding either a ticket or the category of its conflict. */
type Settled = NonNullable<Effect.Success<ReturnType<typeof submitCommand>>>;

/** Recognize a refusal about the submitted target, which leaves its request key unused. */
function isVersionConflict(outcome: Settled) {
  return "conflict" in outcome && outcome.conflict === "version";
}

/** A conflict carries no ticket, so nothing was cancelled even if the command asked for it. */
function isCommittedCancellation(
  input: Command,
  outcome: Settled,
): outcome is Exclude<
  Settled,
  {
    /** Select the refused outcomes. */
    conflict: unknown;
  }
> {
  return !("conflict" in outcome) && cancelsExecution(input);
}

/** Expected failure of a cleanup that starts after its cancellation has committed. */
type CleanupError = Effect.Error<ReturnType<typeof reconcileCancellation>>;

/** Name an expected failure without its details. */
function failureCategory(error: CleanupError) {
  return error instanceof Blocked ? error.reason : error._tag;
}

/** Tell a request that was stopped from a cleanup that broke. */
function unexpectedCategory(cause: Cause.Cause<CleanupError>) {
  return Cause.hasInterruptsOnly(cause) ? "Interrupted" : "Defect";
}

/** Reduce any ending to a fixed category, because its details may quote private state. */
function cleanupCategory(cause: Cause.Cause<CleanupError>) {
  const error = Cause.findErrorOption(cause);

  return Option.isSome(error) ? failureCategory(error.value) : unexpectedCategory(cause);
}

/** Leave the operator a record, because the caller may be refused without learning the cause. */
function reportHeldLease({ executionId }: Command, cause: Cause.Cause<CleanupError>) {
  return Effect.logError("Cancellation committed, but its external lease may still be held").pipe(
    Effect.annotateLogs({
      executionId,
      failure: cleanupCategory(cause),
    }),
  );
}

/** Release the external lease of a committed cancellation. Other outcomes leave the runtime alone. */
const retireCancelled = Effect.fn(function* (
  access: SessionAccess,
  input: Command,
  outcome: Settled,
) {
  if (!isCommittedCancellation(input, outcome)) {
    return;
  }

  /** Name the cancelled execution, which the failure itself may omit. */
  function report(cause: Cause.Cause<CleanupError>) {
    return reportHeldLease(input, cause);
  }

  // An interrupted request or a throwing policy holds the lease too, so expected errors are not enough.
  yield* reconcileCancellation(access.session.guided, outcome).pipe(Effect.onError(report));
});

/** Expose only the category of an authorized collision. */
function conflictFailure(
  reason:
    /** The request key already belongs to a different command. */
    | "request"
    /** The execution has advanced since the submitted version. */
    | "version",
) {
  return {
    _tag: "Conflict",
    reason,
  } as const;
}

/** Reveal an unknown profile only under a grant that outlived the rollback. */
const discloseMissing = Effect.fn(function* (access: SessionAccess, input: Command) {
  const allowed = yield* authorize(access, input);
  if (!allowed) {
    return undefined;
  }

  return yield* Effect.fail(missing);
});

/** Commit one authenticated request or return its original receipt under a fresh grant. */
const submit = Effect.fn(function* (access: SessionAccess, input: Command) {
  /** Hold the lookup failure until the caller's access is confirmed. */
  function onMissing() {
    return discloseMissing(access, input);
  }

  // Reject a forged key before it can even contend for another principal's lock.
  if (!sameCaller(access.session, input)) {
    yield* refuse(access, input, "identity").pipe(Effect.mapError(commandFailure));

    return yield* Effect.fail(denied);
  }

  const outcome = yield* submitCommand(access, input).pipe(
    Effect.catchTag("Missing", onMissing),
    Effect.mapError(commandFailure),
  );
  if (!outcome) {
    return yield* Effect.fail(denied);
  }

  // Wait for commit so a rollback cannot trigger cleanup. A replay repairs interrupted cleanup.
  const cleanup = yield* Effect.result(retireCancelled(access, input, outcome));

  // Decide before reporting anything, including a cleanup that failed because access ended.
  const released = yield* mayRelease(access, input, outcome).pipe(Effect.mapError(commandFailure));
  if (!released) {
    return yield* Effect.fail(denied);
  }

  if ("conflict" in outcome) {
    return yield* Effect.fail(conflictFailure(outcome.conflict));
  }

  yield* Effect.fromResult(cleanup).pipe(Effect.mapError(commandFailure));

  return {
    requestId: input.requestId,
    ticket: outcome,
  };
});

/** Use the same credential and journal for the subscription's initial view and every page. */
function progressOperations(sql: SqlClient.SqlClient, access: SessionAccess) {
  /** Bind the run without caching any permission check. */
  function progress(run: RunKey) {
    /** Check the supplied view at the point it would be disclosed. */
    function grant(view?: Snapshot) {
      return access.canFollow(run, view);
    }

    return progressSource(sql, access.session, run, grant);
  }

  /** Read the latest authorized position and executions together. */
  function current(run: RunKey) {
    return snapshot(progress(run));
  }

  /** Resume strictly after the last event accepted by the client. */
  function events(run: RunKey, lastEventId?: string) {
    return subscribe(progress(run), lastEventId);
  }

  return {
    snapshot: current,
    events,
  };
}

/** Bind all request handlers once per layer acquisition. */
function handlers(sql: SqlClient.SqlClient, session: ClientSession) {
  const access = createSessionAccess(session);

  const provide = Effect.provideService(SqlClient.SqlClient, sql);

  /** Use one receipt namespace for all three command routes. */
  function command(input: Command) {
    return provide(submit(access, input));
  }

  /** Present the phase at the committed ticket without exposing private state. */
  function readStatus(key: Key) {
    return provide(inspect(access, "status", key).pipe(Effect.map(status)));
  }

  /** Return approved settings, even if the current task selection has changed. */
  function readPlan(key: Key) {
    return provide(inspect(access, "plan", key).pipe(Effect.map(plan)));
  }

  /** Expose only the public portion of the resolved settings. */
  function loadPreview(input: typeof Selection.Type) {
    return settings(session, input).pipe(Effect.map(preview));
  }

  /** Preview a trusted selection without starting a run. */
  function configuration(input: typeof Selection.Type) {
    const load = loadPreview(input);

    return provide(
      read(
        access,
        {
          operation: "configuration",
          input,
        },
        load,
      ),
    );
  }

  /** Map storage failures without disclosing artifact contents or ownership. */
  function loadArtifact(input: typeof Artifact.Type) {
    return readArtifact(session, input).pipe(Effect.mapError(readFailure));
  }

  /** Read by owner as well as digest and audit before releasing the bytes. */
  function artifact(input: typeof Artifact.Type) {
    const load = loadArtifact(input);

    return provide(
      read(
        access,
        {
          operation: "artifact",
          input,
        },
        load,
      ),
    );
  }

  return Operations.of({
    start: command,
    decide: command,
    ...progressOperations(sql, access),
    control: command,
    status: readStatus,
    plan: readPlan,
    configuration,
    artifact,
  });
}

/** Keep host-only settings out of a configuration response. */
function preview({ snapshot }: typeof Settings.Type) {
  return publicSettings(snapshot);
}

/** Bind client operations to the migrated journal and the host's guided workflow. */
export function localOperations(session: ClientSession) {
  /** Acquire the journal only when the layer is built. */
  function* connect() {
    const sql = yield* SqlClient.SqlClient;

    return handlers(sql, session);
  }

  return Layer.effect(Operations, Effect.gen(connect));
}
