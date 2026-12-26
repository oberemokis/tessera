import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { Key } from "../core/guided.ts";
import { auditSourceRemoval, RequestConflict } from "./postgres-commands.ts";
import { refuseMissingSource } from "./postgres-issues.ts";

/** Say who asked for a removal, under which request key and why. */
type RemovalRequest = {
  /** Name who removes the text. */
  readonly actorId: string;

  /** Name the request key, so that a lost answer can be asked for again. */
  readonly requestId: string;

  /** Say why the text is removed. This free text is stored only beside the emptied record. */
  readonly reason: string;
};

/** Ask to remove the captured text of one execution. */
type SourceRemoval = typeof Key.Encoded & RemovalRequest;

/** Receive the record of a completed removal. */
type RemovedRow = RemovalRequest & {
  /** Receive the version of the removed content. */
  readonly contentVersion: string;

  /** Receive the digest of the removed bytes. */
  readonly sourceDigest: string;

  /** Receive the time of the removal in whole milliseconds since the epoch. */
  readonly removedAt: number;
};

/** Empty a text that is still stored, and tell whether there was one. */
const emptySource = Effect.fn(function* (removal: SourceRemoval) {
  const sql = yield* SqlClient.SqlClient;

  const { projectId, runId, executionId, actorId, requestId, reason } = removal;

  // The update locks the row. A removal that waited for another one matches nothing here.
  const emptied = yield* sql`
    update tessera_run_sources
    set source=null,removed_at=clock_timestamp(),removed_by=${actorId},
    removal_request=${requestId},removal_reason=${reason}
    where project_id=${projectId} and run_id=${runId} and execution_id=${executionId}
    and removed_at is null
    returning 1`;

  return emptied.length > 0;
});

/** Tell whether the stored removal is the requested one. */
function isSameRequest(stored: RemovalRequest, requested: RemovalRequest) {
  return (
    stored.actorId === requested.actorId &&
    stored.requestId === requested.requestId &&
    stored.reason === requested.reason
  );
}

/** Answer from the record of the removal, so that a repeat receives the first receipt. */
const loadReceipt = Effect.fn(function* (removal: SourceRemoval) {
  const sql = yield* SqlClient.SqlClient;

  const { projectId, runId, executionId } = removal;

  const [row] = yield* sql<RemovedRow>`
    select removed_by as "actorId",removal_request as "requestId",removal_reason as reason,
    content_version as "contentVersion",source_digest as "sourceDigest",
    floor(extract(epoch from removed_at)*1000)::float8 as "removedAt"
    from tessera_run_sources
    where project_id=${projectId} and run_id=${runId} and execution_id=${executionId}`;

  if (!row) {
    return yield* refuseMissingSource(removal);
  }

  if (!isSameRequest(row, removal)) {
    return yield* new RequestConflict();
  }

  const { contentVersion, sourceDigest, removedAt } = row;

  return {
    runId,
    executionId,
    contentVersion,
    sourceDigest,
    removedAt,
  };
});

/** Remove a text once and record it, then answer from what is stored. */
const removeOnce = Effect.fn(function* (removal: SourceRemoval) {
  const emptied = yield* emptySource(removal);

  if (emptied) {
    yield* auditSourceRemoval(removal);
  }

  return yield* loadReceipt(removal);
});

/**
 * Remove the captured text of one execution. The link to its issue, the version, the digest and the
 * audit stay. The caller must have checked the grant of the actor.
 *
 * The removal and its audit entry are one transaction, which joins the transaction of the caller. The
 * same actor, request key and reason receive the first receipt again. After a removal any other
 * request fails with `RequestConflict`. An execution without a source fails with `RunSourceRefused`.
 *
 * A backup made before the removal still holds the text.
 */
export const removeRunSource = Effect.fn(function* (removal: SourceRemoval) {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(removeOnce(removal));
});
