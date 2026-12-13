import { Effect, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { Change, cursor, type RunKey, Snapshot } from "../events/progress.ts";

const decodeSnapshot = S.decodeUnknownEffect(Snapshot);
const decodePage = S.decodeUnknownEffect(S.Array(Change));

/** Read the version and its projection in one statement. Idle probes reuse the immutable view. */
export const progressHead = Effect.fn(function* (run: RunKey, previous?: Snapshot) {
  const sql = yield* SqlClient.SqlClient;
  const { projectId, runId } = run;
  const [row] = yield* sql<{ version: number; executions: unknown }>`
    select version, case when version <> ${previous?.sequence ?? -1} then (
      select jsonb_agg(jsonb_build_object('executionId', execution_id, 'status', status)
                       order by execution_id)
      from tessera_executions e where e.project_id=r.project_id and e.run_id=r.run_id
    ) end as executions
    from tessera_runs r where project_id=${projectId} and run_id=${runId}`;

  if (!row) return undefined;
  if (previous && row.version === previous.sequence) return previous;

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
