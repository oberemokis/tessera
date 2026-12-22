import { Schema as S } from "effect";
import { ArtifactReference, OperationId } from "../core/vocabulary.ts";

/** Supply text containing at least one non-whitespace character. */
const text = S.String.check(S.isPattern(/\S/u));

/** Supply a complete replacement with an instruction, decisions, criteria, and work items. */
const input = S.Struct({
  /** Identify the event as a full replacement of handoff input. */
  kind: S.Literal("input"),

  /** Supply a nonblank instruction for the handoff. */
  instruction: text,

  /** List nonblank decisions or supply an empty list. */
  decisions: S.Array(text),

  /** Supply at least one nonblank criterion for the handoff. */
  criteria: S.Array(text).check(S.isMinLength(1)),

  /** List nonblank work items or supply an empty list. */
  work: S.Array(text),
});

/** Supply an operation ID and a nonblank criterion to begin assessment. */
const begin = S.Struct({
  /** Identify the event as the start of an operation. */
  kind: S.Literal("begin"),
  /** Identify the operation that will assess the criterion. */
  operation: OperationId,
  /** Name the criterion to assess using nonblank text. */
  criterion: text,
});

/** Supply an operation ID, definitive outcome, and receipt reference. */
const settle = S.Struct({
  /** Identify the event as settling an operation. */
  kind: S.Literal("settle"),

  /** Identify the pending operation this outcome settles. */
  operation: OperationId,

  /** Report a pass, a failure, or a confirmed absence. */
  outcome: S.Literals([
    /** A pass satisfies the criterion when it is the current revision's latest assessment. */
    "passed",
    /** A failure settles the operation without satisfying the criterion. */
    "failed",
    /** Report a confirmed absence rather than an unknown outcome. */
    "absent",
  ]),

  /** Reference the outcome's receipt by owner ID and digest. */
  ref: ArtifactReference,
});

/** Full replacement inputs and definitive observations only. Unknown outcomes stay pending. */
export const Event = S.Union([
  /** Replace the entire handoff input without reassigning pending work. */
  input,
  /** Start assessing a criterion under the current input revision. */
  begin,
  /** Record a definitive outcome for the pending operation. */
  settle,
]);

/** Submit replacement input, start an operation, or report its definitive outcome. */
type Event = typeof Event.Type;

/** A pending operation retains its ID, criterion, and starting input revision. */
type Active = typeof begin.Type & {
  /** The revision identifies the input in effect when the operation began. */
  revision: number;
};

/** Evidence links an operation's outcome and receipt to its original revision and criterion. */
type Evidence = typeof settle.Type & {
  /** The revision identifies which input owns the recorded outcome. */
  revision: number;
  /** The criterion names what the operation set out to assess. */
  criterion: string;
};

/** Private replay state. The revision is the sequence of the latest accepted input. */
export type Handoff = {
  /** The version counts accepted events since the initial empty handoff. */
  version: number;

  /** The revision tracks the latest accepted input's sequence number, starting at zero. */
  revision: number;

  /** The handoff holds the latest accepted input, if any. */
  input:
    /** The latest input supplies the instruction, decisions, criteria, and work items. */
    | typeof input.Type
    /** The handoff has not yet accepted any input. */
    | undefined;

  /** The handoff tracks at most one operation awaiting a definitive outcome. */
  pending:
    /** The pending operation identifies its criterion and original input revision. */
    | Active
    /** No operation currently awaits a definitive outcome. */
    | undefined;

  /** Callers receive a read-only history of settled operations across input revisions. */
  evidence: readonly Evidence[];
};

export const empty: Handoff = {
  version: 0,
  revision: 0,
  input: undefined,
  pending: undefined,
  evidence: [],
};

/** Start an operation only with a listed criterion, unused ID, and no pending operation. */
function open(state: Handoff, event: typeof begin.Type) {
  /** An operation awaits settlement or no current input lists the requested criterion. */
  function operationPendingOrCriterionMissing() {
    return state.pending || !state.input?.criteria.includes(event.criterion);
  }

  if (operationPendingOrCriterionMissing()) {
    return;
  }

  /** Determine whether this evidence record carries the proposed operation ID. */
  function matchesSettledOperation(item: Evidence) {
    return item.operation === event.operation;
  }

  /** Look up a settled operation in the current evidence. */
  function hasSettledEvidence() {
    return state.evidence.some(matchesSettledOperation);
  }

  if (hasSettledEvidence()) {
    return;
  }

  return {
    ...state,
    pending: {
      ...event,
      revision: state.revision,
    },
  };
}

/** Settle only the matching pending operation with a previously unused receipt digest. */
function close(state: Handoff, event: typeof settle.Type) {
  const active = state.pending;

  if (!active) {
    return;
  }

  if (active.operation !== event.operation) {
    return;
  }

  // Each receipt identifies one operation, even when two checks produce the same verdict.

  /** Determine whether the recorded and incoming receipts share a digest. */
  function matchesReceiptDigest(item: Evidence) {
    return item.ref.digest === event.ref.digest;
  }

  /** Check the receipt digest against the current evidence. */
  function hasMatchingReceipt() {
    return state.evidence.some(matchesReceiptDigest);
  }

  if (hasMatchingReceipt()) {
    return;
  }

  const record = {
    ...event,
    // Crediting the current revision would pass a correction the operation never tested.
    revision: active.revision,
    criterion: active.criterion,
  };

  return {
    ...state,
    pending: undefined,
    evidence: [...state.evidence, record],
  };
}

/** Replace the criteria without changing which input owns an in-flight operation. */
function replaceInput(state: Handoff, event: typeof input.Type) {
  if (new Set(event.criteria).size !== event.criteria.length) {
    return;
  }

  return {
    ...state,
    revision: state.version,
    input: event,
  };
}

/** Corrections never transfer ownership of a pending result to the newer input. */
export function advance(
  prior: Handoff,
  event: Event,
):
  /** Each accepted event advances the returned handoff's version by one. */
  | Handoff
  /** Callers receive no updated handoff for a rejected event. */
  | undefined {
  const version = prior.version + 1;

  const state = {
    ...prior,
    version,
  };

  switch (event.kind) {
    case "input":
      return replaceInput(state, event);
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
    if (record.revision === state.revision) {
      latest.set(record.criterion, record);
    }
  }

  /** Keep a criterion unless its latest observation in this revision passed. */
  function lacksCurrentPass(id: string) {
    return latest.get(id)?.outcome !== "passed";
  }

  /** Select specified criteria with no current passing observation. */
  function outstandingCriteria() {
    return state.input?.criteria.filter(lacksCurrentPass);
  }

  const outstanding = outstandingCriteria() ?? [];

  return {
    outstanding,
    records: [...latest.values()],
  };
}
