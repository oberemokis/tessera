import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { SavedOperation } from "../core/binding.ts";
import type { ExecutionKey, OperationStore } from "./adapters.ts";
import type { ChildIdentity, ChildSpec } from "./claude-process.ts";
import { ensureCommitted, uncertain, unknownOperationOutcome } from "./operations.ts";
import { RuntimeFailure, type SubmissionGuard, type Target } from "./runtime.ts";

/** Create the table of the adapter. Repeating it keeps the rows. */
const createTable = Effect.gen(
  /** Let the database refuse a state that no submission can have. */
  function* createClaudeTable() {
    const sql = yield* SqlClient.SqlClient;

    // The prompt and the answer are private, so the table has no column for either.
    yield* sql`create table if not exists tessera_claude(
 operation_id text primary key, project_id text not null,run_id text not null,execution_id text not null,
 binding jsonb not null, session_id uuid not null unique, submitted boolean not null default false,
 pid integer, pid_started text, stopping boolean not null default false,
 check((pid is null) = (pid_started is null)),
 check(pid is null or submitted),
 check(not stopping or submitted),
 foreign key(project_id,run_id,execution_id) references tessera_executions)`;
  },
);

/** Report a missing or outdated table without the database error. */
function unavailableStore() {
  return new RuntimeFailure({
    reason: "Unavailable",
  });
}

/** Confirm that the installed table has every column, without reading a row. */
const checkColumns = Effect.gen(
  /** Name each column, because an older table can lack one. */
  function* selectColumns() {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`select operation_id,project_id,run_id,execution_id,binding,session_id,submitted,
 pid,pid_started,stopping from public.tessera_claude limit 0`;
  },
).pipe(Effect.mapError(unavailableStore));

/** Receive the columns that every operation store shows. */
type ListedRow = {
  /** Receive the ID of the operation, which is the primary key. */
  readonly operation_id: string;

  /** Receive the UUID of the session. A row never exists without one. */
  readonly session_id: string;

  /** Tell a claimed submission from a reservation. */
  readonly submitted: boolean;
};

/** Translate a row into the form that all operation stores share. */
function savedOperation(row: ListedRow): SavedOperation {
  return {
    operationId: row.operation_id,
    session: row.session_id,
    submitted: row.submitted,
  };
}

/** Read the operations of one execution in the order of their IDs. */
function readOperations({ projectId, runId, executionId }: ExecutionKey) {
  return Effect.gen(
    /** Select by execution, so that an operation that no cursor names still appears. */
    function* loadExecutionOperations() {
      const sql = yield* SqlClient.SqlClient;

      const rows = yield* sql<ListedRow>`
 select operation_id,session_id,submitted from tessera_claude where project_id=${projectId}
 and run_id=${runId} and execution_id=${executionId} order by operation_id`;

      return rows.map(savedOperation);
    },
  ).pipe(Effect.mapError(unknownOperationOutcome));
}

/** Show the saved operations of Claude Code to installation and recovery. */
export const claudeStore: OperationStore = {
  adapter: "claude",
  tables: ["tessera_claude"],
  migrate: createTable,
  check: checkColumns,
  read: readOperations,
};

/** Supply the configuration that a saved operation stays bound to. */
type ClaudeSettings = Pick<
  ChildSpec,
  /** Supply the absolute path of the program. */
  | "executable"
  /** Supply the alias or the full name of the model. */
  | "model"
  /** List the tools of the child. Another order is another binding. */
  | "tools"
  /** Supply the absolute path of the leased directory. */
  | "directory"
>;

/**
 * Write the binding of an operation as one JSON value.
 * @param target The operation with its workspace and snapshot.
 * @param settings The configuration that the operation was reserved with.
 * @returns JSON text, which PostgreSQL compares as `jsonb`.
 */
function bindingText(target: Target, { executable, model, tools, directory }: ClaudeSettings) {
  // A caller can pass a wider object, whose prompt must not reach the table. So name each field.
  return JSON.stringify({
    target,
    executable,
    model,
    tools,
    directory,
  });
}

/** Receive the row of one operation, compared with the binding of the caller. */
type BoundRow = {
  /** Tell whether the row has the binding of the caller. */
  readonly matches: boolean;

  /** Receive the UUID of the session. */
  readonly session_id: string;

  /** Tell a claimed submission from a reservation. */
  readonly submitted: boolean;

  /** Receive the process ID of the child. */
  readonly pid:
    /** The child was started with this ID. */
    | number
    /** No identity was saved, which does not prove that no child exists. */
    | null;

  /** Receive the start time of the child in the form of `ChildIdentity`. */
  readonly pid_started:
    /** The child was started at this time. */
    | string
    /** No identity was saved. */
    | null;

  /** Tell whether somebody asked to stop the child. */
  readonly stopping: boolean;
};

/** Receive the saved state of one operation. */
type ClaudeOperation = {
  /** Receive the UUID of the session. */
  readonly session: string;

  /** Tell a claimed submission from a reservation. A claim does not prove a start. */
  readonly submitted: boolean;

  /** Receive the identity of the child. */
  readonly identity:
    /** The child was started with this identity. */
    | ChildIdentity
    /** No identity was saved, although a submitted operation can have a child. */
    | null;

  /** Tell whether somebody asked to stop the child. It does not prove an end. */
  readonly stopping: boolean;
};

/** Join the two columns of an identity. The table fills both or none. */
function savedIdentity({ pid, pid_started }: BoundRow): ChildIdentity | null {
  const isUnsaved = pid === null || pid_started === null;

  if (isUnsaved) {
    return null;
  }

  return {
    pid,
    startedAt: pid_started,
  };
}

/** Translate a row that has the binding of the caller. */
function boundOperation(row: BoundRow): ClaudeOperation {
  return {
    session: row.session_id,
    submitted: row.submitted,
    identity: savedIdentity(row),
    stopping: row.stopping,
  };
}

/** Run a statement that returns one row for each operation it changed. */
type Write = Effect.Effect<readonly unknown[], unknown>;

/** Require that a statement changed exactly one operation. Anything else is an unknown outcome. */
function changeOne(write: Write) {
  return Effect.gen(
    /** Count the changed rows. */
    function* requireOneRow() {
      const rows = yield* write.pipe(Effect.mapError(unknownOperationOutcome));

      if (rows.length !== 1) {
        return yield* uncertain;
      }
    },
  );
}

/** Change one operation and commit it alone. A transaction of the caller could still undo it. */
function commitOne(sql: SqlClient.SqlClient, write: Write) {
  return Effect.andThen(ensureCommitted(sql), changeOne(write));
}

/**
 * Commit a claim together with its permit. A refusal keeps the audit entry of the permit and fails
 * as `Denied`. Any other failure rolls back both and leaves the outcome unknown.
 */
function authorizeAndClaim(sql: SqlClient.SqlClient, claim: Write, permit: SubmissionGuard) {
  const decision = Effect.gen(
    /** Return a refusal as a value, because a failure would roll back its audit entry. */
    function* claimIfPermitted() {
      const isPermitted = yield* permit;

      if (!isPermitted) {
        return false;
      }

      yield* changeOne(claim);

      return true;
    },
  );

  return Effect.gen(
    /** Report a refusal only after the transaction has committed. */
    function* commitClaim() {
      yield* ensureCommitted(sql);

      // The scope encloses the transaction, so the permit holds its locks through the commit.
      const isClaimed = yield* Effect.scoped(sql.withTransaction(decision)).pipe(
        Effect.mapError(unknownOperationOutcome),
      );

      if (!isClaimed) {
        return yield* new RuntimeFailure({
          reason: "Denied",
        });
      }
    },
  );
}

/**
 * Keep the operations of Claude Code. No write runs inside a transaction of the caller.
 * @param sql Client of the database that holds the table.
 * @returns A function that binds the reads and writes to one target and its settings.
 */
export function claudeOperations(sql: SqlClient.SqlClient) {
  /** Bind to one operation. A row with another binding fails the lookup, and no write finds it. */
  function bind(target: Target, settings: ClaudeSettings) {
    const key = target.operationId;

    const binding = bindingText(target, settings);

    /** Read the operation. Only `undefined` means that nothing was reserved. */
    const lookup = Effect.gen(
      /** Refuse a row with another binding instead of showing its session. */
      function* loadBoundOperation() {
        const [row] = yield* sql<BoundRow>`
 select binding=${binding}::jsonb as matches,session_id,submitted,pid,pid_started,stopping
 from tessera_claude where operation_id=${key}`;

        if (!row) {
          return undefined;
        }

        if (!row.matches) {
          return yield* uncertain;
        }

        return boundOperation(row);
      },
    ).pipe(Effect.mapError(unknownOperationOutcome));

    /** Save the session of a new operation. A taken operation or session is an unknown outcome. */
    function reserve(session: string) {
      const insert = sql`insert into tessera_claude(
 operation_id,project_id,run_id,execution_id,binding,session_id)
 values(${key},${target.projectId},${target.runId},${target.executionId},${binding}::jsonb,${session})
 on conflict do nothing returning operation_id`;

      return commitOne(sql, insert);
    }

    /** Claim the only submission of the session, if the permit allows it. */
    function claim(session: string, permit: SubmissionGuard) {
      const update = sql`update tessera_claude set submitted=true where operation_id=${key}
 and binding=${binding}::jsonb and session_id=${session} and not submitted returning operation_id`;

      return authorizeAndClaim(sql, update, permit);
    }

    /** Save the identity of the started child. A second identity is an unknown outcome. */
    function started(session: string, { pid, startedAt }: ChildIdentity) {
      const update = sql`update tessera_claude set pid=${pid},pid_started=${startedAt}
 where operation_id=${key} and binding=${binding}::jsonb and session_id=${session}
 and submitted and pid is null returning operation_id`;

      return commitOne(sql, update);
    }

    /** Save the wish to stop a submitted operation. Repeating it succeeds. */
    function stopping(session: string) {
      const update = sql`update tessera_claude set stopping=true where operation_id=${key}
 and binding=${binding}::jsonb and session_id=${session} and submitted returning operation_id`;

      return commitOne(sql, update);
    }

    return {
      lookup,
      reserve,
      claim,
      started,
      stopping,
    };
  }

  return bind;
}
