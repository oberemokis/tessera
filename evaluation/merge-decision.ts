import { isDeepStrictEqual } from "node:util";
import {
  enforcementRefusal,
  type MergeAdoption,
  type MergeMethod,
  type MergeReason,
  type TargetRules,
} from "../policies/change-merge.ts";
import type { Review, Section, Thread } from "../runtime/change-inspection.ts";
import type { GateResult } from "./change-gate.ts";

/** Name exactly what an approval covers. Any difference needs a new approval. */
export type MergeCandidate = {
  /** Identify the change within the target repository. */
  readonly change: string;

  /** Supply the newest commit of the change. */
  readonly head: string;

  /** Supply the short name of the branch that would receive the change. */
  readonly targetBranch: string;

  /** Supply the newest commit of that branch. */
  readonly targetTip: string;

  /** Name how the change would enter the branch. */
  readonly method: MergeMethod;

  /** Supply the SHA-256 digest of the rules that the host enforces. */
  readonly rulesDigest: string;

  /** List the IDs of the reviews that approve the head, sorted as text. */
  readonly reviews: readonly string[];
};

/** Receive the present state of a change and its target, in the same words for every provider. */
export type MergeView = {
  /** Identify the change within the target repository. */
  readonly change: string;

  /** Say whether the change can still enter its target. */
  readonly state:
    /** The change waits for a merge. */
    | "open"
    /** The change ended without a merge. */
    | "closed"
    /** The change is in its target. */
    | "merged";

  /** State whether the author still marks the change as unfinished. */
  readonly draft: boolean;

  /** Say whether the head and the target merge without a conflict. */
  readonly mergeable:
    /** The host computed the answer. */
    | boolean
    /** The host has not computed an answer. */
    | null;

  /** Receive the newest commit of the change. */
  readonly head: string;

  /** Receive the short name of the branch that would receive the change now. */
  readonly targetBranch: string;

  /** Receive the newest commit of that branch. */
  readonly targetTip: string;

  /** State whether the head contains the newest commit of that branch. */
  readonly containsTip: boolean;

  /** Receive the reviews and whether all of them were read. */
  readonly reviews: Section<Review>;

  /** Receive the discussions of the files and whether all of them were read. */
  readonly discussions: Section<Thread>;

  /** Receive the judgement of the checks that the decision requires. */
  readonly gate: GateResult;

  /** Receive the active rules of the target branch. */
  readonly rules: TargetRules;
};

/** Receive the decision about one view. */
export type MergeVerdict =
  /** The change may be merged exactly as the candidate says. */
  | {
      /** Select a permitted merge. */
      readonly ready: true;

      /** Receive what an approval has to cover. */
      readonly candidate: MergeCandidate;
    }
  /** The change may not be merged. */
  | {
      /** Select a refusal. */
      readonly ready: false;

      /** Receive the first reason in the fixed order. */
      readonly reason: MergeReason;
    };

/** Receive what one part of the decision says. */
type Refusal =
  /** The merge is refused for this reason. */
  | MergeReason
  /** This part has nothing against the merge. */
  | undefined;

/** Detect a part that was not read completely, so a missing item proves nothing. */
function isIncomplete({ coverage }: Section<unknown>) {
  return coverage !== "complete";
}

/** Refuse a change that is no longer open or that its author has not finished. */
function stateRefusal({ state, draft }: MergeView): Refusal {
  if (state === "merged") {
    return "mergedElsewhere";
  }

  if (state === "closed") {
    return "closed";
  }

  return draft ? "draft" : undefined;
}

/** Refuse another branch than the adopted one, and rules that do not enforce the decision. */
function targetRefusal({ targetBranch, rules }: MergeView, adoption: MergeAdoption): Refusal {
  // A change can be redirected after the decision was found, and the decision names one branch.
  if (targetBranch !== adoption.targetBranch) {
    return "notAdopted";
  }

  return enforcementRefusal(adoption, rules);
}

/** Refuse a head that conflicts with the target or lacks its tip. */
function headRefusal({ mergeable, containsTip }: MergeView): Refusal {
  if (mergeable === null) {
    return "unreachable";
  }

  if (!mergeable) {
    return "conflict";
  }

  return containsTip ? undefined : "behind";
}

/**
 * List the decisions that replace an earlier one of the same account, from lenient to strict. Like
 * on GitHub, a dismissed review replaces what the account said before, also a request for changes.
 */
const decisions: readonly Review["decision"][] = ["approved", "dismissed", "changesRequested"];

/** Detect a review that decides something. A comment or a pending review withdraws nothing. */
function isDeciding({ decision }: Review) {
  return decisions.includes(decision);
}

/** Detect a decision without a time. Nobody can tell whether it is the newest one. */
function isUndated(review: Review) {
  return isDeciding(review) && review.submittedAt === null;
}

/** Supply the time of a review. An undated decision is refused before its time matters. */
function timeOf({ submittedAt }: Review) {
  return submittedAt ?? 0;
}

/** Detect a review that replaces what stands. At equal times the stricter decision stands. */
function supersedes(
  next: Review,
  previous:
    /** The account decided this before. */
    | Review
    /** The account decided nothing before. */
    | undefined,
) {
  if (previous === undefined) {
    return true;
  }

  if (timeOf(next) === timeOf(previous)) {
    return decisions.indexOf(next.decision) > decisions.indexOf(previous.decision);
  }

  return timeOf(next) > timeOf(previous);
}

/** Keep the newest decision of each account, in any order of the reviews. */
function standingReviews(reviews: readonly Review[]): readonly Review[] {
  const standing = new Map<string, Review>();

  for (const review of reviews.filter(isDeciding)) {
    // A deleted account has no ID, so its reviews cannot be grouped and approve nothing.
    if (review.author === null) {
      continue;
    }

    if (supersedes(review, standing.get(review.author.id))) {
      standing.set(review.author.id, review);
    }
  }

  return [...standing.values()];
}

/** Detect a request for changes. A new head does not withdraw it, so its commit is ignored. */
function requestsChanges({ decision }: Review) {
  return decision === "changesRequested";
}

/** Detect a request of a deleted account. No later review can be matched with it, so it stands. */
function isAnonymousRequest(review: Review) {
  return review.author === null && requestsChanges(review);
}

/** Detect a request for changes that nobody withdrew. */
function hasOpenRequest(reviews: readonly Review[]) {
  return reviews.some(isAnonymousRequest) || standingReviews(reviews).some(requestsChanges);
}

/** List the approvals that count for the present head, at most one for each account. */
function currentApprovals({ reviews, head }: MergeView): readonly Review[] {
  /** Match an approval of this head. The head can move after the reviews were marked as stale. */
  function approvesHead({ decision, stale, citation }: Review) {
    return decision === "approved" && !stale && citation.revision === head;
  }

  return standingReviews(reviews.items).filter(approvesHead);
}

/** Detect reviews that prove nothing, because one is missing or has no place in the order. */
function isUnusable(reviews: Section<Review>) {
  return isIncomplete(reviews) || reviews.items.some(isUndated);
}

/** Refuse unusable reviews, an open request for changes and too few approvals. */
function reviewRefusal(view: MergeView, { approvals }: MergeAdoption): Refusal {
  const { reviews } = view;

  if (isUnusable(reviews)) {
    return "unreachable";
  }

  if (hasOpenRequest(reviews.items)) {
    return "review";
  }

  return currentApprovals(view).length < approvals ? "review" : undefined;
}

/** Detect a discussion that is known to be open. The rules of the host cover an unknown state. */
function isOpen({ resolved }: Thread) {
  return resolved === false;
}

/** Refuse open or partly read discussions, if the decision requires them to be resolved. */
function discussionRefusal({ discussions }: MergeView, adoption: MergeAdoption): Refusal {
  if (!adoption.resolvedDiscussions) {
    return undefined;
  }

  if (isIncomplete(discussions)) {
    return "unreachable";
  }

  return discussions.items.some(isOpen) ? "discussion" : undefined;
}

/** Detect checks that passed for exactly the present head. */
function passedForHead({ gate, head }: MergeView) {
  return gate.status === "passed" && gate.sha === head;
}

/** Refuse checks that did not pass, or that passed for another commit. */
function gateRefusal(view: MergeView): Refusal {
  return passedForHead(view) ? undefined : "checks";
}

/** Find the first reason against the merge. The order of the calls is the documented order. */
function refusalOf(view: MergeView, adoption: MergeAdoption): Refusal {
  return (
    stateRefusal(view) ??
    targetRefusal(view, adoption) ??
    headRefusal(view) ??
    reviewRefusal(view, adoption) ??
    discussionRefusal(view, adoption) ??
    gateRefusal(view)
  );
}

/** Supply the ID that the host gave a review. */
function idOf({ citation }: Review) {
  return citation.id;
}

/** Name what an approval of this view covers. */
function candidateOf(view: MergeView, { method }: MergeAdoption): MergeCandidate {
  return {
    change: view.change,
    head: view.head,
    targetBranch: view.targetBranch,
    targetTip: view.targetTip,
    method,
    rulesDigest: view.rules.digest,
    // The host can list the same reviews in another order, which is no difference.
    reviews: currentApprovals(view).map(idOf).toSorted(),
  };
}

/**
 * Decide whether a change may be merged as it is now. The decision reads nothing and permits
 * nothing by itself: a merge still needs an approval of exactly the returned candidate.
 * @param view Present state of the change, its target and the rules of the host.
 * @param adoption Recorded decision that enables the merge.
 * @returns The candidate of a permitted merge, or the first reason against it in a fixed order.
 */
export function decideMerge(view: MergeView, adoption: MergeAdoption): MergeVerdict {
  const reason = refusalOf(view, adoption);

  if (reason !== undefined) {
    return {
      ready: false,
      reason,
    };
  }

  return {
    ready: true,
    candidate: candidateOf(view, adoption),
  };
}

/**
 * Compare the approved candidate with the present one.
 * @param approved Candidate that the approval covers.
 * @param current Candidate of a view that was read just before the merge.
 * @returns Whether every field is equal, including the number and the order of the reviews.
 */
export function sameCandidate(approved: MergeCandidate, current: MergeCandidate): boolean {
  return isDeepStrictEqual(approved, current);
}
