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

export const uncertain = new RuntimeFailure({
  reason: "UnknownOutcome",
});

/** A failed lookup, mutation or commit cannot prove which network actions are safe. */
function unknownOperationOutcome() {
  return uncertain;
}

/** Guard resources remain live through the commit of a claim or its denial audit. */
export type SubmissionGuard = Effect.Effect<boolean, RuntimeFailure, Scope.Scope>;

/** The creation and submission fences must commit before their network calls. */
export function operations(sql: SqlClient.SqlClient) {
  /** Fail with an unknown outcome if a database transaction already exists. */
  const ensureCommitted = Effect.gen(function* () {
    const transaction = yield* Effect.serviceOption(sql.transactionService);
    if (Option.isSome(transaction)) {
      return yield* uncertain;
    }
  });

  /** Bind lookup, reservation, session attachment, submission, and read grants to one operation's configuration. */
  function bind(
    target: Target,
    service: string,
    directory: string,
    model: {
      /** Identify the model for this operation binding. */
      id: string;
      /** Identify the provider of the selected model. */
      providerID: string;
    },
    research?: {
      /** Specify the project for this operation's optional research. */
      project: string;
      /** Identify the build associated with the research project. */
      build: string;
      /** Specify the research profile for this operation. */
      profile: string;
    },
  ) {
    const key = target.operationId;

    const binding = JSON.stringify({
      target,
      service,
      directory,
      model,
      research,
    });

    const reserve = sql`insert into tessera_opencode(operation_id,project_id,run_id,execution_id,binding)
   values(${key},${target.projectId},${target.runId},${target.executionId},${binding}::jsonb)
   on conflict do nothing returning operation_id`;

    /** Read this binding without exposing a mismatched or unassigned session. */
    function lookupSession() {
      return Effect.gen(
        /** Return matching session details or nothing for absent operations; report inconsistencies as unknown outcomes. */
        function* loadBoundSession() {
          const [row] = yield* sql<{
            /** Indicate whether the stored binding matches the requested operation configuration. */
            matches: boolean;

            /** The operation record supplies a session identifier or null. */
            session_id:
              /** A string identifies the session attached to this operation. */
              | string
              /** Null means the operation has no attached session. */
              | null;

            /** The flag indicates whether a submission claim exists for this operation. */
            submitted: boolean;

            /** The operation records the granted read call's key or null. */
            read_grant:
              /** A string identifies the call holding the operation's read grant. */
              | string
              /** Null means no call holds this operation's read grant. */
              | null;
          }>`
    select binding=${binding}::jsonb as matches,session_id,submitted,read_grant from tessera_opencode where operation_id=${key}`;
          if (!row) {
            return undefined;
          }

          const session = row.session_id;

          if (!row.matches) {
            return yield* uncertain;
          }

          if (!session) {
            return yield* uncertain;
          }

          return {
            session,
            submitted: row.submitted,
            grant: row.read_grant,
          };
        },
      ).pipe(Effect.mapError(unknownOperationOutcome));
    }

    /** Attach a session only to a matching operation that lacks one. */
    function attach(session: string) {
      return sql`update tessera_opencode set session_id=${session} where operation_id=${key}
    and binding=${binding}::jsonb and session_id is null returning operation_id`;
    }

    /** Claim submission only when the binding and session match and no prior claim exists. */
    function claim(session: string) {
      return sql`update tessera_opencode set submitted=true where operation_id=${key}
    and binding=${binding}::jsonb and session_id=${session} and not submitted returning operation_id`;
    }

    /** Record the first read grant for a matching submitted operation and session. */
    function grant(session: string, call: string) {
      return sql`update tessera_opencode set read_grant=${call} where operation_id=${key}
    and binding=${binding}::jsonb and session_id=${session} and submitted and read_grant is null
    returning operation_id`;
    }

    return {
      lookup: lookupSession(),
      reserve: once(reserve),

      /** Attach exactly one session outside existing transactions or report an unknown outcome. */
      attach: (id: string) => once(attach(id)),

      /** Check permission and claim submission for the specified session in one transaction. */
      claim: (id: string, permit: SubmissionGuard) => authorizeAndClaim(claim(id), permit),

      /** Record one read grant outside existing transactions or report an unknown outcome. */
      grant: (id: string, call: string) => once(grant(id, call)),
    };
  }

  /** Keep the permission guard active through commit and distinguish denial from unknown outcomes. */
  function authorizeAndClaim(
    statement: Effect.Effect<readonly unknown[], unknown>,
    permit: SubmissionGuard,
  ) {
    /** Return false on denial or true after claiming exactly one submission. */
    const claim = Effect.gen(function* () {
      // Failing inside the transaction would roll back the guard’s denial audit.
      if (!(yield* permit)) {
        return false;
      }

      yield* updateOne(statement);

      return true;
    });

    /** Reject existing transactions and report denial only after the claim transaction commits. */
    return Effect.gen(function* () {
      yield* ensureCommitted;

      // Enclose the transaction itself so a guard cannot unlock a writer before commit.
      const accepted = yield* Effect.scoped(sql.withTransaction(claim)).pipe(
        Effect.mapError(unknownOperationOutcome),
      );
      if (!accepted) {
        return yield* new RuntimeFailure({
          reason: "Denied",
        });
      }
    });
  }

  /**
   * Require a single affected operation.
   * @param statement - Update returning one row per affected operation.
   * @returns An effect failing with an unknown outcome on SQL errors or a non-unit row count.
   */
  function updateOne(statement: Effect.Effect<readonly unknown[], unknown>) {
    /** Report an unknown outcome for statement failures or row counts other than one. */
    return Effect.gen(function* () {
      const rows = yield* statement.pipe(Effect.mapError(unknownOperationOutcome));
      if (rows.length !== 1) {
        return yield* uncertain;
      }
    });
  }

  /**
   * Apply one committed operation outside a caller transaction.
   * @param statement - Update whose returned rows identify the affected operations.
   * @returns An effect rejecting an existing transaction, a failed statement or a row count other than one.
   */
  function once(statement: Effect.Effect<readonly unknown[], unknown>) {
    return Effect.andThen(ensureCommitted, updateOne(statement));
  }

  return bind;
}
