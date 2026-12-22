import { Effect, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { Change, cursor, type RunKey, Snapshot } from "../events/progress.ts";

/** Validate the stored run projection before returning it to a subscriber. */
const decodeSnapshot = S.decodeUnknownEffect(Snapshot);

/** Decode a complete page of journal changes before advancing the cursor. */
const decodePage = S.decodeUnknownEffect(S.Array(Change));

/** A sequence only orders versions of one run, so match the whole key before comparing it. */
function belongsTo(run: RunKey, view: Snapshot) {
  return view.projectId === run.projectId && view.runId === run.runId;
}

/** Keep a cached view only when it shows this run; a missing or foreign one counts as absent. */
function viewOf(run: RunKey, cached?: Snapshot) {
  if (!cached) {
    return undefined;
  }

  return belongsTo(run, cached) ? cached : undefined;
}

/** Read one projection atomically. Reuse a supplied immutable view only if it shows this run unchanged. */
export const progressHead = Effect.fn(function* (run: RunKey, cached?: Snapshot) {
  const sql = yield* SqlClient.SqlClient;

  const { projectId, runId } = run;

  // Drop a foreign view here so that neither the query nor the reuse below can see its sequence.
  const previous = viewOf(run, cached);

  const [row] = yield* sql<{
    /** Receive the current run version as the snapshot sequence number. */
    version: number;
    /** Receive execution IDs and statuses in ID order, or null for unchanged versions. */
    executions: unknown;
  }>`
    select version, case when version <> ${previous?.sequence ?? -1} then (
      select jsonb_agg(jsonb_build_object('executionId', execution_id, 'status', status)
                       order by execution_id)
      from tessera_executions e where e.project_id=r.project_id and e.run_id=r.run_id
    ) end as executions
    from tessera_runs r where project_id=${projectId} and run_id=${runId}`;

  if (!row) {
    return undefined;
  }

  /** Compare the cached snapshot of this run with the stored version. */
  function hasMatchingSnapshotVersion(stored: NonNullable<typeof row>) {
    return !!previous && stored.version === previous.sequence;
  }

  if (hasMatchingSnapshotVersion(row)) {
    return previous;
  }

  return yield* decodeSnapshot({
    schemaVersion: 1,
    projectId,
    runId,
    sequence: row.version,
    cursor: cursor(run, row.version),
    executions: row.executions,
  });
});

/** The run primary key bounds each range. Only project published facts with matching identities. */
export const progressPage = Effect.fn(function* (run: RunKey, after: number, through: number) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql`
    select 1 as "schemaVersion", j.project_id as "projectId", j.run_id as "runId",
      j.execution_id as "executionId", j.sequence, j.event->>'_tag' as kind
    from tessera_journal j join tessera_outbox o using(event_id)
    where j.project_id=${run.projectId} and j.run_id=${run.runId}
      and j.sequence > ${after} and j.sequence <= ${through}
      and j.event->>'schemaVersion'='1' and j.event->>'runId'=j.run_id
      and j.event->>'executionId'=j.execution_id and j.event->>'eventId'=j.event_id
      and j.event->>'sequence'=j.sequence::text
    order by j.sequence`;

  return yield* decodePage(rows);
});
