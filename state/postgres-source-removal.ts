import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { Key } from "../core/guided.ts";
import { auditSourceRemoval, lockRequest, RequestConflict } from "./postgres-commands.ts";
import { missingSource, startedWithIssue } from "./postgres-issues.ts";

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

/** Receive what a removal keeps of the text. */
type RemovedContent = {
  /** Receive the version of the removed content. */
  readonly contentVersion: string;

  /** Receive the digest of the removed bytes. */
  readonly sourceDigest: string;

  /** Receive the time of the removal in whole milliseconds since the epoch. */
  readonly removedAt: number;
};

/** Receive the record of a completed removal. */
type RemovedRow = RemovalRequest & RemovedContent;

/** Refuse a request key with which the actor already removed the text of another execution. */
const refuseReusedKey = Effect.fn(function* (removal: SourceRemoval) {
  const sql = yield* SqlClient.SqlClient;

  const { projectId, runId, executionId, actorId, requestId } = removal;

  const others = yield* sql`
    select 1 from tessera_run_sources
    where project_id=${projectId} and removed_by=${actorId} and removal_request=${requestId}
    and (run_id<>${runId} or execution_id<>${executionId})
    limit 1`;

  if (others.length) {
    return yield* new RequestConflict();
  }
});

/** Empty a text that is still stored and tell what stays of it, or nothing if none was stored. */
const emptySource = Effect.fn(function* (removal: SourceRemoval) {
  const sql = yield* SqlClient.SqlClient;

  const { projectId, runId, executionId, actorId, requestId, reason } = removal;

  // The update locks the row. A removal that waited for another one matches nothing here.
  const [removed] = yield* sql<RemovedContent>`
    update tessera_run_sources
    set source=null,removed_at=clock_timestamp(),removed_by=${actorId},
    removal_request=${requestId},removal_reason=${reason}
    where project_id=${projectId} and run_id=${runId} and execution_id=${executionId}
    and removed_at is null
    returning content_version as "contentVersion",source_digest as "sourceDigest",
    floor(extract(epoch from removed_at)*1000)::float8 as "removedAt"`;

  return removed;
});

/** Tell whether the stored removal is the requested one. */
function isSameRequest(stored: RemovalRequest, requested: RemovalRequest) {
  return (
    stored.actorId === requested.actorId &&
    stored.requestId === requested.requestId &&
    stored.reason === requested.reason
  );
}

/**
 * Load what the first removal kept, but only for a repeat of the same request. Without a row the
 * record is lost if the start named an issue, and otherwise there was none to remove. A text that
 * arrived after the update counts as no row.
 */
const loadRemoved = Effect.fn(function* (removal: SourceRemoval, namedIssue: boolean) {
  const sql = yield* SqlClient.SqlClient;

  const { projectId, runId, executionId } = removal;

  const [row] = yield* sql<RemovedRow>`
    select removed_by as "actorId",removal_request as "requestId",removal_reason as reason,
    content_version as "contentVersion",source_digest as "sourceDigest",
    floor(extract(epoch from removed_at)*1000)::float8 as "removedAt"
    from tessera_run_sources
    where project_id=${projectId} and run_id=${runId} and execution_id=${executionId}
    and removed_at is not null`;

  if (!row) {
    return yield* missingSource(namedIssue);
  }

  if (!isSameRequest(row, removal)) {
    return yield* new RequestConflict();
  }

  return row;
});

/** Answer with what stays of the text, but not with who removed it or why. */
function receiptOf(
  { runId, executionId }: SourceRemoval,
  { contentVersion, sourceDigest, removedAt }: RemovedContent,
) {
  return {
    runId,
    executionId,
    contentVersion,
    sourceDigest,
    removedAt,
  };
}

/** Remove a text once, or find the first removal of the same request, and record which it was. */
const removeOnce = Effect.fn(function* (removal: SourceRemoval) {
  // Two executions can be asked for under one key at once, and their rows do not lock each other.
  yield* lockRequest(removal);

  yield* refuseReusedKey(removal);

  // Ask before the update. A start commits together with its record, so a record that is missing
  // after its start was visible is really lost.
  const namedIssue = yield* startedWithIssue(removal);

  const emptied = yield* emptySource(removal);

  const removed = emptied ?? (yield* loadRemoved(removal, namedIssue));

  yield* auditSourceRemoval(removal, emptied ? "write" : "replay");

  return receiptOf(removal, removed);
});

/**
 * Remove the captured text of one execution. The link to its issue, the version, the digest and the
 * audit stay. The caller must have checked the grant of the actor.
 *
 * A record that is present is emptied even if it is damaged. The receipt then holds the stored
 * version and digest, which the text did not have to match.
 *
 * The removal and its audit entry are one transaction, which joins the transaction of the caller.
 * The same actor, request key and reason receive the first receipt again, and the audit names the
 * repeat. After a removal any other request fails with `RequestConflict`, and so does a request key
 * with which the actor removed another text of the project. An execution without a row fails with
 * `RunSourceRefused`: `Absent` if the run is unknown or named no issue, and `Damaged` if it named
 * one, because its row is missing. `Absent` also covers a start that commits during the removal,
 * after its look for the text, and the same request can be repeated then. A failure leaves no audit
 * entry, so the caller records a refusal itself.
 *
 * A backup made before the removal still holds the text.
 */
export const removeRunSource = Effect.fn(function* (removal: SourceRemoval) {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(removeOnce(removal));
});
