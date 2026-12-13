import { Schema as S } from "effect";
import { Key } from "../core/guided.ts";
import { DomainEvent } from "../core/vocabulary.ts";

const { projectId, runId, executionId } = Key.fields;
const status = S.Literals(["running", "waiting", "approved", "succeeded", "failed", "cancelled"]);
const position = {
  schemaVersion: S.Literal(1),
  projectId,
  runId,
  sequence: S.Int.check(S.isGreaterThan(0)),
};

export type RunKey = Pick<Key, "projectId" | "runId">;

/** A single committed run version, independent of the guided workflow's step cursor. */
export const Snapshot = S.Struct({
  ...position,
  cursor: S.NonEmptyString,
  executions: S.NonEmptyArray(S.Struct({ executionId, status })),
});
export type Snapshot = typeof Snapshot.Type;

/** Publish the fact type and its position, never approval inputs, reasons or evidence. */
export const Change = S.Struct({
  ...position,
  executionId,
  kind: S.Union(DomainEvent.members.map((member) => member.fields._tag)),
});
export type Change = typeof Change.Type;

/** Only frames that advance or replace the view have an SSE ID. */
export const ProgressFrame = S.Union([
  S.Struct({
    event: S.Literal("snapshot"),
    id: S.NonEmptyString,
    data: S.fromJsonString(Snapshot),
  }),
  S.Struct({ event: S.Literal("progress"), id: S.NonEmptyString, data: S.fromJsonString(Change) }),
  S.Struct({ event: S.Literal("ready"), data: S.fromJsonString(S.Struct({})) }),
]);
export type ProgressFrame = typeof ProgressFrame.Type;

/** Identifiers exclude colons. A cursor names a position, not an access grant. */
export function cursor(run: RunKey, sequence: number) {
  return `${run.projectId}:${run.runId}:${sequence}`;
}

/** Reject foreign, future and noncanonical positions before consulting replay history. */
export function resumeAfter(head: Snapshot, id: string) {
  const sequence = Number(id.slice(id.lastIndexOf(":") + 1));
  if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence > head.sequence) return undefined;

  return cursor(head, sequence) === id ? sequence : undefined;
}
