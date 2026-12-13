import { Effect, Result, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { Command, DomainEvent } from "../core/vocabulary.ts";
import { replaySequential } from "../core/sequential.ts";
import { readFileStatus, replaceStatus, type Target } from "./status-file.ts";

export { statusPath } from "./status-file.ts";

const { projectId, runId } = Command.members[0].fields;
const Journal = S.Struct({
  schemaVersion: S.Literal(1),
  projectId,
  runId,
  version: S.Int,
  history: S.NonEmptyArray(DomainEvent),
});
const decode = S.decodeUnknownSync(Journal, { onExcessProperty: "error" });
type Event = typeof DomainEvent.Type;

function taskStatus(events: [Event, ...Event[]]) {
  const first = events[0];
  if (first._tag !== "ExecutionStarted") throw Error("Missing start");

  const status = Result.getOrThrow(replaySequential(events));

  return { taskId: first.taskId, executionId: first.executionId, status };
}

function snapshot(target: Target, input: unknown) {
  const journal = decode(input);
  if (
    journal.projectId !== target.projectId ||
    journal.runId !== target.runId ||
    journal.history.length !== journal.version
  )
    throw Error("Wrong run cursor");

  const groups = new Map<string, [Event, ...Event[]]>();
  const seen = new Set<string>();

  for (const [index, event] of journal.history.entries()) {
    if (event.runId !== target.runId || event.sequence !== index + 1 || seen.has(event.eventId))
      throw Error("Broken history");
    seen.add(event.eventId);

    const group = groups.get(event.executionId);
    if (group) group.push(event);
    else groups.set(event.executionId, [event]);
  }

  return { ...journal, tasks: Array.from(groups.values(), taskStatus) };
}

type Snapshot = ReturnType<typeof snapshot>;

/** A subscriber resumes strictly after its last acknowledged sequence in this run. */
export function notificationsAfter(value: Snapshot, cursor: number) {
  if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > value.version)
    throw RangeError("Invalid run cursor");

  return value.history.slice(cursor);
}

function parseFile(target: Target, text: string | null) {
  if (!text) return null;

  try {
    const { tasks, ...journal } = JSON.parse(text);
    const value = snapshot(target, journal);

    return JSON.stringify(tasks) === JSON.stringify(value.tasks) ? value : null;
  } catch {
    return null;
  }
}

const loadCommitted = Effect.fn(function* (target: Target) {
  const sql = yield* SqlClient.SqlClient;

  // Keep competing repairs and writers ordered until the rename completes.
  const [run] = yield* sql<{ version: number }>`select version from tessera_runs
   where project_id=${target.projectId} and run_id=${target.runId} for update`;
  if (!run) return null;

  const rows = yield* sql<{ event: unknown }>`select j.event from tessera_journal j
   join tessera_outbox o using(event_id)
   where j.project_id=${target.projectId} and j.run_id=${target.runId}
   and j.event_id=j.event->>'eventId' and j.execution_id=j.event->>'executionId'
   and j.sequence::text=j.event->>'sequence'
   order by j.sequence`;

  return yield* Effect.try(() =>
    snapshot(target, {
      schemaVersion: 1,
      projectId: target.projectId,
      runId: target.runId,
      version: run.version,
      history: rows.map((row) => row.event),
    }),
  ).pipe(Effect.orElseSucceed(() => null));
});

function view(
  health: "current" | "degraded" | "stale",
  value: Snapshot | null,
  committed?: Snapshot,
) {
  return {
    health,
    dispatch: false as const,
    snapshot: value,
    lag:
      committed && (value?.version ?? 0) <= committed.version
        ? committed.version - (value?.version ?? 0)
        : null,
  };
}

type Write = Parameters<typeof replaceStatus>[2];

const reconcile = Effect.fn(function* (target: Target, repair: boolean, write?: Write) {
  const committed = yield* loadCommitted(target);
  const disk = yield* Effect.result(Effect.tryPromise(() => readFileStatus(target)));
  if (Result.isFailure(disk)) return view("degraded", null);

  const local = parseFile(target, disk.success);
  if (!committed) return view("degraded", local);

  const text = JSON.stringify(committed);
  if (text === disk.success) return view("current", committed, committed);

  if (repair) {
    // A pending rename cannot be cancelled. Hold the row lock until it settles.
    const save = Effect.tryPromise(() => replaceStatus(target, text, write));
    const saved = yield* Effect.result(Effect.uninterruptible(save));
    if (Result.isSuccess(saved)) return view("current", committed, committed);
  }

  return view("degraded", local, committed);
});

const inspectStatus = Effect.fn(function* (target: Target, repair: boolean, write?: Write) {
  const sql = yield* SqlClient.SqlClient;
  const result = yield* Effect.result(sql.withTransaction(reconcile(target, repair, write)));
  if (Result.isSuccess(result)) return result.success;

  return yield* readOffline(target);
});

/** A database-free local view for callers unable to initialize SQL. */
export const readOffline = Effect.fn(function* (target: Target) {
  const disk = yield* Effect.result(Effect.tryPromise(() => readFileStatus(target)));

  return view("stale", Result.isSuccess(disk) ? parseFile(target, disk.success) : null);
});

/** Compare a local read with committed state. No file grants dispatch authority. */
export function readStatus(target: Target) {
  return inspectStatus(target, false);
}

/** Rebuild a missing, corrupt or lagging run snapshot from the committed journal. */
export function repairStatus(target: Target, write?: Write) {
  return inspectStatus(target, true, write);
}
