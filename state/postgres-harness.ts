import { createHash } from "node:crypto";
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

const strict = { onExcessProperty: "error" } as const;
const stale = new HarnessBlocked({ reason: "Stale" });
const invalid = new HarnessBlocked({ reason: "Invalid" });
const Definition = S.Struct({ plan: HarnessPlan, registration: S.String });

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

function digest(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

const lockExecution = Effect.fn(function* ({ projectId, runId, executionId }: HarnessKey) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ status: string }>`select status from tessera_executions
    where project_id=${projectId} and run_id=${runId} and execution_id=${executionId} for update`;
  if (!row) return yield* stale;

  return row.status === "running";
});

type Row = {
  definition: string;
  digest: string;
  deadline: number;
  cursor: number;
  progress: unknown;
};

/** Read the immutable route and its entire attempt ledger in one snapshot. */
export const loadHarness = Effect.fn(function* ({ projectId, runId, executionId }: HarnessKey) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<Row>`select definition,digest,deadline::float8,cursor,progress
    from tessera_harness where project_id=${projectId} and run_id=${runId} and execution_id=${executionId}`;
  if (!row) return yield* stale;
  if (digest(row.definition) !== row.digest) return yield* invalid;

  const raw = yield* Effect.try(() => JSON.parse(row.definition));
  const { plan, registration } = yield* S.decodeUnknownEffect(Definition, strict)(raw);
  const progress = yield* S.decodeUnknownEffect(Progress, strict)(row.progress);
  const ticket = { projectId, runId, executionId, digest: row.digest, cursor: row.cursor };

  return { plan, registration, ticket, deadline: row.deadline, progress } satisfies HarnessRun;
});

const clock = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{
    now: number;
  }>`select floor(extract(epoch from clock_timestamp())*1000)::float8 as now`;
  if (!row) return yield* invalid;

  return row.now;
});

/** A repeated launch may recover its original deadline and allocations, never replace them. */
export const beginHarness = Effect.fn(function* (plan: HarnessPlan, registration: string) {
  const sql = yield* SqlClient.SqlClient;
  const { projectId, runId, executionId } = plan;
  const definition = JSON.stringify({ plan, registration });
  const fingerprint = digest(definition);

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      if (!(yield* lockExecution(plan))) return yield* stale;

      const deadline = (yield* clock) + plan.bounds.timeoutMs;

      yield* sql`insert into tessera_harness values(
      ${projectId},${runId},${executionId},${definition},${fingerprint},${deadline},1,
      '{"stop":null,"attempts":[]}'::jsonb) on conflict do nothing`;

      const run = yield* loadHarness(plan);
      if (run.ticket.digest !== fingerprint) return yield* stale;

      return run.ticket;
    }),
  );
});

type Guard = (run: HarnessRun) => "allow" | "deny" | "stop";

const store = Effect.fn(function* (run: HarnessRun, next: Progress) {
  const sql = yield* SqlClient.SqlClient;
  const { projectId, runId, executionId } = run.ticket;
  const progress = yield* S.decodeUnknownEffect(Progress, strict)(next);
  const ticket = { ...run.ticket, cursor: run.ticket.cursor + 1 };

  yield* sql`update tessera_harness set cursor=${ticket.cursor},progress=${JSON.stringify(progress)}::jsonb
    where project_id=${projectId} and run_id=${runId} and execution_id=${executionId}`;

  return { ...run, ticket, progress };
});

/** Serialize workers, operator commands and the OpenCode submission fence on the execution. */
export const writeHarness = Effect.fn(function* (ticket: HarnessTicket, move: Move, guard: Guard) {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const running = yield* lockExecution(ticket);
      const run = yield* loadHarness(ticket);
      if (run.ticket.digest !== ticket.digest || ticket.cursor > run.ticket.cursor)
        return yield* stale;
      if (ticket.cursor !== run.ticket.cursor) {
        if (move.type !== "tick") return yield* stale;

        return run;
      }

      const decision = guard(run);
      if (decision === "deny") return yield* new HarnessBlocked({ reason: "Denied" });

      const stopping = (!running || decision === "stop") && !run.progress.stop;
      const action = stopping ? ({ type: "cancel" } as const) : move;
      const next = moveHarness(run, action, yield* clock);
      if (!next) return yield* invalid;
      if (next === run.progress) return run;

      return yield* store(run, next);
    }),
  );
});
