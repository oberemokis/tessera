import type { ReviewPhase, ReviewReason, SideName, Tips } from "../core/review-request.ts";
import { jsonDigest, sha256 } from "../digest.ts";
import { namesBranch } from "./branch-publication.ts";
import { hidesCharacters } from "./visible-text.ts";

/** Name one side of a review as an approval covers it. */
export type ReviewSide = {
  /** Supply the short name of the branch, without refs/heads/. */
  readonly ref: string;

  /** Supply the commit that the branch must still have. */
  readonly revision: string;
};

/** Hold the text of a review. The text of a host is untrusted. */
export type ReviewText = {
  /** Supply the title. */
  readonly title: string;

  /** Supply the body, without the marker of an operation. */
  readonly body: string;
};

/** Describe one review to open. */
export type ReviewOpening = ReviewText & {
  /** Name the branch with the proposed commits. */
  readonly source: ReviewSide;

  /** Name the branch that would receive the commits. */
  readonly target: ReviewSide;

  /** Say whether the review starts as a draft. */
  readonly draft: boolean;

  /** Say what the review shows after a later push to the source branch. */
  readonly head:
    /** The review follows the branch. */
    | "ref"
    /** The review stays at the approved commit, which no host offers. */
    | "immutable";
};

/** Describe one new text of an existing review. */
export type TextChange =
  /** The title gets another text. */
  | {
      /** Select the title. */
      readonly field: "title";

      /** Supply the new title. */
      readonly value: string;
    }
  /** The body gets another text. */
  | {
      /** Select the body. */
      readonly field: "body";

      /** Supply the new body, without a marker. */
      readonly value: string;
    };

/** Describe the change of one field of an existing review. */
export type ReviewChange =
  /** The title or the body gets another text. */
  | TextChange
  /** The review changes between a draft and a ready one. */
  | {
      /** Select the draft state. */
      readonly field: "draft";

      /** Supply the new draft state. */
      readonly value: boolean;
    };

/** Describe one side of a review as the host shows it. */
export type ShownSide = {
  /** Identify the repository, or say that the host no longer knows it. */
  readonly repositoryId:
    /** The repository has this identifier. */
    | string
    /** The repository was deleted, or the reader may not see it. */
    | null;

  /** Supply the short name of the branch. */
  readonly ref: string;
};

/** Receive one review as the host shows it. Every text in it is untrusted. */
export type ReviewState = ReviewText & {
  /** Receive the immutable identifier of the host. */
  readonly id: string;

  /** Receive the number within the target repository. */
  readonly number: number;

  /** Receive the address of the page of the review. */
  readonly url: string;

  /** Receive the account that opened the review, or null for a deleted one. */
  readonly authorId:
    /** The account has this identifier. */
    | string
    /** The host no longer knows the account. */
    | null;

  /** Receive the state of the review. */
  readonly state: ReviewPhase;

  /** Receive whether the review is a draft. */
  readonly draft: boolean;

  /** Receive the branch with the proposed commits. */
  readonly source: ShownSide;

  /** Receive the source commit that the review shows. */
  readonly head: string;

  /** Receive the branch that would receive the commits. */
  readonly target: ShownSide;
};

/** Name the review that a change was approved for. */
export type SelectedReview = {
  /** Supply the target branch at the time of the approval. */
  readonly targetRef: string;

  /** Supply the version of the review at the time of the approval. */
  readonly version: string;
};

/** Hold the text that one write would give to a host. */
export type WrittenText =
  /** The write opens a review. */
  | {
      /** Select an opening. */
      readonly kind: "open";

      /** Supply the text of the review. */
      readonly opening: ReviewText;
    }
  /** The write changes one text of a review. */
  | {
      /** Select a change. */
      readonly kind: "update";

      /** Supply the new text. */
      readonly change: TextChange;
    };

/** Receive the body of a review apart from the marker behind it. */
export type MarkedBody = {
  /** Receive the body without its marker, or the unchanged body without one. */
  readonly body: string;

  /** Receive the marker, which names an operation without revealing its ID. */
  readonly marker:
    /** The body ends with this marker. */
    | string
    /** The body does not end with a marker. */
    | null;
};

const branchPrefix = "refs/heads/";

/** Match a complete SHA-1 or SHA-256 object ID in the spelling of Git. */
const commitPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

/** Limit a title, in UTF-16 units. */
const longestTitle = 256;

/** Limit a body without its marker, in UTF-16 units. */
const longestBody = 60_000;

/** Match the white space that a text can keep, but that does not belong in a title. */
const titleBreaker = /[\t\n]/u;

/** Match the words that GitLab turns into the draft state. */
const draftPrefix = /^\s*(?:draft:|\[draft\]|\(draft\)|wip:|\[wip\])/iu;

/**
 * Match a line that GitLab can run as a command instead of showing it. The white space stays
 * within the line, so that a body of empty lines cannot make the search slow.
 */
const commandLine = /^[^\S\r\n\u2028\u2029]*\/[a-z]/imu;

const markerStart = "<!-- tessera-operation:";

const markerEnd = " -->";

/** Keep the comment apart from the last line of a body. */
const separator = "\n\n";

/** Match one complete comment. The marker is the only group. */
const commentPattern = new RegExp(`^${markerStart}([0-9a-f]{64})${markerEnd}$`, "u");

/** Pair a reason with the check that finds its cause. */
type Rule<Subject> = {
  /** Name the reason that the cause leads to. */
  readonly reason: ReviewReason;

  /** Detect the cause. */
  readonly applies: (subject: Subject) => boolean;
};

/** Return the reason of the first rule that applies. The order of the rules decides. */
function firstReason<Subject>(rules: readonly Rule<Subject>[], subject: Subject) {
  /** Detect a rule whose cause is present. */
  function isBroken({ applies }: Rule<Subject>) {
    return applies(subject);
  }

  return rules.find(isBroken)?.reason;
}

/** Accept the short name of one plain branch. */
function namesShortBranch({ ref }: ReviewSide) {
  // A full name has the form of a short one, but would name another branch than the intended one.
  return !ref.startsWith(branchPrefix) && namesBranch(`${branchPrefix}${ref}`);
}

/** Detect a side without a usable branch name. */
function hasUnusableBranch({ source, target }: ReviewOpening) {
  return !namesShortBranch(source) || !namesShortBranch(target);
}

/** Accept only a complete ID, because an abbreviated one can later name another commit. */
function namesCommit({ revision }: ReviewSide) {
  return commitPattern.test(revision);
}

/** Detect a side without a complete commit ID. */
function hasIncompleteCommit({ source, target }: ReviewOpening) {
  return !namesCommit(source) || !namesCommit(target);
}

/** Detect the wish for a review that stays at one commit. */
function requiresFixedHead({ head }: ReviewOpening) {
  return head === "immutable";
}

/** Detect a title that a host would change or refuse, or that hides a part from its approver. */
function isUnusableTitle(title: string) {
  return (
    title.length > longestTitle ||
    title.trim() === "" ||
    titleBreaker.test(title) ||
    hidesCharacters(title)
  );
}

/** Detect a character of a body that the approver could not see. */
function hidesInBody(body: string) {
  // A host returns its line breaks as CR LF. Any other carriage return can cover the text before it.
  return hidesCharacters(body.replaceAll("\r\n", "\n"));
}

/** Detect a body that a host would change or refuse, or that hides a part from its approver. */
function isUnusableBody(body: string) {
  return body.length > longestBody || hidesInBody(body);
}

/** Detect a body that could be mistaken for the result of an operation. */
function containsMarker(body: string) {
  return body.includes(markerStart);
}

/** Detect a title that would also set the draft state. */
function startsAsDraft(title: string) {
  return draftPrefix.test(title);
}

/** Detect a review whose title or body is unusable. */
function hasUnusableText({ title, body }: ReviewText) {
  return isUnusableTitle(title) || isUnusableBody(body);
}

/** Detect a review whose body contains a marker. */
function hasMarkedBody({ body }: ReviewText) {
  return containsMarker(body);
}

/** Detect a review whose title would also set the draft state. */
function hasDraftTitle({ title }: ReviewText) {
  return startsAsDraft(title);
}

/** List the causes against an opening, the first one to report at the top. */
const openingRules: readonly Rule<ReviewOpening>[] = [
  {
    reason: "ref",
    applies: hasUnusableBranch,
  },
  {
    reason: "revision",
    applies: hasIncompleteCommit,
  },
  {
    reason: "immutable",
    applies: requiresFixedHead,
  },
  {
    reason: "text",
    applies: hasUnusableText,
  },
  {
    reason: "marker",
    applies: hasMarkedBody,
  },
  {
    reason: "draft-prefix",
    applies: hasDraftTitle,
  },
];

/** List the causes against a new title, the first one to report at the top. */
const titleRules: readonly Rule<string>[] = [
  {
    reason: "text",
    applies: isUnusableTitle,
  },
  {
    reason: "draft-prefix",
    applies: startsAsDraft,
  },
];

/** List the causes against a new body, the first one to report at the top. */
const bodyRules: readonly Rule<string>[] = [
  {
    reason: "text",
    applies: isUnusableBody,
  },
  {
    reason: "marker",
    applies: containsMarker,
  },
];

/**
 * Check a requested opening without a host.
 * @param opening Requested review.
 * @returns The first reason against the opening, or nothing if its form is acceptable.
 */
export function openingRefusal(opening: ReviewOpening):
  /** The opening is refused for this reason. */
  | ReviewReason
  /** The form of the opening is acceptable. */
  | undefined {
  return firstReason(openingRules, opening);
}

/**
 * Check a requested change without a host.
 * @param change Requested change of one field.
 * @returns The first reason against the change, or nothing if its form is acceptable.
 */
export function changeRefusal(change: ReviewChange):
  /** The change is refused for this reason. */
  | ReviewReason
  /** The form of the change is acceptable. */
  | undefined {
  if (change.field === "draft") {
    return "draft-change";
  }

  const rules = change.field === "title" ? titleRules : bodyRules;

  return firstReason(rules, change.value);
}

/** Read the body that a write gives to a review. A new title gives none. */
function writtenBody(text: WrittenText) {
  if (text.kind === "open") {
    return text.opening.body;
  }

  const { field, value } = text.change;

  return field === "body" ? value : "";
}

/** Detect a body with a command. A code block is no exception, so its lines count as well. */
function containsCommand(text: WrittenText) {
  return commandLine.test(writtenBody(text));
}

/** Detect a new title for an existing review. */
function replacesTitle(text: WrittenText) {
  // GitLab keeps the draft state only in the title, so a new title writes that state as well.
  return text.kind === "update" && text.change.field === "title";
}

/** List the causes against a write at GitLab, the first one to report at the top. */
const gitlabRules: readonly Rule<WrittenText>[] = [
  {
    reason: "text",
    applies: containsCommand,
  },
  {
    reason: "draft-change",
    applies: replacesTitle,
  },
];

/**
 * Check a write against what GitLab does with its text. The form of the text is already accepted.
 * @param text Text of the write.
 * @returns The first reason against the write at GitLab, or nothing if GitLab only shows the text.
 */
export function gitlabRefusal(text: WrittenText):
  /** The write is refused for this reason. */
  | ReviewReason
  /** GitLab only shows the text. */
  | undefined {
  return firstReason(gitlabRules, text);
}

/** List the open reviews to one target branch. */
function openReviewsTo(targetRef: string, reviews: readonly ReviewState[]) {
  /** Skip a finished review and one to another branch, because neither is a duplicate. */
  function isDuplicate({ state, target }: ReviewState) {
    return state === "open" && target.ref === targetRef;
  }

  return reviews.filter(isDuplicate);
}

/**
 * Compare an approved opening with the present branches and reviews of the host.
 * @param opening Approved review.
 * @param tips Commits that both branches have now.
 * @param reviews Every review of the source branch, in every state and to every target.
 * @returns The first reason against the opening, or nothing if it may be sent.
 */
export function openRefusal(
  opening: ReviewOpening,
  tips: Tips,
  reviews: readonly ReviewState[],
):
  /** The opening is refused for this reason. */
  | ReviewReason
  /** The opening may be sent. */
  | undefined {
  // The tip of an absent branch is null, so it differs from every approved commit.
  if (tips.source !== opening.source.revision) {
    return "head-moved";
  }

  if (tips.target !== opening.target.revision) {
    return "target-moved";
  }

  const duplicates = openReviewsTo(opening.target.ref, reviews);

  if (duplicates.length > 1) {
    return "ambiguous";
  }

  return duplicates.length === 1 ? "exists" : undefined;
}

/**
 * Compare the review that a change was approved for with the present one.
 * @param selected Review at the time of the approval.
 * @param principalId Account that the write is limited to.
 * @param review Review as the host shows it now.
 * @returns The first reason against the change, or nothing if it may be sent.
 */
export function updateRefusal(
  selected: SelectedReview,
  principalId: string,
  review: ReviewState,
):
  /** The change is refused for this reason. */
  | ReviewReason
  /** The change may be sent. */
  | undefined {
  if (review.state !== "open") {
    return "closed";
  }

  // The version covers the target as well, so a retargeted review needs the earlier answer.
  if (review.target.ref !== selected.targetRef) {
    return "retargeted";
  }

  if (review.authorId !== principalId) {
    return "foreign";
  }

  return reviewVersion(review) === selected.version ? undefined : "changed";
}

/**
 * Summarize everything that an approval of a change relies on. A push does not change the result.
 * @param review Review as the host shows it.
 * @returns SHA-256 digest of the text, the state and both branches.
 */
export function reviewVersion(review: ReviewState): string {
  const { id, number, title, body, draft, state, source, target } = review;

  // An approval keeps this digest, so another order of the fields would invalidate it.
  return jsonDigest([
    id,
    number,
    title,
    body,
    draft,
    state,
    source.repositoryId,
    source.ref,
    target.repositoryId,
    target.ref,
  ]);
}

/** List both sides in the order in which they are reported. */
const sides: readonly SideName[] = ["source", "target"];

/**
 * Name the sides whose commit is not the approved one, so that checks of that commit do not apply.
 * @param approved Commits that the approval names.
 * @param tips Commits that both branches have now.
 * @returns The changed sides, the source first.
 */
export function staleSides(
  approved: {
    /** Supply the approved commit of the source branch. */
    readonly source: string;

    /** Supply the approved commit of the target branch. */
    readonly target: string;
  },
  tips: Tips,
): readonly SideName[] {
  /** Detect a side with another commit. An absent branch has none, so it counts as well. */
  function isStale(side: SideName) {
    return tips[side] !== approved[side];
  }

  return sides.filter(isStale);
}

/**
 * Derive the public marker of an operation. The ID itself is a grant and stays private.
 * @param operationId Operation that writes the body.
 * @returns SHA-256 digest that names the operation.
 */
export function markerOf(operationId: string): string {
  return sha256(`tessera-review\n${operationId}`);
}

/**
 * Add the marker of an operation behind a body. It finds the review again after a lost answer.
 * @param body Approved body without a marker.
 * @param operationId Operation that writes the body.
 * @returns The body to send.
 */
export function markBody(body: string, operationId: string): string {
  const comment = `${markerStart}${markerOf(operationId)}${markerEnd}`;

  return body === "" ? comment : `${body}${separator}${comment}`;
}

/** Describe a body that does not end with a marker. */
function unmarkedBody(body: string): MarkedBody {
  return {
    body,
    marker: null,
  };
}

/** Describe a body apart from the marker behind it. */
function markedBody(body: string, marker: string): MarkedBody {
  return {
    body,
    marker,
  };
}

/** Read the marker of one complete comment, or nothing from any other text. */
function markerIn(comment: string) {
  return commentPattern.exec(comment)?.[1];
}

/** Take the separator off the text before a comment, or return nothing if it is missing. */
function bodyBefore(text: string) {
  // The comment of an empty body has no separator.
  if (text === "") {
    return text;
  }

  return text.endsWith(separator) ? text.slice(0, -separator.length) : undefined;
}

/**
 * Take the marker off a body that a host shows.
 * @param body Untrusted body.
 * @returns The body without the marker behind it, and the marker.
 */
export function splitMarker(body: string): MarkedBody {
  // A host can add line breaks behind the comment.
  const text = body.trimEnd();

  // Only the last comment can end the body. A search from the end stays linear on a hostile text.
  const start = text.lastIndexOf(markerStart);

  if (start === -1) {
    return unmarkedBody(body);
  }

  const marker = markerIn(text.slice(start));

  if (marker === undefined) {
    return unmarkedBody(body);
  }

  const before = bodyBefore(text.slice(0, start));

  return before === undefined ? unmarkedBody(body) : markedBody(before, marker);
}
