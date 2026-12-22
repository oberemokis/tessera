import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { Blocked } from "../core/guided.ts";

/** Neither the hold nor a live service probe may be nested inside a caller's transaction. */
export const recoveryClient = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) {
    return yield* new Blocked({
      reason: "Uncertain",
    });
  }

  return sql;
});

/** Seal an isolated restore before opening clients. The marker must commit independently. */
export const holdRestore = Effect.gen(function* () {
  const sql = yield* recoveryClient;

  yield* sql`create table if not exists public.tessera_restore_hold ()`;
});

/** A held copy is for inspection only. Never let a restored cursor enter normal execution. */
export const requireDatabase = Effect.fn(function* (
  mode:
    /** Live mode requires confirmation that no restore hold marker exists. */
    | "live"
    /** Held mode requires confirmation that the restore hold marker exists. */
    | "held",
) {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* sql<{
    /** The database reports whether the restore hold marker table exists. */
    held: boolean;
  }>`
    select to_regclass('public.tessera_restore_hold') is not null as held`;

  if (row?.held !== (mode === "held")) {
    return yield* new Blocked({
      reason: "Uncertain",
    });
  }
});
