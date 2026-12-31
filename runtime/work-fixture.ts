import type { SqlClient } from "effect/sql";
import type { Target } from "./runtime.ts";

/** The part of a target that names one attempt. */
type AttemptKey = Pick<
  Target,
  /** Identify the project of the run. */
  | "projectId"
  /** Identify the run of the execution. */
  | "runId"
  /** Identify the execution within the run. */
  | "executionId"
  /** Identify the attempt within the execution. */
  | "attemptId"
>;

/**
 * Take the lock behind which the work store changes the record of an attempt. Run it in a
 * transaction, whose end gives the lock back.
 * @param sql Connection that holds the lock.
 * @param attempt Names the attempt.
 * @returns The effect that waits until the lock is free and then takes it.
 */
export function lockAttempt(
  sql: SqlClient.SqlClient,
  { projectId, runId, executionId, attemptId }: AttemptKey,
) {
  const key = JSON.stringify(["tessera_work", projectId, runId, executionId, attemptId]);

  return sql`select pg_advisory_xact_lock(hashtextextended(${key},0))`;
}
