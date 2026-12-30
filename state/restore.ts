import { isDeepStrictEqual } from "node:util";
import { Data, Effect, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { agentBinding, legacyAdapter, type SavedOperation } from "../core/binding.ts";
import { Progress, Ticket, type Remote, type Run } from "../core/guided.ts";
import { requireEvidence } from "./postgres-artifacts.ts";
import { readHeldGuided } from "./postgres-guided.ts";
import { recoveryClient, requireDatabase } from "./restore-hold.ts";

const strict = {
  onExcessProperty: "error",
} as const;

/** Supply independently retained launch details: the ticket, registration, and workflow ID. */
const point = S.Struct({
  /** Supply the ticket identifying the expected run, execution, and minimum cursor. */
  ticket: Ticket,

  /** Supply exactly 64 lowercase hexadecimal digits for the registration. */
  registration: S.String.check(S.isPattern(/^[a-f0-9]{64}$/u)),

  /** Supply a workflow ID containing at least one non-whitespace character. */
  workflowId: S.String.check(S.isPattern(/\S/u)),
});

/** Independently retained launch identity, supplied by the authorized recovery host. */
export type RecoveryPoint = typeof point.Type;

/** Receive a restore error identifying why the held copy failed validation. */
class RestoreMismatch extends Data.TaggedError("RestoreMismatch")<{
  /** The reason distinguishes schema, workflow, snapshot, and adapter mismatches. */
  readonly reason:
    /** The Tessera migration history or DBOS version conflicts with restore requirements. */
    | "schema"
    /** Inspection cannot find the expected workflow or verify its launch inputs. */
    | "workflow"
    /** The stored run, approval request, or step history conflicts with recovery expectations. */
    | "snapshot"
    /** The run records no executor, or the host supplied no reader for the one it records. */
    | "adapter";
}> {}

const migrations = [
  "journal",
  "pending",
  "approvals",
  "artifacts",
  "client_commands",
  "imports",
  "host_operations",
  "run_sources",
  "review_requests",
  "feedback_receipts",
  "webhook_inbox",
  "pending_decisions",
  "triggers",
  "browser_checks",
  "source_bindings",
  "accepted_effects",
];

/** Require the exact Tessera migration sequence and a single DBOS entry at version 136. */
const checkSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql<{
    /** Each migration supplies a numeric ID that must match its one-based position. */
    migration_id: number;
    /** Each migration supplies its name for comparison with the expected sequence. */
    name: string;
  }>`
    select migration_id,name from tessera_migrations order by migration_id`;

  /** Flag a migration whose ID or name does not match its position. */
  function mismatchesExpectedMigration(row: NonNullable<typeof rows>[number], i: number) {
    return row.migration_id !== i + 1 || row.name !== migrations[i];
  }

  /** Tessera's migration count, IDs, or ordered names differ from the expected sequence. */
  function hasTesseraMigrationMismatch() {
    return rows.length !== migrations.length || rows.some(mismatchesExpectedMigration);
  }

  if (hasTesseraMigrationMismatch()) {
    return yield* new RestoreMismatch({
      reason: "schema",
    });
  }

  // DBOS 5.7.0 will skip unknown newer versions. Inspection must reject them.
  const versions = yield* sql<{
    /** Each DBOS migration entry supplies its version as text. */
    version: string;
  }>`select version::text from dbos.dbos_migrations`;

  /** DBOS records no versions, multiple versions, or one version other than 136. */
  function hasDbosVersionMismatch() {
    return versions.length !== 1 || versions[0]?.version !== "136";
  }

  if (hasDbosVersionMismatch()) {
    return yield* new RestoreMismatch({
      reason: "schema",
    });
  }
});

/** Treat absent, malformed and incompatible workflow input as the same restore mismatch. */
function workflowMismatch() {
  return new RestoreMismatch({
    reason: "workflow",
  });
}

/** Reject missing or incompatible guided v1 workflows and malformed or mismatched ticket inputs. */
const checkWorkflow = Effect.fn(function* ({ ticket, workflowId }: RecoveryPoint) {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* sql<{
    /** Receive the stored workflow inputs as text for JSON parsing. */
    inputs: string;
  }>`
    select i.inputs from dbos.workflow_status s join dbos.workflow_input i using(workflow_uuid)
    where workflow_uuid=${workflowId} and (s.inputs is null or s.inputs=i.inputs)
    and name='tessera-guided-v1' and application_version='v1' and serialization='js_superjson'`;
  if (!row) {
    return yield* workflowMismatch();
  }

  const workflow = row;

  /** Only decode the plain JSON envelope; never invoke DBOS deserialization. */
  function parseWorkflowInputs(): unknown {
    return JSON.parse(workflow.inputs);
  }

  // Match the plain v1 invocation envelope without deserializing engine objects.
  const input: unknown = yield* Effect.try({
    try: parseWorkflowInputs,
    catch: workflowMismatch,
  });
  if (
    !isDeepStrictEqual(input, {
      json: [ticket],
      __dbos_serializer: "superjson",
    })
  ) {
    return yield* workflowMismatch();
  }
});

/** Receive the held guided run and its recorded events. */
type RecordSet = Effect.Success<ReturnType<typeof readHeldGuided>>;

/** The snapshot and input pin must refer to the original request, never a later approval gate. */
function firstApprovalRequest(events: RecordSet["events"]) {
  /** Select the event that submitted the input for approval. */
  function requestsApproval(event: RecordSet["events"][number]) {
    return event._tag === "ApprovalRequested";
  }

  return events.find(requestsApproval);
}

/** Verify launch identity, command consistency, approval digests, and a nondecreasing ticket cursor. */
function matchesSnapshot({ ticket, registration }: RecoveryPoint, { run, events }: RecordSet) {
  const { command } = run.definition;

  const request = firstApprovalRequest(events);

  return (
    run.ticket.digest === ticket.digest &&
    run.ticket.cursor >= ticket.cursor &&
    run.definition.registration === registration &&
    command.projectId === ticket.projectId &&
    command.runId === ticket.runId &&
    command.executionId === ticket.executionId &&
    command.taskId === run.start.taskId &&
    command.actorId === run.start.actorId &&
    request?.inputDigest === ticket.digest &&
    request.candidate === ticket.digest
  );
}

// A correction opens a new attempt in the same step that records the failed review.

/** Require reports for open attempts after the first, successes, and inconclusive or exhausted failures. */
function requiresReport(progress: Progress) {
  if (progress._tag === "open") {
    return progress.attempt > 1;
  }

  if (progress._tag === "failed") {
    return progress.reason === "inconclusive" || progress.reason === "exhausted";
  }

  return progress._tag === "succeeded";
}

/** Reject invalid progress or mismatched step sequences while collecting sessions and reports. */
const readSteps = Effect.fn(function* ({ projectId, runId, cursor }: Ticket) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql<{
    /** Each step supplies its one-based position within the run. */
    cursor: number;
    /** Each step supplies raw progress data for strict validation. */
    progress: unknown;
    /** Receive the step's report digest or null when absent. */
    report:
      /** The digest identifies the report recorded for this step. */
      | string
      /** The step records no report digest. */
      | null;
  }>`
    select cursor,progress,report from tessera_guided_steps
    where project_id=${projectId} and run_id=${runId} order by cursor`;

  /** Flag a step whose cursor differs from its one-based position. */
  function isMisnumberedStep(row: NonNullable<typeof rows>[number], i: number) {
    return row.cursor !== i + 1;
  }

  /** Step cursors do not run consecutively from one through the ticket cursor. */
  function hasStepSequenceMismatch() {
    return rows.length !== cursor || rows.some(isMisnumberedStep);
  }

  if (hasStepSequenceMismatch()) {
    return yield* new RestoreMismatch({
      reason: "snapshot",
    });
  }

  const sessions = new Map<string, Remote>();

  const reports = [];

  for (const row of rows) {
    const progress = yield* S.decodeUnknownEffect(Progress, strict)(row.progress);

    if ("session" in progress) {
      sessions.set(progress.session, progress);
    }

    /** The step provides a report digest or its progress requires one. */
    function hasOrRequiresReport() {
      return row.report !== null || requiresReport(progress);
    }

    if (hasOrRequiresReport()) {
      reports.push(row.report);
    }
  }

  return {
    sessions,
    reports,
  };
});

/** Receive an evidence digest paired with its event sequence number. */
type Pin = {
  /** The sequence number identifies the event associated with the evidence. */
  sequence: number;
  /** The digest identifies the evidence pinned to that event. */
  digest: string;
};

/** Restore must distinguish an absent required report from a step with no reporting duty. */
type ReportDigest =
  /** A recorded digest must have a matching evidence pin. */
  | string
  /** A required report was missing from the recovered step. */
  | null;

/** Reports recorded or required by the recovered steps. */
type Reports = readonly ReportDigest[];

/** Require a pin for this exact event, not merely the same digest elsewhere in the run. */
function hasEventPin(pins: readonly Pin[], sequence: number, digest: string) {
  /** Bind the evidence bytes to the journal entry that authorized them. */
  function matchesEvent(pin: Pin) {
    return pin.sequence === sequence && pin.digest === digest;
  }

  return pins.some(matchesEvent);
}

/** Input evidence belongs to the first approval request. */
function hasInputEvidence({ run, events }: RecordSet, pins: readonly Pin[]) {
  const { inputEvidence } = run.definition;
  if (!inputEvidence) {
    return true;
  }

  const request = firstApprovalRequest(events);
  if (!request) {
    return false;
  }

  return hasEventPin(pins, request.sequence, inputEvidence);
}

/** A terminal success needs a matching journal entry, step report and evidence pin. */
function hasConsistentSuccess({ run, events }: RecordSet, reports: Reports, pins: readonly Pin[]) {
  /** Only a successful execution publishes final evidence. */
  function recordsSuccess(event: RecordSet["events"][number]) {
    return event._tag === "ExecutionSucceeded";
  }

  /** Locate the first successful execution in journal order. */
  function firstSuccess() {
    return events.find(recordsSuccess);
  }

  const success = firstSuccess();
  if (run.progress._tag !== "succeeded") {
    return !success;
  }

  if (success?.evidence !== run.progress.evidence) {
    return false;
  }

  if (!reports.includes(success.evidence)) {
    return false;
  }

  return hasEventPin(pins, success.sequence, success.evidence);
}

/** Keep all pinned digests available for matching step reports. */
function pinnedDigests(pins: readonly Pin[]) {
  /** Only the digest is stored with a step report. */
  function reportKey(pin: Pin) {
    return pin.digest;
  }

  return new Set(pins.map(reportKey));
}

/** Every required report must exist and remain pinned by this run. */
function hasReportEvidence(reports: Reports, pins: readonly Pin[]) {
  const pinned = pinnedDigests(pins);

  /** A missing required report cannot be repaired by unrelated evidence. */
  function isPinned(digest: ReportDigest) {
    return digest !== null && pinned.has(digest);
  }

  return reports.every(isPinned);
}

/** Verify all three evidence obligations before checking the recovered bytes. */
function completePins(record: RecordSet, reports: Reports, pins: readonly Pin[]) {
  return (
    hasInputEvidence(record, pins) &&
    hasConsistentSuccess(record, reports, pins) &&
    hasReportEvidence(reports, pins)
  );
}

/** Report availability only when the run's actor has complete pins and accessible evidence. */
const checkEvidence = Effect.fn(function* (record: RecordSet, reports: Reports) {
  const { command } = record.run.definition;

  const sql = yield* SqlClient.SqlClient;

  const pins = yield* sql<Pin>`
    select sequence,digest from tessera_evidence where project_id=${command.projectId}
    and run_id=${command.runId} and owner_id=${command.actorId}`;

  // A damaged backup may have lost the pins as well as the bytes.
  if (!completePins(record, reports, pins)) {
    return "unavailable";
  }

  /** Convert an evidence availability failure into an unavailable status. */
  function markEvidenceUnavailable() {
    return Effect.succeed("unavailable" as const);
  }

  return yield* requireEvidence(command, []).pipe(
    Effect.as("available" as const),
    Effect.catchTag("EvidenceUnavailable", markEvidenceUnavailable),
  );
});

/** Identify the execution whose saved operations a reader returns. */
type ExecutionKey = Pick<
  Ticket,
  /** Specify the project that scopes the run. */
  | "projectId"
  /** Specify the run that contains the execution. */
  | "runId"
  /** Select one execution within the run. */
  | "executionId"
>;

/** Receive an adapter's own failure, known here only by its tag. */
type ReadFailure = {
  /** The tag names the kind of failure the adapter reported. */
  readonly _tag: string;
};

/** Read one execution's operations from an adapter's store. A failed read never means that none exist. */
type ReadOperations = (
  key: ExecutionKey,
) => Effect.Effect<readonly SavedOperation[], ReadFailure, SqlClient.SqlClient>;

/** Receive the native work of one attempt, known here only by the operations that it names. */
type EnrolledWork = {
  /** Receive what is saved about the units. */
  readonly record: {
    /** List the enrolled units. */
    readonly units: readonly {
      /** Identify the operation that started the unit. */
      readonly operationId: string;
    }[];
  };
};

/** Read the native work that an execution enrolled. A failed read never means that none exists. */
type ReadWork<Work extends EnrolledWork> = (
  key: ExecutionKey,
) => Effect.Effect<readonly Work[], ReadFailure, SqlClient.SqlClient>;

/** Supply one reader for each installed store, keyed by the adapter that owns it. */
type Readers = ReadonlyMap<string, ReadOperations>;

/** Treat an unnamed executor and an absent reader as the same restore mismatch. */
function adapterMismatch() {
  return new RestoreMismatch({
    reason: "adapter",
  });
}

/** Name the adapter whose store must hold the run's work. Only the legacy one predates bindings. */
function owningAdapter({ bindings }: Run["definition"]) {
  return bindings ? agentBinding(bindings)?.adapter : legacyAdapter;
}

/** Require the owner's reader, because without it submitted work would look as if it never started. */
const requireOwner = Effect.fn(function* (definition: Run["definition"], readers: Readers) {
  const owner = owningAdapter(definition);

  if (owner === undefined) {
    return yield* adapterMismatch();
  }

  if (!readers.has(owner)) {
    return yield* adapterMismatch();
  }

  return owner;
});

/** Read every supplied store in order, separating the owner's records from all others. */
const readStores = Effect.fn(function* (key: ExecutionKey, owner: string, readers: Readers) {
  const owned: SavedOperation[] = [];

  const foreign: SavedOperation[] = [];

  for (const [adapter, read] of readers) {
    const saved = yield* read(key);

    const records = adapter === owner ? owned : foreign;

    records.push(...saved);
  }

  return {
    owned,
    foreign,
  };
});

/** List each saved operation once, in the order read and whatever session it names. */
function savedOperationIds(saved: readonly SavedOperation[]): ReadonlySet<string> {
  /** Compare records by operation only. */
  function operationKey({ operationId }: SavedOperation) {
    return operationId;
  }

  return new Set(saved.map(operationKey));
}

/** Keep flags for sessions that only the owner identifies, and list every other operation once. */
function pairSessions(
  owned: readonly SavedOperation[],
  claims: ReadonlySet<string>,
  sessions: ReadonlyMap<string, Remote>,
) {
  /** Ignore empty identifiers even when a damaged copy contains a matching session. */
  function isKnownSession(id: string) {
    return id !== "" && sessions.has(id);
  }

  const submissions = new Map<string, boolean>();

  const unmatched: string[] = [];

  // A reservation or attachment may predate the workflow's next committed step.
  for (const { operationId, session, submitted } of owned) {
    if (session === null) {
      unmatched.push(operationId);
      continue;
    }

    // Either store could hold the real work, so a second claim outweighs a matching session.
    if (claims.has(operationId)) {
      unmatched.push(operationId);
      continue;
    }

    if (!isKnownSession(session)) {
      unmatched.push(operationId);
      continue;
    }

    submissions.set(session, submitted);
  }

  return {
    submissions,
    unmatchedOperations: [...new Set([...unmatched, ...claims])],
  };
}

/** List the operation of each enrolled unit, in the order of the attempts and of their units. */
function enrolledOperations(work: readonly EnrolledWork[]) {
  /** Name the operation that started one unit. */
  function operationOf({ operationId }: EnrolledWork["record"]["units"][number]) {
    return operationId;
  }

  /** List the operations of one attempt. */
  function operationsOf({ record }: EnrolledWork) {
    return record.units.map(operationOf);
  }

  return work.flatMap(operationsOf);
}

/** Put each operation that only the enrolled work names behind the present entries, once. */
function appendUnheldOperations(
  unmatched: readonly string[],
  owned: readonly SavedOperation[],
  work: readonly EnrolledWork[],
) {
  // The owner holds an operation even if its session is missing or another store claims it.
  const held = savedOperationIds(owned);

  const listed = new Set(unmatched);

  for (const operationId of enrolledOperations(work)) {
    if (!held.has(operationId)) {
      listed.add(operationId);
    }
  }

  return [...listed];
}

/** Match the restored sessions with the operations that every supplied store holds for the run. */
const readLedger = Effect.fn(function* (
  { ticket, definition }: Run,
  sessions: ReadonlyMap<string, Remote>,
  readers: Readers,
) {
  const owner = yield* requireOwner(definition, readers);

  const { owned, foreign } = yield* readStores(ticket, owner, readers);

  return {
    owned,
    ...pairSessions(owned, savedOperationIds(foreign), sessions),
  };
});

/** Reject inconsistent held copies before returning what they hold about the run and its work. */
const readCopy = Effect.fn(function* <Work extends EnrolledWork>(
  expected: RecoveryPoint,
  readers: Readers,
  readWork: ReadWork<Work>,
) {
  yield* requireDatabase("held");

  yield* checkSchema;

  yield* checkWorkflow(expected);

  const record = yield* readHeldGuided(expected.ticket);
  if (!matchesSnapshot(expected, record)) {
    return yield* new RestoreMismatch({
      reason: "snapshot",
    });
  }

  const { run } = record;

  const { sessions, reports } = yield* readSteps(run.ticket);

  const evidence = yield* checkEvidence(record, reports);

  const { owned, submissions, unmatchedOperations } = yield* readLedger(run, sessions, readers);

  const work = yield* readWork(run.ticket);

  return {
    run,
    evidence,
    sessions,
    submissions,
    work,
    unmatchedOperations: appendUnheldOperations(unmatchedOperations, owned, work),
  };
});

/** Receive a remote session status: located, running, completed, cancelled, failed, or unknown. */
type State =
  /** The observer located the remote session. */
  | "located"
  /** The observer reports that remote work is running. */
  | "running"
  /** The observer reports that remote work completed. */
  | "completed"
  /** The observer reports cancellation of the remote work. */
  | "cancelled"
  /** The observer reports that remote work failed. */
  | "failed"
  /** Inspection cannot establish the remote session's current state. */
  | "unknown";

/** Supply a read-only probe that determines session state from run, work, and submission details. */
type Observe = (
  run: Run,
  work: Remote,
  submitted: boolean,
) => Effect.Effect<State, unknown, SqlClient.SqlClient>;

/** Receive everything that one transaction read from the validated copy. */
type Copy = Effect.Success<ReturnType<typeof readCopy>>;

/** An absent submission flag or a failed observation says nothing about remote completion. */
function unknownSessionState() {
  return "unknown" as const;
}

/** Pair sessions with submission flags; use unknown states for missing flags or failed probes. */
const reconcile = Effect.fn(function* (copy: Copy, observe: Observe) {
  const sessions = [];

  for (const [session, work] of copy.sessions) {
    const submitted = copy.submissions.get(session);

    const state =
      submitted === undefined
        ? unknownSessionState()
        : yield* observe(copy.run, work, submitted).pipe(Effect.orElseSucceed(unknownSessionState));

    sessions.push({
      session,
      submitted: submitted ?? null,
      state,
    });
  }

  return sessions;
});

/**
 * Inspect an isolated copy. The host must authorize the run and supply read-only, binding-checked probes.
 * Supply a reader for every installed operation store: a store left out cannot reveal a conflicting claim.
 * The enrolled work holds what its host said before the copy was made. It proves no present state.
 */
export const inspectRestore = Effect.fn(function* <Work extends EnrolledWork>(
  input: RecoveryPoint,
  observe: Observe,
  readers: Readers,
  readWork: ReadWork<Work>,
) {
  const expected = yield* S.decodeUnknownEffect(point, strict)(input);

  const sql = yield* recoveryClient;

  const copy = yield* sql.withTransaction(readCopy(expected, readers, readWork));

  // Release journal locks before contacting the live service. No observation authorizes a retry.
  const sessions = yield* reconcile(copy, observe);

  const { evidence, work, unmatchedOperations } = copy;

  return {
    ticket: copy.run.ticket,
    dispatch: false as const,
    evidence,
    sessions,
    work,
    unmatchedOperations,
  };
});
