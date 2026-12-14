import { Effect, Option, type Scope } from "effect";
import { SqlClient } from "effect/sql";
import { RuntimeFailure, type Target } from "./runtime.ts";

/** One dedicated session per operation. An unresolved reservation is never reclaimed. */
export const migrateOperations = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`create table if not exists tessera_opencode(
 operation_id text primary key, project_id text not null,run_id text not null,execution_id text not null,
 binding jsonb not null, session_id text unique, submitted boolean not null default false,
 check(not submitted or session_id is not null),
 foreign key(project_id,run_id,execution_id) references tessera_executions)`;

  // A lost permission reply must never authorize a second research call.
  yield* sql`alter table tessera_opencode add column if not exists read_grant text`;
});

export const uncertain = new RuntimeFailure({ reason: "UnknownOutcome" });

/** Guard resources remain live through the commit of a claim or its denial audit. */
export type SubmissionGuard = Effect.Effect<boolean, RuntimeFailure, Scope.Scope>;

/** The creation and submission fences must commit before their network calls. */
export function operations(sql: SqlClient.SqlClient) {
  const ensureCommitted = Effect.gen(function* () {
    const transaction = yield* Effect.serviceOption(sql.transactionService);
    if (Option.isSome(transaction)) return yield* uncertain;
  });

  function bind(
    target: Target,
    service: string,
    directory: string,
    model: { id: string; providerID: string },
    research?: { project: string; build: string; profile: string },
  ) {
    const key = target.operationId;
    const binding = JSON.stringify({ target, service, directory, model, research });

    const reserve = sql`insert into tessera_opencode(operation_id,project_id,run_id,execution_id,binding)
   values(${key},${target.projectId},${target.runId},${target.executionId},${binding}::jsonb)
   on conflict do nothing returning operation_id`;

    const lookup = Effect.gen(function* () {
      const [row] = yield* sql<{
        matches: boolean;
        session_id: string | null;
        submitted: boolean;
        read_grant: string | null;
      }>`
    select binding=${binding}::jsonb as matches,session_id,submitted,read_grant from tessera_opencode where operation_id=${key}`;
      if (!row) return undefined;
      if (!row.matches || !row.session_id) return yield* uncertain;

      return { session: row.session_id, submitted: row.submitted, grant: row.read_grant };
    }).pipe(Effect.mapError(() => uncertain));

    function attach(session: string) {
      return sql`update tessera_opencode set session_id=${session} where operation_id=${key}
    and binding=${binding}::jsonb and session_id is null returning operation_id`;
    }

    function claim(session: string) {
      return sql`update tessera_opencode set submitted=true where operation_id=${key}
    and binding=${binding}::jsonb and session_id=${session} and not submitted returning operation_id`;
    }

    function grant(session: string, call: string) {
      return sql`update tessera_opencode set read_grant=${call} where operation_id=${key}
    and binding=${binding}::jsonb and session_id=${session} and submitted and read_grant is null
    returning operation_id`;
    }

    return {
      lookup,
      reserve: once(reserve),
      attach: (id: string) => once(attach(id)),
      claim: (id: string, permit: SubmissionGuard) => authorizeAndClaim(claim(id), permit),
      grant: (id: string, call: string) => once(grant(id, call)),
    };
  }

  function authorizeAndClaim(
    statement: Effect.Effect<readonly unknown[], unknown>,
    permit: SubmissionGuard,
  ) {
    const claim = Effect.gen(function* () {
      if (!(yield* permit)) return false;

      yield* updateOne(statement);

      return true;
    });

    return Effect.gen(function* () {
      yield* ensureCommitted;

      // Enclose the transaction itself so a guard cannot unlock a writer before commit.
      const accepted = yield* Effect.scoped(sql.withTransaction(claim)).pipe(
        Effect.mapError(() => uncertain),
      );
      if (!accepted) return yield* new RuntimeFailure({ reason: "Denied" });
    });
  }

  function updateOne(statement: Effect.Effect<readonly unknown[], unknown>) {
    return Effect.gen(function* () {
      const rows = yield* statement.pipe(Effect.mapError(() => uncertain));
      if (rows.length !== 1) return yield* uncertain;
    });
  }

  function once(statement: Effect.Effect<readonly unknown[], unknown>) {
    return Effect.andThen(ensureCommitted, updateOne(statement));
  }

  return bind;
}
