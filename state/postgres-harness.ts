import { sha256 } from "../digest.ts";
import { Effect, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import {
  HarnessBlocked,
  HarnessPlan,
  Progress,
  type HarnessKey,
  type HarnessRun,
  type HarnessTicket,
} from "../core/harness.ts";
import { moveHarness, type Move } from "../core/harness-moves.ts";

const strict = {
  onExcessProperty: "error",
} as const;

const stale = new HarnessBlocked({
  reason: "Stale",
});

const invalid = new HarnessBlocked({
  reason: "Invalid",
});

/** Supply the harness plan together with its registration string. */
const Definition = S.Struct({
  /** Supply the execution plan that defines the harness reservation tree. */
  plan: HarnessPlan,
  /** Supply the registration text that contributes to the frozen definition's digest. */
  registration: S.String,
});

/** Install after the journal. One execution owns one frozen reservation tree. */
export const migrateHarness = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`create table if not exists tessera_harness(
    project_id text, run_id text, execution_id text,
    definition text not null,
    digest text not null unique check(digest=encode(sha256(convert_to(definition,'UTF8')),'hex')),
    deadline bigint not null, cursor integer not null check(cursor>0), progress jsonb not null,
    primary key(project_id,run_id,execution_id),
    foreign key(project_id,run_id,execution_id) references tessera_executions)`;
});

/** Lock the execution and report whether it runs, treating missing executions as stale. */
const lockExecution = Effect.fn(function* ({ projectId, runId, executionId }: HarnessKey) {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* sql<{
    /** Read the execution status to determine whether it is running. */
    status: string;
  }>`select status from tessera_executions
    where project_id=${projectId} and run_id=${runId} and execution_id=${executionId} for update`;
  if (!row) {
    return yield* stale;
  }

  return row.status === "running";
});

/** Receive the harness definition, digest, deadline, cursor, and raw progress together. */
type Row = {
  /** Receive the frozen plan and registration as JSON text. */
  definition: string;

  /** Receive the unique hexadecimal SHA-256 digest of the stored definition. */
  digest: string;

  /** Receive the harness deadline in milliseconds since the Unix epoch. */
  deadline: number;

  /** Receive the positive revision number that tracks harness progress. */
  cursor: number;

  /** Receive the stored stop state and attempt history before validation. */
  progress: unknown;
};

/** Read the immutable route and its entire attempt ledger in one snapshot. */
export const loadHarness = Effect.fn(function* ({ projectId, runId, executionId }: HarnessKey) {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* sql<Row>`select definition,digest,deadline::float8,cursor,progress
    from tessera_harness where project_id=${projectId} and run_id=${runId} and execution_id=${executionId}`;
  if (!row) {
    return yield* stale;
  }

  if (sha256(row.definition) !== row.digest) {
    return yield* invalid;
  }

  const raw = yield* Effect.try(
    /** Parse the stored plan and registration as JSON, throwing on malformed input. */
    function parseHarnessDefinition() {
      return JSON.parse(row.definition);
    },
  );

  const { plan, registration } = yield* S.decodeUnknownEffect(Definition, strict)(raw);

  const progress = yield* S.decodeUnknownEffect(Progress, strict)(row.progress);

  const ticket = {
    projectId,
    runId,
    executionId,
    digest: row.digest,
    cursor: row.cursor,
  };

  return {
    plan,
    registration,
    ticket,
    deadline: row.deadline,
    progress,
  } satisfies HarnessRun;
});

/** Read database time in Unix milliseconds, treating a missing reading as invalid. */
const clock = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* sql<{
    /** Receive database time rounded down to whole milliseconds since the Unix epoch. */
    now: number;
  }>`select floor(extract(epoch from clock_timestamp())*1000)::float8 as now`;
  if (!row) {
    return yield* invalid;
  }

  return row.now;
});

/** A repeated launch may recover its original deadline and allocations, never replace them. */
export const beginHarness = Effect.fn(function* (plan: HarnessPlan, registration: string) {
  const sql = yield* SqlClient.SqlClient;

  const { projectId, runId, executionId } = plan;

  const definition = JSON.stringify({
    plan,
    registration,
  });

  const fingerprint = sha256(definition);

  return yield* sql.withTransaction(
    Effect.gen(
      /** Create or recover a running execution's matching reservation without resetting its deadline. */
      function* reserveHarnessLaunch() {
        if (!(yield* lockExecution(plan))) {
          return yield* stale;
        }

        const deadline = (yield* clock) + plan.bounds.timeoutMs;

        yield* sql`insert into tessera_harness values(
      ${projectId},${runId},${executionId},${definition},${fingerprint},${deadline},1,
      '{"stop":null,"attempts":[]}'::jsonb) on conflict do nothing`;

        const run = yield* loadHarness(plan);
        if (run.ticket.digest !== fingerprint) {
          return yield* stale;
        }

        return run.ticket;
      },
    ),
  );
});

/** Supply a callback that allows, denies, or stops work based on run state. */
type Guard = (run: HarnessRun) =>
  /** Permit the requested move unless execution status requires cancellation. */
  | "allow"
  /** Reject the requested move with a denial. */
  | "deny"
  /** Request cancellation instead of the move unless stopping has already begun. */
  | "stop";

/** Validate and store progress, advance the cursor, and return the updated run. */
const store = Effect.fn(function* (run: HarnessRun, next: Progress) {
  const sql = yield* SqlClient.SqlClient;

  const { projectId, runId, executionId } = run.ticket;

  const progress = yield* S.decodeUnknownEffect(Progress, strict)(next);

  const ticket = {
    ...run.ticket,
    cursor: run.ticket.cursor + 1,
  };

  yield* sql`update tessera_harness set cursor=${ticket.cursor},progress=${JSON.stringify(progress)}::jsonb
    where project_id=${projectId} and run_id=${runId} and execution_id=${executionId}`;

  return {
    ...run,
    ticket,
    progress,
  };
});

/** Accept an older cursor only for a retry of the idempotent worker tick. */
function classifyMove(ticket: HarnessTicket, run: HarnessRun, move: Move) {
  /** The ticket's digest differs from storage or its cursor exceeds the current cursor. */
  function mismatchesDigestOrExceedsCursor() {
    return run.ticket.digest !== ticket.digest || ticket.cursor > run.ticket.cursor;
  }

  if (mismatchesDigestOrExceedsCursor()) {
    return "stale";
  }

  if (ticket.cursor === run.ticket.cursor) {
    return "current";
  }

  return move.type === "tick" ? "replay" : "stale";
}

/** Turn a stopped execution into one cancellation request without replacing an active stop. */
function nextMove(
  running: boolean,
  decision: ReturnType<Guard>,
  run: HarnessRun,
  move: Move,
): Move {
  /** Stop once, then let later ticks finish draining pending work. */
  function needsCancellation() {
    return (!running || decision === "stop") && !run.progress.stop;
  }

  return needsCancellation() ? cancellationMove() : move;
}

/** Request a stop without attaching any operator action to it. */
function cancellationMove(): Move {
  return {
    type: "cancel",
  };
}

/** Evaluate the guard only for a current ticket, then commit a real change at the database time. */
function* advanceLocked(run: HarnessRun, running: boolean, move: Move, guard: Guard) {
  const decision = guard(run);
  if (decision === "deny") {
    return yield* new HarnessBlocked({
      reason: "Denied",
    });
  }

  const action = nextMove(running, decision, run, move);

  const next = moveHarness(run, action, yield* clock);
  if (!next) {
    return yield* invalid;
  }

  if (next === run.progress) {
    return run;
  }

  return yield* store(run, next);
}

/** Keep the execution lock through cursor validation, guard evaluation and persistence. */
const applyHarnessMove = Effect.fn(function* (ticket: HarnessTicket, move: Move, guard: Guard) {
  const running = yield* lockExecution(ticket);

  const run = yield* loadHarness(ticket);

  // Read the cursor under the execution lock so a retried tick cannot advance a second time.
  const position = classifyMove(ticket, run, move);
  if (position === "stale") {
    return yield* stale;
  }

  if (position === "replay") {
    return run;
  }

  return yield* advanceLocked(run, running, move, guard);
});

/** Serialize workers, operator commands and the OpenCode submission fence on the execution. */
export const writeHarness = Effect.fn(function* (ticket: HarnessTicket, move: Move, guard: Guard) {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(applyHarnessMove(ticket, move, guard));
});
