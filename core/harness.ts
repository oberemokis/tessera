import { Data, Schema as S } from "effect";
import { Command, DomainEvent, OperationId, StageId } from "./vocabulary.ts";

const { projectId, runId, executionId } = Command.members[0].fields;
const digest = DomainEvent.members[1].fields.inputDigest;
const revision = S.String.check(S.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u));
const text = S.String.check(S.isPattern(/\S/u), S.isMaxLength(4096));
const count = (max: number) => S.Int.check(S.isBetween({ minimum: 0, maximum: max }));
const positive = (max: number) => count(max).check(S.isGreaterThan(0));

/** One composable route within a running journal execution. */
export const HarnessKey = S.Struct({ projectId, runId, executionId });
export type HarnessKey = typeof HarnessKey.Type;

export const HarnessTicket = S.Struct({
  ...HarnessKey.fields,
  digest,
  cursor: S.Int.check(S.isGreaterThan(0)),
});
export type HarnessTicket = typeof HarnessTicket.Type;

export const agentGrants = ["loadSession", "dispatch", "observe", "requestCancellation"] as const;
const grant = S.Literals(["check", ...agentGrants]);
const node = {
  // The ID becomes part of an indexed operation key.
  id: StageId.check(S.isMaxLength(128)),
  parent: S.NullOr(StageId),
  input: S.NullOr(StageId),
  when: S.Literals(["always", "selected"]),
  failure: S.Literals(["block", "continue"]),
  units: positive(128),
  grants: S.Array(grant).check(S.isUnique()),
};
const leaf = { ...node, maxAttempts: positive(9) };

const Stage = S.Union([
  S.TaggedStruct("sequence", { ...node, result: StageId }),
  S.TaggedStruct("check", { ...leaf, rule: text }),
  S.TaggedStruct("agent", { ...leaf, instructions: text }),
]);
export type Stage = typeof Stage.Type;
export type Leaf = Exclude<Stage, { _tag: "sequence" }>;

/** Stage order is sibling order; a null input inherits the enclosing binding. */
export const HarnessPlan = S.Struct({
  schemaVersion: S.Literal(1),
  ...HarnessKey.fields,
  objective: S.Struct({
    revision,
    brief: text,
    selected: S.Array(StageId).check(S.isUnique()),
  }),
  bounds: S.Struct({
    depth: count(8),
    children: count(64),
    concurrency: S.Literal(1),
    timeoutMs: positive(86400000),
    retries: count(8),
  }),
  stages: S.NonEmptyArray(Stage).check(S.isMaxLength(65)),
});
export type HarnessPlan = typeof HarnessPlan.Type;

/** A trusted decision identifies either an accepted artifact or diagnostic evidence. */
export const Verdict = S.Struct({
  status: S.Literals(["passed", "failed", "retry"]),
  reference: text,
});
export type Verdict = typeof Verdict.Type;

/** A checked reference identifies the producing attempt and the input revision. */
export const Output = S.Struct({
  schemaVersion: S.Literal(1),
  revision,
  producer: StageId,
  operationId: OperationId,
  reference: text,
});
export type Output = typeof Output.Type;

const attempt = {
  stageId: StageId,
  operationId: OperationId,
  number: positive(9),
  input: S.NullOr(Output),
  feedback: S.NullOr(text),
};
const assigned = { ...attempt, session: text };

const stopReason = S.NullOr(S.Literals(["timeout", "cancelled"]));

const Attempt = S.Union([
  S.TaggedStruct("check", attempt),
  S.TaggedStruct("open", attempt),
  S.TaggedStruct("locate", attempt),
  S.TaggedStruct("send", assigned),
  S.TaggedStruct("observe", assigned),
  S.TaggedStruct("interrupt", assigned),
  S.TaggedStruct("cancelling", assigned),
  S.TaggedStruct("draining", assigned),
  S.TaggedStruct("done", {
    ...attempt,
    session: S.NullOr(text),
    observation: S.NullOr(text),
    verdict: S.NullOr(Verdict),
    stopped: stopReason,
  }),
]);
export type Attempt = typeof Attempt.Type;
export type Pending = Exclude<Attempt, { _tag: "done" }>;

export const Progress = S.Struct({
  stop: stopReason,
  attempts: S.Array(Attempt).check(S.isMaxLength(128)),
});
export type Progress = typeof Progress.Type;

export type HarnessRun = {
  ticket: HarnessTicket;
  plan: HarnessPlan;
  registration: string;
  deadline: number;
  progress: Progress;
};

export class HarnessBlocked extends Data.TaggedError("HarnessBlocked")<{
  readonly reason: "Denied" | "Invalid" | "Stale" | "Uncertain";
}> {}

/** Evaluate synchronously without effects. A runtime observation is never a verdict. */
export type Evaluation = {
  objective: HarnessPlan["objective"];
  stage: Leaf;
  attempt: Pending;
  observation: string | null;
};
