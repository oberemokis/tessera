import type { OperationId } from "../core/vocabulary.ts";
import { releasesLease, type WorkDecision } from "./work.ts";

/** What Tessera saved about its own work, so that it can find exactly this work again. */
export type SavedBinding = {
  /** Name the adapter that started the session. Its session IDs mean nothing to another one. */
  readonly adapter: string;

  /** Identify the operation that started the work. */
  readonly operationId: typeof OperationId.Type;

  /** Supply the host's own session ID, saved before the prompt. A fork never has the same one. */
  readonly session: string;

  /** Identify the checkout that the lease covers. */
  readonly checkout: string;

  /** Supply the directory in which the session works. */
  readonly directory: string;

  /** Identify the checkpoint of the checked content. An absent key means there is none yet. */
  readonly candidate?: string;
};

/**
 * What one source reported during an inspection. An absent field was not reported.
 * Only Tessera itself reports the adapter, the checkout and the candidate.
 */
export type RecoveryFact = Partial<SavedBinding> & {
  /** Name the reporter for the record. The decision is the same for every source. */
  readonly source:
    /** The service of OpenCode. */
    | "opencode"
    /** The installation of Orca. */
    | "orca"
    /** The own records and checks of Tessera. */
    | "tessera";

  /** Name the native change that led to the report. */
  readonly event:
    /** A client found a session again. */
    | "reconnect"
    /** Something took the place of a session or checkout. */
    | "replacement"
    /** Nobody can prove that the earlier process ended. */
    | "exit-uncertain";
};

/** Name the field in which an inspection contradicts the saved binding. */
type MismatchReason =
  /** The work belongs to another adapter. */
  | "other-adapter"
  /** The work belongs to another operation. */
  | "other-operation"
  /** The host shows another session, such as a fork. */
  | "other-session"
  /** The lease covers another checkout. */
  | "other-checkout"
  /** The session works in another directory. */
  | "moved";

/** Say why a session is not attached again. */
type RefusalReason =
  /** A report contradicts the binding. */
  | MismatchReason
  /** No report contradicts the binding, but a needed match is missing. */
  | "unproven";

/** Say what an inspection proves about the checked content. */
type CandidateState =
  /** The content is still the checked one. */
  | "valid"
  /** A report names other content, so its checks and approvals no longer apply. */
  | "changed"
  /** Nothing proves either. */
  | "unproven";

/** What recovery may do with the session, the candidate and the lease. */
export type RecoveryDecision =
  /** The inspection proved that this is the saved work. */
  | {
      /** The session may be attached again. */
      readonly attach: "reattach";

      /** Only a refusal has a reason. */
      readonly reason?: never;

      /** The state of the candidate, which can have changed within the own work. */
      readonly candidate: CandidateState;

      /** Tell whether the lease may be released. */
      readonly release: boolean;
    }
  /** The inspection did not prove that this is the saved work. */
  | {
      /** The session must stay untouched. */
      readonly attach: "refuse";

      /** The first cause in the order of precedence. */
      readonly reason: RefusalReason;

      /** The state of the candidate, judged apart from the refusal. */
      readonly candidate: CandidateState;

      /** The lease stays, because the saved work may still go on elsewhere. */
      readonly release: false;
    };

/** A field that identifies the work. */
type IdentityField = Exclude<
  keyof SavedBinding,
  /** The candidate describes content, which may change within the same work. */
  "candidate"
>;

/** One field whose contradiction refuses the attachment. */
type MismatchRule = {
  /** The field to compare. */
  readonly field: IdentityField;

  /** The reason to report. */
  readonly reason: MismatchReason;
};

/** The rules in their order of precedence, because only the first reason is reported. */
const mismatchRules: readonly MismatchRule[] = [
  {
    field: "adapter",
    reason: "other-adapter",
  },
  {
    field: "operationId",
    reason: "other-operation",
  },
  {
    field: "session",
    reason: "other-session",
  },
  {
    field: "checkout",
    reason: "other-checkout",
  },
  {
    field: "directory",
    reason: "moved",
  },
];

// The adapter needs no match: the saved one stays in force until a report contradicts it.
/** The fields that need a positive match before the work counts as the saved one. */
const provenFields: readonly IdentityField[] = ["operationId", "session", "checkout", "directory"];

/** Tell whether any fact reports another value than the saved one. */
function hasForeignValue(
  saved: SavedBinding,
  facts: readonly RecoveryFact[],
  field: keyof SavedBinding,
) {
  /** Tell whether one fact contradicts the field. A missing value contradicts nothing. */
  function contradicts(fact: RecoveryFact) {
    const claim = fact[field];

    return claim !== undefined && claim !== saved[field];
  }

  return facts.some(contradicts);
}

/** Tell whether any fact reports exactly the saved value. */
function hasSavedValue(
  saved: SavedBinding,
  facts: readonly RecoveryFact[],
  field: keyof SavedBinding,
) {
  /** Tell whether one fact confirms the field. A missing value confirms nothing. */
  function confirms(fact: RecoveryFact) {
    const claim = fact[field];

    return claim !== undefined && claim === saved[field];
  }

  return facts.some(confirms);
}

/** Find the first reason in the order of the rules, whichever fact arrived first. */
function findMismatch(saved: SavedBinding, facts: readonly RecoveryFact[]) {
  /** Tell whether any fact contradicts the field of one rule. */
  function isBroken({ field }: MismatchRule) {
    return hasForeignValue(saved, facts, field);
  }

  return mismatchRules.find(isBroken)?.reason;
}

/** Tell whether the facts together match every field that needs a proof. */
function isProven(saved: SavedBinding, facts: readonly RecoveryFact[]) {
  /** Tell whether any fact confirms one field. */
  function isConfirmed(field: IdentityField) {
    return hasSavedValue(saved, facts, field);
  }

  return provenFields.every(isConfirmed);
}

/** Find the reason to refuse the attachment, or `undefined` if the work is the saved one. */
function findRefusalReason(
  saved: SavedBinding,
  facts: readonly RecoveryFact[],
): RefusalReason | undefined {
  // Matches cannot outweigh a contradiction, because a fork repeats most values of its origin.
  const mismatch = findMismatch(saved, facts);

  if (mismatch !== undefined) {
    return mismatch;
  }

  return isProven(saved, facts) ? undefined : "unproven";
}

/** Tell whether a fact can confirm content. A replacement can carry the old ID to other files. */
function canConfirmContent({ event }: RecoveryFact) {
  return event !== "replacement";
}

/** Tell whether a fact other than a replacement names the saved candidate. */
function hasConfirmedCandidate(saved: SavedBinding, facts: readonly RecoveryFact[]) {
  return hasSavedValue(saved, facts.filter(canConfirmContent), "candidate");
}

/** Judge the candidate by the reports about it alone, apart from the identity of the work. */
function judgeCandidate(saved: SavedBinding, facts: readonly RecoveryFact[]): CandidateState {
  // Without a saved checkpoint a reported one is neither the same nor another.
  if (saved.candidate === undefined) {
    return "unproven";
  }

  if (hasForeignValue(saved, facts, "candidate")) {
    return "changed";
  }

  return hasConfirmedCandidate(saved, facts) ? "valid" : "unproven";
}

/** Tell whether a fact leaves open that the earlier process can still write. */
function isExitUncertain({ event }: RecoveryFact) {
  return event === "exit-uncertain";
}

/** Tell whether the proven work has ended and no writer can remain in its checkout. */
function mayRelease(facts: readonly RecoveryFact[], work: WorkDecision) {
  return releasesLease(work) && !facts.some(isExitUncertain);
}

/** Leave the session alone and keep the lease. */
function refuse(reason: RefusalReason, candidate: CandidateState): RecoveryDecision {
  return {
    attach: "refuse",
    reason,
    candidate,
    release: false,
  };
}

/** Attach the saved work again. */
function reattach(candidate: CandidateState, release: boolean): RecoveryDecision {
  return {
    attach: "reattach",
    candidate,
    release,
  };
}

/**
 * Decide what recovery may do after a native change, in the same way for every host.
 * @param saved Binding that Tessera saved before the prompt.
 * @param facts Reports of one inspection. Their order does not matter.
 * @param work Decision about the native work of the attempt.
 * @returns Whether to attach the session, the state of the candidate and the fate of the lease.
 */
export function decideRecovery(
  saved: SavedBinding,
  facts: readonly RecoveryFact[],
  work: WorkDecision,
): RecoveryDecision {
  const candidate = judgeCandidate(saved, facts);

  const refusalReason = findRefusalReason(saved, facts);

  if (refusalReason !== undefined) {
    return refuse(refusalReason, candidate);
  }

  return reattach(candidate, mayRelease(facts, work));
}
