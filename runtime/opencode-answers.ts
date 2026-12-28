import { Effect } from "effect";
import type { SqlClient } from "effect/sql";
import type { AnsweredCall } from "./opencode-restrictions.ts";
import { ensureCommitted, unknownOperationOutcome } from "./operations.ts";

/** Receive the columns that identify one answered call. */
type AnswerRow = {
  /** Receive the message that holds the call. */
  readonly message_id: string;

  /** Receive the call within the message. */
  readonly call_id: string;
};

/** Translate a row into the form that the call rules compare. */
function answeredCall(row: AnswerRow): AnsweredCall {
  return {
    messageID: row.message_id,
    callID: row.call_id,
  };
}

/** Translate all rows in their order. */
function answeredCalls(rows: readonly AnswerRow[]): readonly AnsweredCall[] {
  return rows.map(answeredCall);
}

/**
 * Keep the calls of restricted stages that Tessera permitted. Without such a record, a completed
 * read could also be one that another client permitted.
 * @param sql Client of the database that holds the operations.
 * @returns The two statements on the table. Each failure leaves its outcome unknown.
 */
export function openCodeAnswers(sql: SqlClient.SqlClient) {
  /**
   * Record one call after the service accepted its permission. A row written earlier would also
   * stand if another client answered first. Repeating a record changes nothing. It refuses an open
   * transaction, because a rollback would erase an answer that was sent.
   */
  function record(operationId: string, session: string, { messageID, callID }: AnsweredCall) {
    const insert = sql`insert into tessera_opencode_answers(
      operation_id,session_id,message_id,call_id)
      values(${operationId},${session},${messageID},${callID})
      on conflict do nothing`;

    return Effect.andThen(ensureCommitted(sql), insert).pipe(
      Effect.asVoid,
      Effect.mapError(unknownOperationOutcome),
    );
  }

  /** Read the recorded calls of one operation in one session. */
  function answered(operationId: string, session: string) {
    return sql<AnswerRow>`select message_id,call_id from tessera_opencode_answers
      where operation_id=${operationId} and session_id=${session}
      order by message_id,call_id`.pipe(
      Effect.map(answeredCalls),
      Effect.mapError(unknownOperationOutcome),
    );
  }

  return {
    record,
    answered,
  };
}
