import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { SavedIssue } from "../memory/repository-issue.ts";
import { recordRunSource } from "./postgres-issues.ts";

/** Describe one execution that started from an issue. */
type SourcedExecution = {
  /** Name the project of the execution. */
  readonly projectId: string;

  /** Name who started the execution. */
  readonly actorId: string;

  /** End the identifiers of the run, the execution and the start request with this name. */
  readonly run: string;

  /** Hold the issue that the start captured. */
  readonly source: SavedIssue;
};

/** Store one running execution and the captured issue that it started from. */
export const insertSourcedExecution = Effect.fn(function* ({
  projectId,
  actorId,
  run,
  source,
}: SourcedExecution) {
  const sql = yield* SqlClient.SqlClient;

  const runId = `RUN-${run}`;

  const executionId = `EXEC-${run}`;

  yield* sql`insert into tessera_runs values(${projectId},${runId},1)`;

  yield* sql`insert into tessera_executions
    values(${projectId},${runId},${executionId},'running')`;

  yield* recordRunSource({
    projectId,
    runId,
    executionId,
    actorId,
    requestId: `REQUEST-${run}`,
    profile: "default",
    source,
  });
});
