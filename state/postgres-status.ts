import { Effect, Result, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { Command, DomainEvent } from "../core/vocabulary.ts";
import { replaySequential } from "../core/sequential.ts";
import { readFileStatus, replaceStatus, type Target } from "./status-file.ts";

export { statusPath } from "./status-file.ts";

const { projectId, runId } = Command.members[0].fields;

/** Supply schema version 1, project and run IDs, integer version, and nonempty event history. */
const Journal = S.Struct({
  /** Specify version 1 as the journal's schema version. */
  schemaVersion: S.Literal(1),

  /** Identify the project that owns the journaled run. */
  projectId,

  /** Identify the run whose events the journal records. */
  runId,

  /** Supply the run's version as an integer. */
  version: S.Int,

  /** Supply a history containing at least one domain event. */
  history: S.NonEmptyArray(DomainEvent),
});

/** Reject malformed journal data before rebuilding the committed projection. */
const decode = S.decodeUnknownSync(Journal, {
  onExcessProperty: "error",
});

/** Supply a decoded domain event for execution replay. */
type Event = typeof DomainEvent.Type;

/** Return task and execution IDs with status; throw on missing start or failed replay. */
function taskStatus(events: [Event, ...Event[]]) {
  const first = events[0];
  if (first._tag !== "ExecutionStarted") {
    throw Error("Missing start");
  }

  const status = Result.getOrThrow(replaySequential(events));

  return {
    taskId: first.taskId,
    executionId: first.executionId,
    status,
  };
}

/** Validate the run-wide event order before separating the histories for replay. */
function groupByExecution(target: Target, history: typeof Journal.Type.history) {
  const groups = new Map<string, [Event, ...Event[]]>();

  const seen = new Set<string>();

  for (const [index, event] of history.entries()) {
    /** The event has the wrong run, incorrect one-based sequence, or a duplicate ID. */
    function breaksRunHistory() {
      return (
        event.runId !== target.runId || event.sequence !== index + 1 || seen.has(event.eventId)
      );
    }

    if (breaksRunHistory()) {
      throw Error("Broken history");
    }

    seen.add(event.eventId);

    const group = groups.get(event.executionId);

    if (group) {
      group.push(event);
    } else {
      groups.set(event.executionId, [event]);
    }
  }

  return groups;
}

/** Replay each execution into a task status, throwing on invalid or mismatched journals. */
function snapshot(target: Target, input: unknown) {
  const journal = decode(input);

  /** The journal targets another project or run, or its version differs from event count. */
  function hasTargetOrVersionMismatch() {
    return (
      journal.projectId !== target.projectId ||
      journal.runId !== target.runId ||
      journal.history.length !== journal.version
    );
  }

  if (hasTargetOrVersionMismatch()) {
    throw Error("Wrong run cursor");
  }

  const executions = groupByExecution(target, journal.history);

  /** Preserve the first appearance of each execution when rebuilding the task list. */
  function replayTasks() {
    return Array.from(executions.values(), taskStatus);
  }

  return {
    ...journal,
    tasks: replayTasks(),
  };
}

/** Receive the validated journal and task status for each execution. */
type Snapshot = ReturnType<typeof snapshot>;

/** Return events after the cursor. Throw RangeError outside the safe integer range 0..version. */
export function notificationsAfter(value: Snapshot, cursor: number) {
  /** The cursor isn't a safe integer, falls below zero, or exceeds the snapshot version. */
  function isInvalidNotificationCursor() {
    return !Number.isSafeInteger(cursor) || cursor < 0 || cursor > value.version;
  }

  if (isInvalidNotificationCursor()) {
    throw RangeError("Invalid run cursor");
  }

  return value.history.slice(cursor);
}

/** Return a validated snapshot or null for missing data, invalid history, or mismatched tasks. */
function parseFile(
  target: Target,
  text:
    /** Supply the local snapshot's JSON text for validation. */
    | string
    /** Pass null when no local snapshot text exists. */
    | null,
) {
  if (!text) {
    return null;
  }

  try {
    const { tasks, ...journal } = JSON.parse(text);

    const value = snapshot(target, journal);

    return JSON.stringify(tasks) === JSON.stringify(value.tasks) ? value : null;
  } catch {
    return null;
  }
}

/** Lock the run; return its validated snapshot or null for missing or inconsistent records. */
const loadCommitted = Effect.fn(function* (target: Target) {
  const sql = yield* SqlClient.SqlClient;

  // Keep competing repairs and writers ordered until the rename completes.
  const [run] = yield* sql<{
    /** Receive the locked run's committed version from PostgreSQL. */
    version: number;
  }>`select version from tessera_runs
   where project_id=${target.projectId} and run_id=${target.runId} for update`;
  if (!run) {
    return null;
  }

  const rows = yield* sql<{
    /** Receive each journal event as unvalidated data from PostgreSQL. */
    event: unknown;
  }>`select j.event from tessera_journal j
   join tessera_outbox o using(event_id)
   where j.project_id=${target.projectId} and j.run_id=${target.runId}
   and j.event_id=j.event->>'eventId' and j.execution_id=j.event->>'executionId'
   and j.sequence::text=j.event->>'sequence'
   order by j.sequence`;

  /** Omit the snapshot when the committed journal cannot be validated. */
  function omitInvalidSnapshot() {
    return null;
  }

  return yield* Effect.try(
    /** Build the run snapshot from its locked version and ordered events with outbox entries. */
    function buildCommittedSnapshot() {
      /** Extract the stored event from one journal row. */
      function journalEventPayload(row: NonNullable<typeof rows>[number]) {
        return row.event;
      }

      /** Collect journal events in sequence order for snapshot replay. */
      function collectJournalHistory() {
        return rows.map(journalEventPayload);
      }

      return snapshot(target, {
        schemaVersion: 1,
        projectId: target.projectId,
        runId: target.runId,
        version: run.version,
        history: collectJournalHistory(),
      });
    },
  ).pipe(Effect.orElseSucceed(omitInvalidSnapshot));
});

/** Report health, snapshot, and lag when known, without granting dispatch authority. */
function view(
  health:
    /** A current snapshot matches committed state, either initially or after repair. */
    | "current"
    /** Degraded status signals unreadable files, missing committed snapshots, or unresolved differences. */
    | "degraded"
    /** Stale status reports local information without verifying it against the journal. */
    | "stale",
  value:
    /** Supply a validated snapshot to include in the status report. */
    | Snapshot
    /** Supply null when no usable snapshot exists. */
    | null,
  committed?: Snapshot,
) {
  /** Unknown commits and local snapshots ahead of the journal have no measurable lag. */
  function snapshotLag() {
    if (committed === undefined) {
      return null;
    }

    const version = value?.version ?? 0;

    return version <= committed.version ? committed.version - version : null;
  }

  return {
    health,
    dispatch: false as const,
    snapshot: value,
    lag: snapshotLag(),
  };
}

/** Optionally supply a function that writes snapshot text during file replacement. */
type Write = Parameters<typeof replaceStatus>[2];

/**
 * Read the status once and retain the distinction between an absent file and a failed read.
 * @param target Run and status directory to inspect.
 * @returns The local file result without turning interruption into a degraded view.
 */
function localSnapshot(target: Target) {
  return Effect.result(
    Effect.tryPromise(
      /** Read the current bytes without consulting the journal. */
      function readSnapshot() {
        return readFileStatus(target);
      },
    ),
  );
}

/** Bind replacement to the requested file; only a mismatch under the row lock can invoke it. */
function snapshotRepair(target: Target, write?: Write) {
  /** Keep the lock until a pending rename has settled, even if the caller is interrupted. */
  function repair(text: string) {
    const save = Effect.tryPromise(
      /** Replace the status file with the exact bytes of the committed projection. */
      function replaceLocalSnapshot() {
        return replaceStatus(target, text, write);
      },
    );

    // A rename can outlive an interrupted promise and overwrite a later writer's snapshot.
    return Effect.result(Effect.uninterruptible(save));
  }

  return repair;
}

/** Authority to replace a local snapshot with the committed projection. */
type Repair = ReturnType<typeof snapshotRepair>;

/** Compare under lock and publish a repair only when explicitly requested. */
const reconcile = Effect.fn(function* (target: Target, repair?: Repair) {
  const committed = yield* loadCommitted(target);

  const disk = yield* localSnapshot(target);
  if (Result.isFailure(disk)) {
    return view("degraded", null);
  }

  const local = parseFile(target, disk.success);
  if (!committed) {
    return view("degraded", local);
  }

  const text = JSON.stringify(committed);
  if (text === disk.success) {
    return view("current", committed, committed);
  }

  if (repair) {
    const saved = yield* repair(text);
    if (Result.isSuccess(saved)) {
      return view("current", committed, committed);
    }
  }

  return view("degraded", local, committed);
});

/** Compare or repair status in a transaction, falling back to offline reads on failure. */
const inspectStatus = Effect.fn(function* (target: Target, repair?: Repair) {
  const sql = yield* SqlClient.SqlClient;

  const result = yield* Effect.result(sql.withTransaction(reconcile(target, repair)));
  if (Result.isSuccess(result)) {
    return result.success;
  }

  return yield* readOffline(target);
});

/** A database-free local view for callers unable to initialize SQL. */
export const readOffline = Effect.fn(function* (target: Target) {
  const disk = yield* localSnapshot(target);

  return view("stale", Result.isSuccess(disk) ? parseFile(target, disk.success) : null);
});

/** Compare a local read with committed state. No file grants dispatch authority. */
export function readStatus(target: Target) {
  return inspectStatus(target);
}

/** Rebuild a missing, corrupt or lagging run snapshot from the committed journal. */
export function repairStatus(target: Target, write?: Write) {
  return inspectStatus(target, snapshotRepair(target, write));
}
