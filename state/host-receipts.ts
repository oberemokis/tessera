import { Effect, Result } from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import type { Blocked } from "../core/guided.ts";
import { recoveryClient, requireDatabase } from "./restore-hold.ts";

/** Run one step in a transaction of its own. It is blocked inside a caller's transaction. */
export type StoreStep<A> = Effect.Effect<
  A,
  /** The database fails, so nothing is known to be committed. */
  | SqlError
  /** The step runs inside a transaction or on a restored copy. */
  | Blocked,
  SqlClient.SqlClient
>;

/** Identify the command that a receipt belongs to. */
export type ReceiptKey = {
  /** Identify the project of the command. */
  readonly projectId: string;

  /** Identify the actor of the command. */
  readonly actorId: string;

  /** Identify the command. */
  readonly requestId: string;

  /** Identify the run that the write belongs to. */
  readonly runId: string;
};

/** Receive one stored receipt together with its origin. */
export type StoredReceipt<A> = {
  /** Receive the actor of the command. */
  readonly actorId: string;

  /** Receive the command. */
  readonly requestId: string;

  /** Receive the time at which the receipt was stored, in milliseconds since the Unix epoch. */
  readonly recordedAt: number;

  /** Receive what the call learned. */
  readonly receipt: A;
};

/** Name a table of receipts. Every one has the same columns. */
export type ReceiptTable =
  /** The table holds the receipts of review requests. */
  | "tessera_review_requests"
  /** The table holds the receipts of comments on issues and changes. */
  | "tessera_feedback_receipts";

/** Add and read the receipts of one table. */
export type ReceiptLog<A> = {
  /** Add the receipt of one call. An earlier receipt of the same command stays. */
  readonly record: (key: ReceiptKey, receipt: A) => StoreStep<void>;

  /** Read every receipt of one run, oldest first. */
  readonly read: (projectId: string, runId: string) => StoreStep<readonly StoredReceipt<A>[]>;
};

/** Commit a step on its own. A caller's transaction and a restored copy both block it. */
export const commitStep = Effect.fn(function* <A, E>(
  step: Effect.Effect<A, E, SqlClient.SqlClient>,
) {
  const sql = yield* recoveryClient;

  return yield* sql.withTransaction(Effect.andThen(requireDatabase("live"), step));
});

/**
 * Bind one table and its strict decoder. A receipt of another shape is a defect in both directions,
 * and nothing is stored.
 * @param table Table of the receipts, which is a constant of the caller.
 * @param decode Decoder that refuses an undeclared field.
 * @param defect Text of the defect. It must not contain a value of the receipt.
 * @returns The functions that add and read the receipts.
 */
export function receiptLog<A>(
  table: ReceiptTable,
  decode: (value: unknown) => Result.Result<A, unknown>,
  defect: string,
): ReceiptLog<A> {
  /** Validate a receipt. Another shape, also one with an undeclared field, is a defect. */
  function receiptFrom(value: unknown): Effect.Effect<A> {
    const decoded = decode(value);

    if (Result.isFailure(decoded)) {
      // The decoding error prints the rejected value, which can hold the text of the write.
      return Effect.die(Error(defect));
    }

    return Effect.succeed(decoded.success);
  }

  /** Add one row. An earlier row of the same command stays. */
  const insertReceipt = Effect.fn(function* (key: ReceiptKey, receipt: A) {
    const sql = yield* SqlClient.SqlClient;

    // The type allows undeclared fields, and one of them could carry the text into the row.
    const declared = yield* receiptFrom(receipt);

    const { projectId, actorId, requestId, runId } = key;

    yield* sql`insert into ${sql(table)}(project_id,actor_id,request_id,run_id,receipt)
      values(${projectId},${actorId},${requestId},${runId},${JSON.stringify(declared)}::jsonb)`;
  });

  /** Validate the receipt of one row and keep its origin. */
  const storedReceipt = Effect.fn(function* (row: StoredReceipt<unknown>) {
    const stored: StoredReceipt<A> = {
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
    const rows = yield* sql<StoredReceipt<unknown>>`
      select actor_id as "actorId",request_id as "requestId",receipt,
        floor(extract(epoch from created_at)*1000)::float8 as "recordedAt"
      from ${sql(table)}
      where project_id=${projectId} and run_id=${runId}
      order by id`;

    return yield* Effect.forEach(rows, storedReceipt);
  });

  /** Add one receipt in a transaction of its own. */
  function record(key: ReceiptKey, receipt: A): StoreStep<void> {
    return commitStep(insertReceipt(key, receipt));
  }

  /** Read the receipts of one run in a transaction of its own. */
  function read(projectId: string, runId: string): StoreStep<readonly StoredReceipt<A>[]> {
    return commitStep(selectReceipts(projectId, runId));
  }

  return {
    record,
    read,
  };
}
