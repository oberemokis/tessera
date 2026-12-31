import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { legacyAdapter, type SavedOperation } from "../core/binding.ts";
import type { ExecutionKey, OperationStore } from "./adapters.ts";
import { RuntimeFailure, type SubmissionGuard, type Target } from "./runtime.ts";

export type { SubmissionGuard } from "./runtime.ts";

/** Create the table for the native work of stage attempts. Repeating it keeps the rows. */
function* createWorkTable() {
  const sql = yield* SqlClient.SqlClient;

  // No reference to tessera_opencode, because a worker of Orca has no OpenCode session.
  yield* sql`create table if not exists tessera_work(
 key text primary key, position bigint generated always as identity,
 project_id text not null,run_id text not null,execution_id text not null,
 attempt_id text not null,operation_id text not null,kind text not null,needs text not null,
 native jsonb not null, report jsonb, conflict jsonb, cancelled boolean not null default false,
 check(conflict is null or report is not null),
 foreign key(project_id,run_id,execution_id) references tessera_executions)`;

  yield* sql`create index if not exists tessera_work_execution
 on tessera_work(project_id,run_id,execution_id,position)`;
}

/** Create the table for the calls that Tessera permitted. Repeating it keeps the rows. */
function* createAnswerTable() {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`create table if not exists tessera_opencode_answers(
 operation_id text not null references tessera_opencode, session_id text not null,
 message_id text not null, call_id text not null,
 primary key(operation_id, session_id, message_id, call_id))`;
}

/**
 * Create or extend the tables of OpenCode.
 * One dedicated session per operation. An unresolved reservation is never reclaimed.
 */
export const migrateOperations = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`create table if not exists tessera_opencode(
 operation_id text primary key, project_id text not null,run_id text not null,execution_id text not null,
 binding jsonb not null, session_id text unique, submitted boolean not null default false,
 check(not submitted or session_id is not null),
 foreign key(project_id,run_id,execution_id) references tessera_executions)`;

  // A lost permission reply must never authorize a second research call.
  yield* sql`alter table tessera_opencode add column if not exists read_grant text`;

  yield* createAnswerTable();

  yield* createWorkTable();
});

export const uncertain = new RuntimeFailure({
  reason: "UnknownOutcome",
});

/**
 * Report that another process or version answers at the address of the service. The stop of a
 * restricted stage must recognize this one failure, because it goes on after any other lost read.
 * Every other caller gets an unknown outcome without details.
 */
export const otherProcess = new RuntimeFailure({
  reason: "UnknownOutcome",
});

/** A failed lookup, mutation or commit cannot prove which network actions are safe. */
export function unknownOperationOutcome() {
  return uncertain;
}

/** The answer to a request, or the fact that there is none. */
export type Answer<Value> =
  /** The request was answered with this value. */
  | Value
  /** No answer arrived. A request that was sent may have had its effect all the same. */
  | "lost";

/**
 * Go on without the answer of a failed request, unless the failure is a denial.
 * @param failure Failure of one request.
 * @returns The lost answer. A denial stays a failure, because it ends the whole call.
 */
export function keepDenial(failure: RuntimeFailure): Effect.Effect<"lost", RuntimeFailure> {
  return failure.reason === "Denied" ? Effect.fail(failure) : Effect.succeed("lost");
}

/** Hold what ties the only prompt of an operation to its session. */
type SavedSubmission = {
  /** Identify the session that is attached to the operation. */
  readonly session: string;

  /** Tell whether the prompt was claimed. */
  readonly submitted: boolean;
};

/**
 * Tell whether an operation has claimed its only prompt for exactly this session.
 * @param saved Saved operation, if there is one.
 * @param session Session that the caller names.
 * @returns True only for a submitted operation of the same session.
 */
export function isSubmittedTo<Saved extends SavedSubmission>(
  saved:
    /** The operation has a session. */
    | Saved
    /** No such operation is saved. */
    | undefined,
  session: string,
): saved is Saved {
  return saved !== undefined && saved.submitted && saved.session === session;
}

/**
 * Refuse to run inside a transaction of the caller, because the caller could still roll it back.
 * @param sql Client whose open transaction is looked up.
 * @returns An effect that fails with an unknown outcome if a transaction is open.
 */
export function ensureCommitted(sql: SqlClient.SqlClient) {
  return Effect.gen(
    /** Look for a transaction without starting one. */
    function* refuseOpenTransaction() {
      const transaction = yield* Effect.serviceOption(sql.transactionService);

      if (Option.isSome(transaction)) {
        return yield* uncertain;
      }
    },
  );
}

/** Report a missing or outdated table without exposing the database error. */
function unavailableStore() {
  return new RuntimeFailure({
    reason: "Unavailable",
  });
}

/** Confirm that the installed tables have the expected columns without reading any row. */
const checkColumns = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // All were added outside the numbered journal migrations, so their history cannot prove them.
  yield* sql`select read_grant from public.tessera_opencode limit 0`;

  yield* sql`select operation_id,session_id,message_id,call_id
 from public.tessera_opencode_answers limit 0`;

  yield* sql`select key,position,project_id,run_id,execution_id,attempt_id,operation_id,kind,needs,
 native,report,conflict,cancelled from public.tessera_work limit 0`;
}).pipe(Effect.mapError(unavailableStore));

/** Receive the ledger columns that identify one operation and its external session. */
type OperationRow = {
  /** The row's primary key identifies the operation. */
  readonly operation_id: string;

  /** The ledger supplies the attached session or null. */
  readonly session_id:
    /** A string identifies the session attached to this operation. */
    | string
    /** Null means the operation has no attached session. */
    | null;

  /** The flag indicates whether a submission claim exists for this operation. */
  readonly submitted: boolean;
};

/** Translate a ledger row into the form shared by every operation store. */
function savedOperation(row: OperationRow): SavedOperation {
  return {
    operationId: row.operation_id,
    session: row.session_id,
    submitted: row.submitted,
  };
}

/** Read one execution's reservations in operation order, whether or not a session was attached. */
function readOperations({ projectId, runId, executionId }: ExecutionKey) {
  return Effect.gen(
    /** Select by execution so that an operation missing from the cursor still appears. */
    function* loadExecutionOperations() {
      const sql = yield* SqlClient.SqlClient;

      const rows = yield* sql<OperationRow>`
    select operation_id,session_id,submitted from tessera_opencode where project_id=${projectId}
    and run_id=${runId} and execution_id=${executionId} order by operation_id`;

      return rows.map(savedOperation);
    },
  ).pipe(Effect.mapError(unknownOperationOutcome));
}

/** Expose the OpenCode ledger to installation and recovery without its binding format. */
export const openCodeStore: OperationStore = {
  adapter: legacyAdapter,
  tables: ["tessera_opencode", "tessera_opencode_answers", "tessera_work"],
  migrate: migrateOperations,
  check: checkColumns,
  read: readOperations,
};

/** The creation and submission fences must commit before their network calls. */
export function operations(sql: SqlClient.SqlClient) {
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

      /** Check permission and record the only read grant of the operation in one transaction. */
      grant: (id: string, call: string, permit: SubmissionGuard = Effect.succeed(true)) =>
        authorizeAndClaim(grant(id, call), permit),
    };
  }

  /**
   * Record one submission or read grant together with its permission.
   * The guard stays active through commit. A denial keeps its audit entry, and any other failure
   * rolls back both and leaves the outcome unknown.
   */
  function authorizeAndClaim(
    statement: Effect.Effect<readonly unknown[], unknown>,
    permit: SubmissionGuard,
  ) {
    /** Return false on denial or true after the statement has changed exactly one operation. */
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
      yield* ensureCommitted(sql);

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
    return Effect.andThen(ensureCommitted(sql), updateOne(statement));
  }

  return bind;
}
