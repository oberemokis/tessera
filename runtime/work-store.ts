import { isDeepStrictEqual } from "node:util";
import { Data, Effect, Result, Schema as S } from "effect";
import type { SqlClient, Statement } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import type { ExecutionKey } from "./adapters.ts";
import { identifier } from "./identifier.ts";
import { ensureCommitted, uncertain, unknownOperationOutcome } from "./operations.ts";
import { type RuntimeFailure, Target } from "./runtime.ts";
import { mergeObservation, WorkObservation, type WorkRecord, WorkUnit } from "./work.ts";

/** Name the work at its host, so that a restarted Tessera finds the same work again. */
export type NativeIdentity = Readonly<Record<string, string>>;

/** Describe native work that a stage attempt is about to account for. */
export type NewWork = Pick<
  WorkUnit,
  /** The host's own name for one round of the work. */
  | "key"
  /** The kind of the work. */
  | "kind"
  /** What the stage needs from the work. */
  | "needs"
> & {
  /** The identities at the host. */
  readonly native: NativeIdentity;
};

/** Everything that is saved about the native work of one attempt. */
export type SavedWork = {
  /** Identify the attempt. */
  readonly attemptId: Target["attemptId"];

  /** The enrolled units, their joined reports and the recorded cancellation. */
  readonly record: WorkRecord;

  /** The identities at the host for each unit, by its key. */
  readonly native: ReadonlyMap<string, NativeIdentity>;
};

/** What the caller of a cancellation decides while the lock of the attempt is held. */
export type CancellationRules = {
  /** Confirm that the caller may still cancel, because the right can end during the wait. */
  readonly confirmAccess: Effect.Effect<void, RuntimeFailure>;

  /** Judge from everything that is saved about the attempt whether it has ended already. */
  readonly hasEnded: (saved: SavedWork) => boolean;
};

/** Keep the native work of stage attempts. Each write commits before its caller goes on. */
export type WorkStore = {
  /**
   * Enroll one unit. The limit counts all units of the attempt except its turn.
   * Repeating an enrollment changes nothing and does not count again.
   */
  readonly enroll: (
    target: Target,
    work: NewWork,
    limit: number,
  ) => Effect.Effect<
    /** The attempt accounts for the unit. */
    | "enrolled"
    /** The attempt already has as many units as it may have. */
    | "refused",
    RuntimeFailure
  >;

  /** Join one report with what is saved about its unit. */
  readonly record: (
    target: Target,
    observation: WorkObservation,
  ) => Effect.Effect<
    /** The report is accounted for. */
    | "recorded"
    /** The attempt has no such unit, so nothing was saved. */
    | "unassociated",
    RuntimeFailure
  >;

  /**
   * Record that the attempt is to be cancelled. This is never undone. Both rules of the caller run
   * under the lock of the attempt. `confirmAccess` runs first, directly after the lock is held. If
   * it fails, nothing is read or written, and its failure reaches the caller unchanged. Every other
   * failure is an unknown outcome.
   *
   * `hasEnded` then sees everything that is saved about the attempt at that moment, in the form of
   * `read`. The write follows under the same lock, so no other client can save an end between the
   * two. An attempt that is cancelled already is not judged again. An attempt without a unit fails,
   * unless the judgement says that it has ended.
   */
  readonly cancel: (
    target: Target,
    rules: CancellationRules,
  ) => Effect.Effect<
    /** The cancellation is saved, by this call or by an earlier one. */
    | "cancelled"
    /** The request came too late by the judgement of the caller, so nothing was written. */
    | "ended",
    RuntimeFailure
  >;

  /** Read the work of every attempt of an execution, in the order of enrollment. */
  readonly read: (key: ExecutionKey) => Effect.Effect<readonly SavedWork[], RuntimeFailure>;
};

/** Everything that an enrollment fixes about one unit. */
const Enrollment = S.Struct({
  /** Identify the execution of the attempt. */
  owner: S.Struct({
    /** Identify the project of the run. */
    projectId: Target.fields.projectId,

    /** Identify the run of the execution. */
    runId: Target.fields.runId,

    /** Identify the execution within the run. */
    executionId: Target.fields.executionId,
  }),

  /** Describe the unit together with its attempt and its operation. */
  unit: WorkUnit,

  /** Supply the identities at the host. A blank one could not find the work again. */
  native: S.Record(S.String, identifier),
});

/** Receive an enrollment whose fields are checked. */
type Enrollment = typeof Enrollment.Type;

/** One saved unit with everything that was recorded about it. */
const SavedUnit = S.Struct({
  /** Receive what the enrollment fixed. */
  enrollment: Enrollment,

  /** Receive the joined report, or null before the first one. */
  report: S.NullOr(WorkObservation),

  /** Receive the report that contradicts the joined one, or null without a contradiction. */
  conflict: S.NullOr(WorkObservation),

  /** Tell whether the unit was enrolled when its attempt was cancelled. */
  cancelled: S.Boolean,
});

/** Receive a saved unit whose fields are checked. */
type SavedUnit = typeof SavedUnit.Type;

/** Check an enrollment before it is saved, because an unreadable row would block every read. */
const decodeEnrollment = S.decodeUnknownEffect(Enrollment, {
  onExcessProperty: "error",
});

/** Check a report before it is saved, because an unreadable row would block every read. */
const decodeReport = S.decodeUnknownEffect(WorkObservation, {
  onExcessProperty: "error",
});

/** Refuse saved units with a missing, damaged or undeclared field. */
const decodeSavedUnits = S.decodeUnknownEffect(S.Array(SavedUnit), {
  onExcessProperty: "error",
});

/** Receive the columns of one row before they are checked. */
type WorkRow = {
  /** Receive the name of the unit at its host. */
  readonly key: unknown;

  /** Receive the project of the run. */
  readonly project_id: unknown;

  /** Receive the run of the execution. */
  readonly run_id: unknown;

  /** Receive the execution of the attempt. */
  readonly execution_id: unknown;

  /** Receive the attempt that accounts for the unit. */
  readonly attempt_id: unknown;

  /** Receive the operation that started the unit. */
  readonly operation_id: unknown;

  /** Receive the kind of the unit. */
  readonly kind: unknown;

  /** Receive what the stage needs from the unit. */
  readonly needs: unknown;

  /** Receive the identities at the host. */
  readonly native: unknown;

  /** Receive the joined report, or null before the first one. */
  readonly report: unknown;

  /** Receive the contradicting report, or null without one. */
  readonly conflict: unknown;

  /** Receive the mark of a cancellation. */
  readonly cancelled: unknown;
};

/** Arrange the columns of one row as a saved unit without checking them. */
function arrangeRow(row: WorkRow) {
  return {
    enrollment: {
      owner: {
        projectId: row.project_id,
        runId: row.run_id,
        executionId: row.execution_id,
      },
      unit: {
        operationId: row.operation_id,
        attemptId: row.attempt_id,
        key: row.key,
        kind: row.kind,
        needs: row.needs,
      },
      native: row.native,
    },
    report: row.report,
    conflict: row.conflict,
    cancelled: row.cancelled,
  };
}

/** Arrange all rows in their order. */
function arrangeRows(rows: readonly WorkRow[]) {
  return rows.map(arrangeRow);
}

/** Describe the requested unit as its row would hold it. */
function describeEnrollment(target: Target, work: NewWork) {
  return {
    owner: {
      projectId: target.projectId,
      runId: target.runId,
      executionId: target.executionId,
    },
    unit: {
      operationId: target.operationId,
      attemptId: target.attemptId,
      key: work.key,
      kind: work.kind,
      needs: work.needs,
    },
    native: work.native,
  };
}

/** Accept a known key only for the same unit of the same attempt. */
function confirmEnrollment(
  known: SavedUnit,
  wanted: Enrollment,
): Effect.Effect<"enrolled", RuntimeFailure> {
  // The comparison ignores the order of fields, which PostgreSQL does not keep.
  if (!isDeepStrictEqual(known.enrollment, wanted)) {
    return Effect.fail(uncertain);
  }

  return Effect.succeed("enrolled");
}

/** Tell whether a unit is the turn of its attempt. */
function isTurn({ enrollment }: SavedUnit) {
  return enrollment.unit.kind === "turn";
}

/** Count the turns of an attempt, which has at most one. */
function countTurns(units: readonly SavedUnit[]) {
  return units.filter(isTurn).length;
}

/** Tell whether an attempt may account for one more unit of this kind. */
function hasPlace(units: readonly SavedUnit[], kind: WorkUnit["kind"], limit: number) {
  const turns = countTurns(units);

  if (kind === "turn") {
    return turns === 0;
  }

  return units.length - turns < limit;
}

/** The two reports that are saved about one unit. */
type SavedReports = Pick<
  SavedUnit,
  /** The joined report. */
  | "report"
  /** The report that contradicts it. */
  | "conflict"
>;

/** Join a new report with the saved one, or keep both if they exclude each other. */
function joinReports(prior: SavedUnit["report"], next: WorkObservation): SavedReports {
  if (prior === null) {
    return {
      report: next,
      conflict: null,
    };
  }

  const joined = mergeObservation(prior, next);

  if (Result.isFailure(joined)) {
    return {
      report: prior,
      conflict: next,
    };
  }

  return {
    report: joined.success,
    conflict: null,
  };
}

/** Return the unit as the decision on the attempt expects it. */
function unitOf({ enrollment }: SavedUnit) {
  return enrollment.unit;
}

/** List the units in the order of their enrollment. */
function listUnits(units: readonly SavedUnit[]) {
  return units.map(unitOf);
}

/** Tell a saved report from an empty column. */
function isReport(report: SavedUnit["report"]): report is WorkObservation {
  return report !== null;
}

/** List the reports about one unit. The contradicting one comes last, as it arrived. */
function reportsOf({ report, conflict }: SavedUnit) {
  return [report, conflict].filter(isReport);
}

/** List all reports in the order of the units. */
function listReports(units: readonly SavedUnit[]) {
  return units.flatMap(reportsOf);
}

/** Read the mark of one unit. */
function isMarked({ cancelled }: SavedUnit) {
  return cancelled;
}

/** Tell whether the attempt was cancelled, also if a unit without the mark came later. */
function isCancelled(units: readonly SavedUnit[]) {
  return units.some(isMarked);
}

/** Pair the key of a unit with its identities at the host. */
function identityEntry({ enrollment }: SavedUnit): [string, NativeIdentity] {
  return [enrollment.unit.key, enrollment.native];
}

/** Look up the identities at the host by the key of the unit. */
function indexIdentities(units: readonly SavedUnit[]): SavedWork["native"] {
  return new Map(units.map(identityEntry));
}

/** Name the attempt of a unit. */
function attemptOf({ enrollment }: SavedUnit) {
  return enrollment.unit.attemptId;
}

/** Collect the units of each attempt without changing their order. */
function groupByAttempt(units: readonly SavedUnit[]) {
  return Map.groupBy(units, attemptOf);
}

/** Collect what the decision on an attempt needs from all of its units. */
function recordOf(units: readonly SavedUnit[]): WorkRecord {
  return {
    units: listUnits(units),
    observations: listReports(units),
    cancelled: isCancelled(units),
  };
}

/** One attempt beside its units, as grouping pairs them. */
type AttemptUnits = readonly [
  /** Identify the attempt. */
  attemptId: Target["attemptId"],
  /** List its units in the order of their enrollment. */
  units: readonly SavedUnit[],
];

/** Describe everything that is saved about one attempt. */
function describeAttempt([attemptId, units]: AttemptUnits): SavedWork {
  return {
    attemptId,
    record: recordOf(units),
    native: indexIdentities(units),
  };
}

/** Describe each attempt once, in the order of the first enrollments. */
function describeAttempts(units: readonly SavedUnit[]): readonly SavedWork[] {
  return [...groupByAttempt(units)].map(describeAttempt);
}

/** Encode a report for its column. A JSON null would count as a report. */
function reportColumn(report: SavedUnit["report"]) {
  return report === null ? null : JSON.stringify(report);
}

/** Bind every statement on the table to one client. The callers decide and own the transaction. */
function workStatements(sql: SqlClient.SqlClient) {
  /** Match the rows of one execution. */
  function ofExecution({ projectId, runId, executionId }: ExecutionKey) {
    return sql`project_id=${projectId} and run_id=${runId} and execution_id=${executionId}`;
  }

  /** Match the rows of one attempt. */
  function ofAttempt(target: Target) {
    return sql`${ofExecution(target)} and attempt_id=${target.attemptId}`;
  }

  /** Match the row with one key, whichever attempt owns it. */
  function ofKey(key: string) {
    return sql`key=${key}`;
  }

  /** Match the row with one key only if this attempt owns it. */
  function ofUnit(target: Target, key: string) {
    return sql`${ofAttempt(target)} and ${ofKey(key)}`;
  }

  /** Hold the attempt until the transaction ends, also before it has any row to lock. */
  function lock({ projectId, runId, executionId, attemptId }: Target) {
    const key = JSON.stringify(["tessera_work", projectId, runId, executionId, attemptId]);

    return sql`select pg_advisory_xact_lock(hashtextextended(${key},0))`;
  }

  /** Read the matching rows in the order of their enrollment. */
  function select(condition: Statement.Fragment) {
    return sql<WorkRow>`select key,project_id,run_id,execution_id,attempt_id,operation_id,
      kind,needs,native,report,conflict,cancelled
      from tessera_work where ${condition} order by position`;
  }

  /** Add one unit, or return no row if another attempt claimed its key first. */
  function insert({ owner, unit, native }: Enrollment) {
    return sql`insert into tessera_work(
      key,project_id,run_id,execution_id,attempt_id,operation_id,kind,needs,native)
      values(${unit.key},${owner.projectId},${owner.runId},${owner.executionId},
      ${unit.attemptId},${unit.operationId},${unit.kind},${unit.needs},
      ${JSON.stringify(native)}::jsonb)
      on conflict do nothing returning key`;
  }

  /** Replace the reports about one unit. */
  function saveReports(key: string, { report, conflict }: SavedReports) {
    return sql`update tessera_work set report=${reportColumn(report)}::jsonb,
      conflict=${reportColumn(conflict)}::jsonb where ${ofKey(key)} returning key`;
  }

  /** Mark every unit that the attempt has now. */
  function markCancelled(target: Target) {
    return sql`update tessera_work set cancelled=true where ${ofAttempt(target)} returning key`;
  }

  return {
    ofExecution,
    ofAttempt,
    ofKey,
    ofUnit,
    lock,
    select,
    insert,
    saveReports,
    markCancelled,
  };
}

/** Carry the failure of an access check past the rule that hides why a write failed. */
class AccessRefused extends Data.TaggedError("AccessRefused")<{
  /** Supply the failure that the caller receives. */
  readonly failure: RuntimeFailure;
}> {}

/** Mark a failure as the answer of an access check. */
function refuseAccess(failure: RuntimeFailure) {
  return new AccessRefused({
    failure,
  });
}

/** Hand on why access was refused. Any other failure leaves the outcome of the write unknown. */
function failureOfWrite(failure: unknown): RuntimeFailure {
  return failure instanceof AccessRefused ? failure.failure : unknownOperationOutcome();
}

/** Require that a statement changed a row. Otherwise nothing proves that the write counts. */
const requireChange = Effect.fn(function* (statement: Effect.Effect<readonly unknown[], SqlError>) {
  const rows = yield* statement;

  if (rows.length === 0) {
    return yield* uncertain;
  }
});

/** Keep the native work of stage attempts in PostgreSQL. */
export function workStore(sql: SqlClient.SqlClient): WorkStore {
  const statements = workStatements(sql);

  /** Read the matching units and refuse all of them if one row is damaged. */
  const load = Effect.fn(function* (condition: Statement.Fragment) {
    const rows = yield* statements.select(condition);

    return yield* decodeSavedUnits(arrangeRows(rows));
  });

  /**
   * Commit one write under the lock of its attempt. A refused access keeps its own failure. Every
   * other failure leaves the outcome unknown.
   */
  function commitWrite<Answer, Failure>(
    target: Target,
    write: Effect.Effect<Answer, Failure>,
  ): Effect.Effect<Answer, RuntimeFailure> {
    const locked = Effect.andThen(statements.lock(target), write);

    return Effect.andThen(ensureCommitted(sql), sql.withTransaction(locked)).pipe(
      Effect.mapError(failureOfWrite),
    );
  }

  /** Look for the key first, so that a repeated enrollment needs no free place. */
  const enrollLocked = Effect.fn(function* (target: Target, work: NewWork, limit: number) {
    const wanted = yield* decodeEnrollment(describeEnrollment(target, work));

    const [known] = yield* load(statements.ofKey(work.key));

    if (known !== undefined) {
      return yield* confirmEnrollment(known, wanted);
    }

    const units = yield* load(statements.ofAttempt(target));

    if (!hasPlace(units, work.kind, limit)) {
      return "refused" as const;
    }

    // The lock covers one attempt only, so another one can still claim the key at this moment.
    yield* requireChange(statements.insert(wanted));

    return "enrolled" as const;
  });

  /** Save a report only about a unit of this attempt. */
  const recordLocked = Effect.fn(function* (target: Target, observation: WorkObservation) {
    const report = yield* decodeReport(observation);

    const [known] = yield* load(statements.ofUnit(target, report.key));

    if (known === undefined) {
      return "unassociated" as const;
    }

    // No later report can settle which of two final ones was wrong.
    if (known.conflict !== null) {
      return "recorded" as const;
    }

    yield* requireChange(statements.saveReports(report.key, joinReports(known.report, report)));

    return "recorded" as const;
  });

  /** Mark the units of an attempt, unless it is cancelled already or the caller sees its end. */
  const cancelLocked = Effect.fn(function* (
    target: Target,
    { confirmAccess, hasEnded }: CancellationRules,
  ) {
    // The wait for the lock has no bound, so an earlier answer about the right can be outdated.
    yield* confirmAccess.pipe(Effect.mapError(refuseAccess));

    const units = yield* load(statements.ofAttempt(target));

    const saved = describeAttempt([target.attemptId, units]);

    // Asked first, because a cancelled attempt can have ended too once all of its ends are saved.
    if (saved.record.cancelled) {
      return "cancelled" as const;
    }

    // The caller can have read the work before another client saved its last end.
    if (hasEnded(saved)) {
      return "ended" as const;
    }

    yield* requireChange(statements.markCancelled(target));

    return "cancelled" as const;
  });

  /** Commit the enrollment of one unit. */
  function enroll(target: Target, work: NewWork, limit: number) {
    return commitWrite(target, enrollLocked(target, work, limit));
  }

  /** Commit one report. */
  function record(target: Target, observation: WorkObservation) {
    return commitWrite(target, recordLocked(target, observation));
  }

  /**
   * Commit the cancellation of an attempt, unless the caller's judgement says that the attempt has
   * ended. It fails without a unit that could carry the mark.
   */
  function cancel(target: Target, rules: CancellationRules) {
    return commitWrite(target, cancelLocked(target, rules));
  }

  /** Read with one statement and no transaction, so that a caller can read inside its own. */
  function read(key: ExecutionKey) {
    return load(statements.ofExecution(key)).pipe(
      Effect.map(describeAttempts),
      Effect.mapError(unknownOperationOutcome),
    );
  }

  return {
    enroll,
    record,
    cancel,
    read,
  };
}
