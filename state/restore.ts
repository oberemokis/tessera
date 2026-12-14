import { isDeepStrictEqual } from "node:util";
import { Data, Effect, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { Progress, Ticket, type Remote, type Run } from "../core/guided.ts";
import { requireEvidence } from "./postgres-artifacts.ts";
import { readHeldGuided } from "./postgres-guided.ts";
import { recoveryClient, requireDatabase } from "./restore-hold.ts";

const strict = { onExcessProperty: "error" } as const;
const point = S.Struct({
  ticket: Ticket,
  registration: S.String.check(S.isPattern(/^[a-f0-9]{64}$/u)),
  workflowId: S.String.check(S.isPattern(/\S/u)),
});

/** Independently retained launch identity, supplied by the authorized recovery host. */
export type RecoveryPoint = typeof point.Type;

class RestoreMismatch extends Data.TaggedError("RestoreMismatch")<{
  readonly reason: "schema" | "workflow" | "snapshot";
}> {}

const migrations = ["journal", "pending", "approvals", "artifacts", "client_commands"];

const checkSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ migration_id: number; name: string }>`
    select migration_id,name from tessera_migrations order by migration_id`;
  if (
    rows.length !== migrations.length ||
    rows.some((row, i) => row.migration_id !== i + 1 || row.name !== migrations[i])
  )
    return yield* new RestoreMismatch({ reason: "schema" });

  // DBOS 5.7.0 will skip unknown newer versions. Inspection must reject them.
  const versions = yield* sql<{ version: string }>`select version::text from dbos.dbos_migrations`;
  if (versions.length !== 1 || versions[0]?.version !== "136")
    return yield* new RestoreMismatch({ reason: "schema" });
});

const checkWorkflow = Effect.fn(function* ({ ticket, workflowId }: RecoveryPoint) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ inputs: string }>`
    select i.inputs from dbos.workflow_status s join dbos.workflow_input i using(workflow_uuid)
    where workflow_uuid=${workflowId} and (s.inputs is null or s.inputs=i.inputs)
    and name='tessera-guided-v1' and application_version='v1' and serialization='js_superjson'`;
  if (!row) return yield* new RestoreMismatch({ reason: "workflow" });

  // Match the plain v1 invocation envelope without deserializing engine objects.
  const input: unknown = yield* Effect.try({
    try: () => JSON.parse(row.inputs),
    catch: () => new RestoreMismatch({ reason: "workflow" }),
  });
  if (!isDeepStrictEqual(input, { json: [ticket], __dbos_serializer: "superjson" }))
    return yield* new RestoreMismatch({ reason: "workflow" });
});

type RecordSet = Effect.Success<ReturnType<typeof readHeldGuided>>;

function matchesSnapshot({ ticket, registration }: RecoveryPoint, { run, events }: RecordSet) {
  const { command } = run.definition;
  const request = events.find((event) => event._tag === "ApprovalRequested");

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
function requiresReport(progress: Progress) {
  if (progress._tag === "open") return progress.attempt > 1;
  if (progress._tag === "failed")
    return progress.reason === "inconclusive" || progress.reason === "exhausted";

  return progress._tag === "succeeded";
}

const readSteps = Effect.fn(function* ({ projectId, runId, cursor }: Ticket) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ cursor: number; progress: unknown; report: string | null }>`
    select cursor,progress,report from tessera_guided_steps
    where project_id=${projectId} and run_id=${runId} order by cursor`;
  if (rows.length !== cursor || rows.some((row, i) => row.cursor !== i + 1))
    return yield* new RestoreMismatch({ reason: "snapshot" });

  const sessions = new Map<string, Remote>();
  const reports = [];

  for (const row of rows) {
    const progress = yield* S.decodeUnknownEffect(Progress, strict)(row.progress);

    if ("session" in progress) sessions.set(progress.session, progress);
    if (row.report !== null || requiresReport(progress)) reports.push(row.report);
  }

  return { sessions, reports };
});

type Pin = { sequence: number; digest: string };
type Reports = readonly (string | null)[];

function completePins({ run, events }: RecordSet, reports: Reports, pins: readonly Pin[]) {
  const { inputEvidence } = run.definition;
  const request = events.find((event) => event._tag === "ApprovalRequested");
  if (
    inputEvidence &&
    !pins.some((pin) => pin.sequence === request?.sequence && pin.digest === inputEvidence)
  )
    return false;

  const success = events.find((event) => event._tag === "ExecutionSucceeded");
  if (run.progress._tag === "succeeded") {
    if (success?.evidence !== run.progress.evidence || !reports.includes(success.evidence))
      return false;
    if (!pins.some((pin) => pin.sequence === success.sequence && pin.digest === success.evidence))
      return false;
  } else if (success) return false;

  const pinned = new Set(pins.map((pin) => pin.digest));

  return reports.every((digest) => digest !== null && pinned.has(digest));
}

const checkEvidence = Effect.fn(function* (record: RecordSet, reports: Reports) {
  const { command } = record.run.definition;
  const sql = yield* SqlClient.SqlClient;
  const pins = yield* sql<Pin>`
    select sequence,digest from tessera_evidence where project_id=${command.projectId}
    and run_id=${command.runId} and owner_id=${command.actorId}`;

  // A damaged backup may have lost the pins as well as the bytes.
  if (!completePins(record, reports, pins)) return "unavailable";

  return yield* requireEvidence(command, []).pipe(
    Effect.as("available" as const),
    Effect.catchTag("EvidenceUnavailable", () => Effect.succeed("unavailable" as const)),
  );
});

const readSubmissions = Effect.fn(function* (
  ticket: Ticket,
  sessions: ReadonlyMap<string, Remote>,
) {
  const sql = yield* SqlClient.SqlClient;
  const { projectId, runId, executionId } = ticket;
  const rows = yield* sql<{ operation_id: string; session_id: string | null; submitted: boolean }>`
    select operation_id,session_id,submitted from tessera_opencode where project_id=${projectId}
    and run_id=${runId} and execution_id=${executionId} order by operation_id`;
  const submissions = new Map<string, boolean>();
  const unmatchedOperations = [];

  // A reservation or attachment may predate the workflow's next committed step.
  for (const row of rows) {
    if (row.session_id && sessions.has(row.session_id))
      submissions.set(row.session_id, row.submitted);
    else unmatchedOperations.push(row.operation_id);
  }

  return { submissions, unmatchedOperations };
});

const readCopy = Effect.fn(function* (expected: RecoveryPoint) {
  yield* requireDatabase("held");
  yield* checkSchema;
  yield* checkWorkflow(expected);

  const record = yield* readHeldGuided(expected.ticket);
  if (!matchesSnapshot(expected, record)) return yield* new RestoreMismatch({ reason: "snapshot" });

  const { run } = record;
  const { sessions, reports } = yield* readSteps(run.ticket);
  const evidence = yield* checkEvidence(record, reports);
  const ledger = yield* readSubmissions(run.ticket, sessions);

  return { run, evidence, sessions, ...ledger };
});

type State = "located" | "running" | "completed" | "cancelled" | "failed" | "unknown";
type Observe = (
  run: Run,
  work: Remote,
  submitted: boolean,
) => Effect.Effect<State, unknown, SqlClient.SqlClient>;

type Copy = Effect.Success<ReturnType<typeof readCopy>>;

const reconcile = Effect.fn(function* (copy: Copy, observe: Observe) {
  const sessions = [];

  for (const [session, work] of copy.sessions) {
    const submitted = copy.submissions.get(session);
    const state =
      submitted === undefined
        ? "unknown"
        : yield* observe(copy.run, work, submitted).pipe(
            Effect.orElseSucceed(() => "unknown" as const),
          );

    sessions.push({ session, submitted: submitted ?? null, state });
  }

  return sessions;
});

/** Inspect an isolated copy. The host must authorize the run and supply read-only, binding-checked probes. */
export const inspectRestore = Effect.fn(function* (input: RecoveryPoint, observe: Observe) {
  const expected = yield* S.decodeUnknownEffect(point, strict)(input);
  const sql = yield* recoveryClient;
  const copy = yield* sql.withTransaction(readCopy(expected));

  // Release journal locks before contacting the live service. No observation authorizes a retry.
  const sessions = yield* reconcile(copy, observe);
  const { evidence, unmatchedOperations } = copy;

  return {
    ticket: copy.run.ticket,
    dispatch: false as const,
    evidence,
    sessions,
    unmatchedOperations,
  };
});
