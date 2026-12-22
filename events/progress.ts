import { Schema as S } from "effect";
import { Key } from "../core/guided.ts";
import { DomainEvent } from "../core/vocabulary.ts";

const { projectId, runId, executionId } = Key.fields;

/** Report execution status as running, waiting, approved, succeeded, failed, or cancelled. */
const status = S.Literals([
  /** Report an execution currently in progress. */
  "running",
  /** Report an execution that awaits an approval decision. */
  "waiting",
  /** Report that the execution has received approval. */
  "approved",
  /** Report that the execution completed successfully. */
  "succeeded",
  /** Report that the execution ended in failure. */
  "failed",
  /** Report that cancellation ended the execution. */
  "cancelled",
]);

/** Supply a versioned position with project ID, run ID, and positive sequence number. */
const position = {
  /** Use version 1 for run progress positions. */
  schemaVersion: S.Literal(1),

  /** Identify the project that owns the run. */
  projectId,

  /** Identify the run whose progress this position tracks. */
  runId,

  /** Supply a positive integer sequence number for the committed run position. */
  sequence: S.Int.check(S.isGreaterThan(0)),
};

/** Identify a run using its project and run identifiers. */
export type RunKey = Pick<
  Key,
  /** Specify the project that scopes the run identifier. */
  | "projectId"
  /** Select the run within the specified project. */
  | "runId"
>;

/** A single committed run version, independent of the guided workflow's step cursor. */
export const Snapshot = S.Struct({
  /** Supply the snapshot's format version, project, run, and committed sequence number. */
  ...position,

  /** Supply a nonempty cursor for resuming from this snapshot. */
  cursor: S.NonEmptyString,

  /** List at least one execution with its identifier and status. */
  executions: S.NonEmptyArray(
    S.Struct({
      /** Identify the execution whose status this entry reports. */
      executionId,
      /** Report the execution's status at this committed run position. */
      status,
    }),
  ),
});

/** Receive a committed run view with its position, cursor, and execution statuses. */
export type Snapshot = typeof Snapshot.Type;

/** Extract the tag that distinguishes each domain event type. */
function domainEventTag(member: (typeof DomainEvent.members)[number]) {
  return member.fields._tag;
}

/** Derive the permitted tags from the event variants. */
function domainEventTags() {
  return DomainEvent.members.map(domainEventTag);
}

/** Publish the fact type and its position, never approval inputs, reasons or evidence. */
export const Change = S.Struct({
  /** Supply the change's format version, project, run, and committed sequence number. */
  ...position,

  /** Identify which execution the change concerns. */
  executionId,

  /** Specify which domain event type the change reports. */
  kind: S.Union(domainEventTags()),
});

/** Receive the position, execution ID, and event type without approval inputs, reasons, or evidence. */
export type Change = typeof Change.Type;

/** Only frames that advance or replace the view have an SSE ID. */
export const ProgressFrame = S.Union([
  /** Replace the run view with a complete snapshot and its resume ID. */
  S.Struct({
    /** Identify this frame as a full run snapshot. */
    event: S.Literal("snapshot"),

    /** Provide a nonempty event ID for resuming from this snapshot. */
    id: S.NonEmptyString,

    /** Send the committed run snapshot as JSON text. */
    data: S.fromJsonString(Snapshot),
  }),

  /** Advance the run view with a single change and its resume ID. */
  S.Struct({
    /** Identify this frame as an incremental progress update. */
    event: S.Literal("progress"),

    /** Provide a nonempty event ID for resuming after this change. */
    id: S.NonEmptyString,

    /** Send one run change as JSON text. */
    data: S.fromJsonString(Change),
  }),

  /** Signal readiness without advancing the run position or supplying an event ID. */
  S.Struct({
    /** Identify this frame as a stream readiness signal. */
    event: S.Literal("ready"),
    /** Send an empty JSON object with the readiness signal. */
    data: S.fromJsonString(S.Struct({})),
  }),
]);

/** Snapshots replace the run view, progress updates advance it, and readiness leaves it unchanged. */
export type ProgressFrame = typeof ProgressFrame.Type;

/**
 * Format a stream position, independent of the caller's access rights.
 * @param run Project and run identifiers, both free of colons.
 * @param sequence Event number, or zero for the position before the first change.
 * @returns A project:run:sequence cursor.
 */
export function cursor(run: RunKey, sequence: number) {
  return `${run.projectId}:${run.runId}:${sequence}`;
}

/**
 * Check canonical form and run identity before sending or accepting a resume header.
 * @param run Requested stream identity.
 * @param id Untrusted resume cursor.
 * @returns A nonnegative safe integer, or undefined for a malformed or foreign cursor.
 */
export function cursorPosition(run: RunKey, id: string) {
  const sequence = Number(id.slice(id.lastIndexOf(":") + 1));

  /** The parsed cursor sequence is negative or not a safe integer. */
  function isNegativeOrUnsafeSequence() {
    return !Number.isSafeInteger(sequence) || sequence < 0;
  }

  if (isNegativeOrUnsafeSequence()) {
    return undefined;
  }

  return cursor(run, sequence) === id ? sequence : undefined;
}

/**
 * The server also rejects positions beyond its committed head.
 * @param head Latest committed snapshot of the requested run.
 * @param id Untrusted resume cursor.
 * @returns The position to resume after, or undefined for an unusable cursor.
 */
export function resumeAfter(head: Snapshot, id: string) {
  const sequence = cursorPosition(head, id);

  /** The cursor canonically identifies this run at or before its latest committed sequence. */
  function isValidResumeCursor() {
    return sequence !== undefined && sequence <= head.sequence;
  }

  return isValidResumeCursor() ? sequence : undefined;
}

/**
 * Reject a frame if its payload and the requested stream do not agree on the cursor.
 * @param run Requested stream identity.
 * @param data Snapshot or change carried by the frame.
 * @param id Event identifier supplied by the stream.
 * @returns True if either identity fails to reproduce the event identifier.
 */
export function mismatchedCursor(
  run: RunKey,
  data:
    /** A complete committed view. */
    | Snapshot
    /** One incremental event. */
    | Change,
  id: string,
) {
  return id !== cursor(data, data.sequence) || id !== cursor(run, data.sequence);
}
