import { Effect, Result } from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import type { Blocked } from "../core/guided.ts";
import { decodeReviewReceipt, type ReviewReceipt } from "../core/review-request.ts";
import { recoveryClient, requireDatabase } from "./restore-hold.ts";

/** Run one step in a transaction of its own. It is blocked inside a caller's transaction. */
type StoreStep<A> = Effect.Effect<
  A,
  /** The database fails, so nothing is known to be committed. */
  | SqlError
  /** The step runs inside a transaction or on a restored copy. */
  | Blocked,
  SqlClient.SqlClient
>;

/** Identify the command that a receipt belongs to. */
export type ReviewKey = {
  /** Identify the project of the command. */
  readonly projectId: string;

  /** Identify the actor of the command. */
  readonly actorId: string;

  /** Identify the command. */
  readonly requestId: string;

  /** Identify the run that the review belongs to. */
  readonly runId: string;
};

/** Receive one stored receipt together with its origin. */
export type StoredReview = {
  /** Receive the actor of the command. */
  readonly actorId: string;

  /** Receive the command. */
  readonly requestId: string;

  /** Receive the time at which the receipt was stored, in milliseconds since the Unix epoch. */
  readonly recordedAt: number;

  /** Receive what the call learned. */
  readonly receipt: ReviewReceipt;
};

/** Receive one row before its receipt is validated. */
type ReceiptRow = Omit<
  StoredReview,
  /** Replace the validated receipt. */
  "receipt"
> & {
  /** Receive the stored receipt before it is validated. */
  readonly receipt: unknown;
};

/** Commit a step on its own. A caller's transaction and a restored copy both block it. */
const commitStep = Effect.fn(function* <A, E>(step: Effect.Effect<A, E, SqlClient.SqlClient>) {
  const sql = yield* recoveryClient;

  return yield* sql.withTransaction(Effect.andThen(requireDatabase("live"), step));
});

/** Validate a receipt. Another shape, also one with an undeclared field, is a defect. */
function receiptFrom(value: unknown): Effect.Effect<ReviewReceipt> {
  const decoded = decodeReviewReceipt(value);

  if (Result.isFailure(decoded)) {
    // The decoding error prints the rejected value, which can hold the text of a review.
    return Effect.die(Error("A review receipt has another shape"));
  }

  return Effect.succeed(decoded.success);
}

/** Add one row. An earlier row of the same command stays. */
const insertReceipt = Effect.fn(function* (key: ReviewKey, receipt: ReviewReceipt) {
  const sql = yield* SqlClient.SqlClient;

  // The type allows undeclared fields, and one of them could carry the text into the row.
  const declared = yield* receiptFrom(receipt);

  const { projectId, actorId, requestId, runId } = key;

  yield* sql`insert into tessera_review_requests(project_id,actor_id,request_id,run_id,receipt)
    values(${projectId},${actorId},${requestId},${runId},${JSON.stringify(declared)}::jsonb)`;
});

/** Validate the receipt of one row and keep its origin. */
const storedReview = Effect.fn(function* (row: ReceiptRow) {
  const stored: StoredReview = {
    actorId: row.actorId,
    requestId: row.requestId,
    recordedAt: row.recordedAt,
    receipt: yield* receiptFrom(row.receipt),
  };

  return stored;
});

/** Read the rows of one run in the order in which they were added. */
const selectReceipts = Effect.fn(function* (projectId: string, runId: string) {
  const sql = yield* SqlClient.SqlClient;

  // Two rows can have the same time, so only the ID gives the order.
  const rows = yield* sql<ReceiptRow>`
    select actor_id as "actorId",request_id as "requestId",receipt,
      floor(extract(epoch from created_at)*1000)::float8 as "recordedAt"
    from tessera_review_requests
    where project_id=${projectId} and run_id=${runId}
    order by id`;

  return yield* Effect.forEach(rows, storedReview);
});

/**
 * Add the receipt of one call. An earlier receipt of the same command stays.
 * A receipt of another shape is a defect, and nothing is stored.
 * @param key Command that the receipt belongs to.
 * @param receipt What the call learned.
 */
export function recordReview(key: ReviewKey, receipt: ReviewReceipt): StoreStep<void> {
  return commitStep(insertReceipt(key, receipt));
}

/**
 * Read every receipt of one run.
 * @param projectId Project of the run.
 * @param runId Run whose reviews are read.
 * @returns The receipts, oldest first.
 */
export function readReviewReceipts(
  projectId: string,
  runId: string,
): StoreStep<readonly StoredReview[]> {
  return commitStep(selectReceipts(projectId, runId));
}
