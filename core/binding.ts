import { Schema as S } from "effect";
import { DomainEvent } from "./vocabulary.ts";

/** Name the only adapter that could have served runs recorded without a binding. */
export const legacyAdapter = "opencode";

/** Supply text containing at least one character other than whitespace. */
const text = S.String.check(S.isPattern(/\S/u));

/** Supply nonblank names without duplicates. An empty list means that none apply. */
const uniqueNames = S.Array(text).check(S.isUnique());

/** Match the digest format used by the approval request in the journal. */
const digest = DomainEvent.members[1].fields.inputDigest;

/** Identify the contract an implementation must satisfy. Versions match exactly, never by range. */
export const ContractRef = S.Struct({
  /** Supply the nonblank contract name that stages and adapters share. */
  id: text,

  /** Supply the exact contract version. Another version is a different contract. */
  version: text,
});

/** Identify the contract that every agent executor implements. */
export const agentContract = {
  id: "agent-execution",
  version: "1",
} as const;

/** Name the only stage that runs an agent in the guided route. */
export const agentStage = "implement";

/** Record why this adapter won, so a later settings edit cannot rewrite the reason. */
export const Origin = S.Union([
  /** The stage itself named the adapter. */
  S.TaggedStruct("stage", {
    /** List the settings locations that supplied the stage's choice. */
    from: S.NonEmptyArray(text),
  }),

  /** The stage named no adapter, so the configured default applied. */
  S.TaggedStruct("default", {
    /** List the settings locations that supplied the default. */
    from: S.NonEmptyArray(text),
  }),

  /** Neither the stage nor the settings named an adapter, and legacy use was allowed. */
  S.TaggedStruct("legacy", {}),
]);

/** Fix one stage's adapter choice before any external work, independently of the client. */
export const Binding = S.Struct({
  /** Name the stage that owns this choice. */
  stage: text,

  /** Identify the contract the adapter serves for this stage. */
  contract: ContractRef,

  /** Name the selected adapter. Recall never substitutes another one. */
  adapter: text,

  /** Record which input selected the adapter. */
  origin: Origin,

  /** List the capabilities the stage cannot run without. */
  required: uniqueNames,

  /** List the capabilities the stage would use if present. */
  optional: uniqueNames,

  /** List the optional capabilities the adapter declared absent at selection. */
  gaps: uniqueNames,

  /** Supply the SHA-256 fingerprint of the adapter's non-secret identity. */
  settings: digest,
});

/** Receive one stage's recorded adapter choice. */
export type Binding = typeof Binding.Type;

/** Identify the slot a binding fills, whichever adapter fills it. */
function bindingSlot({ stage, contract }: Binding) {
  return JSON.stringify([stage, contract.id]);
}

/** Reject two choices for one stage and contract, which would make recall ambiguous. */
function hasDistinctSlots(bindings: readonly Binding[]) {
  return new Set(bindings.map(bindingSlot)).size === bindings.length;
}

/** Supply at most one binding for each pair of stage and contract identifier. */
export const Bindings = S.Array(Binding).check(S.makeFilter(hasDistinctSlots));

/** The binding selects the executor for the guided route's agent work. */
function bindsAgentStage({ stage, contract }: Binding) {
  return stage === agentStage && contract.id === agentContract.id;
}

/** Find a guided run's recorded choice of executor. A tool's binding never matches. */
export function agentBinding(bindings: readonly Binding[]) {
  return bindings.find(bindsAgentStage);
}

/** Receive one operation from an adapter's own store, without provider-specific fields. */
export type SavedOperation = {
  /** Identify the operation that reserved this record. */
  readonly operationId: string;

  /** Receive the external session attached to the operation. */
  readonly session:
    /** The store holds the opaque identifier of the attached session. */
    | string
    /** The operation reserved a record but never attached a session. */
    | null;

  /** Distinguish a claimed submission from a reservation. A claim does not prove delivery. */
  readonly submitted: boolean;
};

/** Classify the evidence linking a run without a binding to its original operation. */
export type Association =
  /** Exactly one legacy record matches, and no other store holds the operation. */
  | "unambiguous"
  /** No legacy record or attached session identifies the original work. */
  | "missing"
  /** The stores or the cursor disagree about the original work. */
  | "conflicting";

/** Describe the operation the saved cursor expects to find. */
type ExpectedOperation = {
  /** Identify the operation that the cursor started. */
  readonly operationId: string;

  /** Supply the session recorded by the cursor. */
  readonly session:
    /** The cursor saved this opaque session identifier. */
    | string
    /** The cursor stopped before it learned a session. */
    | null;
};

/** Keep only the records one store holds for the requested operation. */
function recordsOf(saved: readonly SavedOperation[], operationId: string) {
  /** The record belongs to the requested operation. */
  function belongsToOperation(record: SavedOperation) {
    return record.operationId === operationId;
  }

  return saved.filter(belongsToOperation);
}

/** Report whether any store other than the legacy one also holds the operation. */
function isClaimedElsewhere(
  records: ReadonlyMap<string, readonly SavedOperation[]>,
  operationId: string,
) {
  /** Another adapter's store contains the same operation. */
  function isForeignClaim([adapter, saved]: readonly [string, readonly SavedOperation[]]) {
    return adapter !== legacyAdapter && recordsOf(saved, operationId).length > 0;
  }

  return [...records].some(isForeignClaim);
}

/** Report whether the store names a session other than the one the cursor saved. */
function contradictsCursor(expected: ExpectedOperation["session"], stored: string) {
  return expected !== null && expected !== stored;
}

/** Compare the stored session with the cursor, treating an absent session as missing evidence. */
function classifySession(
  expected: ExpectedOperation["session"],
  stored: SavedOperation["session"] | undefined,
): Association {
  // A damaged copy can hold an empty identifier, which names no session just as null does.
  if (!stored) {
    return "missing";
  }

  if (contradictsCursor(expected, stored)) {
    return "conflicting";
  }

  return "unambiguous";
}

/**
 * Decide whether stored records identify the original operation of a run without a binding.
 * @param expected Operation and optional session held by the saved cursor.
 * @param records Saved operations grouped by adapter ID, covering every registered store.
 * @returns "unambiguous" only when observing the legacy session is safe. Block on any other result.
 */
export function classifyLegacy(
  expected: ExpectedOperation,
  records: ReadonlyMap<string, readonly SavedOperation[]>,
): Association {
  // A second claim outweighs a perfect legacy match: either session could hold the real work.
  if (isClaimedElsewhere(records, expected.operationId)) {
    return "conflicting";
  }

  const saved = recordsOf(records.get(legacyAdapter) ?? [], expected.operationId);

  if (saved.length > 1) {
    return "conflicting";
  }

  return classifySession(expected.session, saved[0]?.session);
}
