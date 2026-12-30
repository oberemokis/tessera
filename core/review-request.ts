import { Schema as S } from "effect";
import { HostReceipt } from "./host-operation.ts";
import { RepositoryBinding } from "./repository.ts";
import { OperationId } from "./vocabulary.ts";

/** Identify a repository across all hosts, since two hosts can assign the same ID. */
const { apiRoot, repositoryId } = RepositoryBinding.fields;

/** Supply the number of a review within its target repository. */
const reviewNumber = S.Int.check(S.isGreaterThan(0));

/** Supply a complete commit ID in the spelling of Git. */
const commit = S.String.check(S.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u));

/** Supply a SHA-256 digest as 64 lowercase hexadecimal digits. */
const digest = S.String.check(S.isPattern(/^[0-9a-f]{64}$/u));

/** Supply an identifier that the host assigned. */
const hostId = S.String.check(S.isPattern(/^[A-Za-z0-9_=-]{1,128}$/u));

/** Supply the short name of a branch, which is untrusted text of the host. */
const branchName = S.String.check(S.isPattern(/^[^\p{Cc}\s]{1,256}$/u));

/** Supply the address of a review page. */
const reviewAddress = S.String.check(S.isPattern(/^https?:\/\/[^\s\p{Cc}]{1,2000}$/u));

/** Name why a review is not opened or changed. No reason contains a value of the request or host. */
export const ReviewReason = S.Literals([
  /** The change names an unknown field, an additional one or a value of another type. */
  "form",
  /** The title or the body has a form that a host would change or refuse. */
  "text",
  /** The body contains the marker of an operation. */
  "marker",
  /** The title starts with words that a host reads as the draft state. */
  "draft-prefix",
  /** A name is not one plain branch. */
  "ref",
  /** A commit is not a complete object ID. */
  "revision",
  /** The review would have to stay at one commit, which no host offers. */
  "immutable",
  /** The draft state of an existing review cannot be changed here. */
  "draft-change",
  /**
   * The source cannot be the head of a review in the destination, also because it is the target
   * branch itself.
   */
  "source",
  /** The destination does not name one review of the source. */
  "selection",
  /** No recorded decision names this project, this repository and this account. */
  "disabled",
  /** The repository has other readers than the approved ones. */
  "audience",
  /** The source branch is not at the approved commit. */
  "head-moved",
  /** The target branch is not at the approved commit. */
  "target-moved",
  /** An open review already proposes the source branch for the target branch. */
  "exists",
  /** Several open reviews propose the source branch for the target branch. */
  "ambiguous",
  /** The review is closed or merged. */
  "closed",
  /** The review has another target branch than the approved one. */
  "retargeted",
  /** The review is no longer as it was approved. */
  "changed",
  /** Another account opened the review. */
  "foreign",
  /** The grant for the write ended. */
  "forbidden",
  /** The host gave no usable answer before the write. */
  "unreachable",
  /** The host refused the write. */
  "rejected",
  /** The approval could not be confirmed in time before the write, and nothing was sent. */
  "unconfirmed",
]);

/** Receive why a review is not opened or changed. */
export type ReviewReason = typeof ReviewReason.Type;

/** Describe one new text of an existing review. */
const TextChange = S.Struct({
  /** Select the text. */
  field: S.Literals([
    /** The change replaces the title. */
    "title",
    /** The change replaces the body. */
    "body",
  ]),

  /** Supply the new text, without a marker. */
  value: S.String,
});

/** Receive one new text of an existing review. */
export type TextChange = typeof TextChange.Type;

/** Describe the change of one field of an existing review. */
const ReviewChange = S.Union([
  /** The title or the body gets another text. */
  TextChange,

  /** The review changes between a draft and a ready one. */
  S.Struct({
    /** Select the draft state. */
    field: S.Literal("draft"),

    /** Supply the new draft state. */
    value: S.Boolean,
  }),
]);

/** Receive the change of one field of an existing review. */
export type ReviewChange = typeof ReviewChange.Type;

/** Reject undeclared fields, since a dropped one could name a change that nobody approved. */
export const decodeReviewEdit = S.decodeUnknownResult(ReviewChange, {
  onExcessProperty: "error",
});

/** Name one side of a review. */
export const SideName = S.Literals([
  /** The branch that contains the proposed commits. */
  "source",
  /** The branch that would receive them. */
  "target",
]);

/** Receive one side of a review. */
export type SideName = typeof SideName.Type;

/** Say in which state the host holds a review. */
export const ReviewPhase = S.Literals([
  /** The review can still be merged. */
  "open",
  /** The review was closed without a merge. */
  "closed",
  /** The commits of the review are in the target. */
  "merged",
]);

/** Receive the state of a review. */
export type ReviewPhase = typeof ReviewPhase.Type;

/** Keep the commit of both branches. */
export const Tips = S.Struct({
  /** Supply the commit of the source branch, or null for an absent branch. */
  source: S.NullOr(commit),

  /** Supply the commit of the target branch, or null for an absent branch. */
  target: S.NullOr(commit),
});

/** Receive the commit of both branches. */
export type Tips = typeof Tips.Type;

/** Describe a review without its title and its body. */
export const ObservedReview = S.Struct({
  /** Supply the immutable identifier of the host. */
  id: hostId,

  /** Supply the number within the target repository. */
  number: reviewNumber,

  /** Supply the address of the page of the review. */
  url: reviewAddress,

  /** Supply the state of the review. */
  state: ReviewPhase,

  /** Say whether the review is a draft. */
  draft: S.Boolean,

  /** Name the source branch. */
  sourceRef: branchName,

  /** Name the target branch. */
  targetRef: branchName,

  /** Supply the source commit that the review shows. */
  head: commit,

  /** Supply the digest of everything that an approval of a change relies on. */
  version: digest,
});

/** Receive a review without its title and its body. */
export type ObservedReview = typeof ObservedReview.Type;

/** Identify one repository across all hosts. */
const Repository = S.Struct({
  /** Select the host. */
  apiRoot,

  /** Select the repository at that host. */
  repositoryId,
});

/** Keep what one call learned about a review. It contains no title and no body. */
export const ReviewReceipt = S.Struct({
  /** Say what the call asked for. */
  kind: S.Literals([
    /** The call opened a review. */
    "open",
    /** The call changed a review. */
    "update",
  ]),

  /** Say what is known about the write. */
  result: S.Literals([
    /** The write of this operation opened or changed the review. */
    "published",
    /** The write of this operation had no effect. */
    "refused",
    /** The write may have had an effect. Nothing is sent again. */
    "uncertain",
  ]),

  /** Name the reason for a refusal that this call saw, and null in every other case. */
  reason: S.NullOr(ReviewReason),

  /** Identify the operation behind a published write, and null in every other case. */
  operationId: S.NullOr(OperationId),

  /** Identify the repository that contains the source branch. */
  source: Repository,

  /** Identify the repository that contains the review. */
  destination: Repository,

  /** Supply the approved commits of an opening, and null for a change. */
  approved: S.NullOr(
    S.Struct({
      /** Supply the approved commit of the source branch. */
      source: commit,

      /** Supply the approved commit of the target branch. */
      target: commit,
    }),
  ),

  /** Supply the stored receipt of the effect, and null without an attributed one. */
  effect: S.NullOr(HostReceipt),

  /**
   * State that an operation is stored, although the reason of a recorded decision ended the call.
   * The operation had no effect. A missing field means "not stated", also in every receipt from
   * before the field existed.
   */
  stored: S.optionalKey(S.Literal(true)),

  /**
   * Supply what was read after the outcome, and null if nothing was read or a value of the host does
   * not fit here. A page address with white space or a hidden character does not fit, so it drops
   * the whole description.
   */
  observed: S.NullOr(
    S.Struct({
      /**
       * Describe the review of the operation, or say that none was found. Without an attributed
       * effect it can be the review that the answer to the write showed.
       */
      review: S.NullOr(ObservedReview),

      /** Supply the present commits of both branches. */
      tips: Tips,

      /** Name each side whose commit is not the approved one. Checks of that commit do not apply. */
      stale: S.Array(SideName),

      /** List the numbers of further open reviews with the same two branches. */
      others: S.Array(reviewNumber),
    }),
  ),
});

/** Receive what one call learned about a review. */
export type ReviewReceipt = typeof ReviewReceipt.Type;

/** Reject undeclared fields, since a dropped one could carry the text of a review. */
export const decodeReviewReceipt = S.decodeUnknownResult(ReviewReceipt, {
  onExcessProperty: "error",
});
