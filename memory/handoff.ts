import { Schema as S } from "effect";
import { Command, OperationId } from "../core/vocabulary.ts";

const text = S.String.check(S.isPattern(/\S/u));
const input = S.Struct({
  kind: S.Literal("input"),
  instruction: text,
  decisions: S.Array(text),
  criteria: S.Array(text).check(S.isMinLength(1)),
  work: S.Array(text),
});
const begin = S.Struct({ kind: S.Literal("begin"), operation: OperationId, criterion: text });
const ref = S.Struct({
  ownerId: Command.members[0].fields.actorId,
  digest: S.String.check(S.isPattern(/^[a-f0-9]{64}$/u)),
});
const settle = S.Struct({
  kind: S.Literal("settle"),
  operation: OperationId,
  outcome: S.Literals(["passed", "failed", "absent"]),
  ref,
});

/** Full replacement inputs and definitive observations only. Unknown outcomes stay pending. */
export const Event = S.Union([input, begin, settle]);
type Event = typeof Event.Type;
type Active = typeof begin.Type & { revision: number };
type Evidence = typeof settle.Type & { revision: number; criterion: string };

/** Private replay state. The revision is the sequence of the latest accepted input. */
export type Handoff = {
  version: number;
  revision: number;
  input: typeof input.Type | undefined;
  pending: Active | undefined;
  evidence: readonly Evidence[];
};

export const empty: Handoff = {
  version: 0,
  revision: 0,
  input: undefined,
  pending: undefined,
  evidence: [],
};

function open(state: Handoff, event: typeof begin.Type) {
  if (state.pending || !state.input?.criteria.includes(event.criterion)) return;
  if (state.evidence.some((item) => item.operation === event.operation)) return;

  return { ...state, pending: { ...event, revision: state.revision } };
}

function close(state: Handoff, event: typeof settle.Type) {
  const active = state.pending;
  if (!active || active.operation !== event.operation) return;

  // Each receipt identifies one operation, even when two checks produce the same verdict.
  if (state.evidence.some((item) => item.ref.digest === event.ref.digest)) return;

  const record = { ...event, revision: active.revision, criterion: active.criterion };

  return { ...state, pending: undefined, evidence: [...state.evidence, record] };
}

/** Corrections never transfer ownership of a pending result to the newer input. */
export function advance(prior: Handoff, event: Event): Handoff | undefined {
  const version = prior.version + 1;
  const state = { ...prior, version };

  switch (event.kind) {
    case "input":
      if (new Set(event.criteria).size !== event.criteria.length) return;

      return { ...state, revision: version, input: event };
    case "begin":
      return open(state, event);
    case "settle":
      return close(state, event);
  }
}

/** Only the last observation per criterion in the current revision can discharge work. */
export function current(state: Handoff) {
  const latest = new Map<string, Evidence>();
  for (const record of state.evidence) {
    if (record.revision === state.revision) latest.set(record.criterion, record);
  }

  const outstanding =
    state.input?.criteria.filter((id) => latest.get(id)?.outcome !== "passed") ?? [];

  return { outstanding, records: [...latest.values()] };
}
