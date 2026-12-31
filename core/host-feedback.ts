import { Schema as S } from "effect";
import { HostReceipt } from "./host-operation.ts";
import { Visibility } from "./readers.ts";
import { RepositoryBinding } from "./repository.ts";
import { ObservedReview } from "./review-request.ts";
import { OperationId } from "./vocabulary.ts";

/** A comment names its readers in the same words as a review does. */
export { Visibility };

/** Identify a repository across all hosts, since two hosts can assign the same ID. */
const { apiRoot, repositoryId } = RepositoryBinding.fields;

/** Name objects, pages, commits and digests in the same forms as a review does. */
const {
  id: hostId,
  number: objectNumber,
  url: pageAddress,
  head: commit,
  version: digest,
} = ObservedReview.fields;

/** Supply the path of a file. It is untrusted text of the host. */
const filePath = S.String.check(S.isPattern(/^\P{Cc}{1,1024}$/u));

/** Name what is written and where. The host operation uses the same name for its action. */
export const FeedbackKind = S.Literals([
  /** A comment on the issue that the run was started from. */
  "issue.update",
  /** A general comment on a change. */
  "change.comment",
  /** A comment on one line of a change. */
  "change.finding",
]);

/** Receive what is written and where. */
export type FeedbackKind = typeof FeedbackKind.Type;

/** Name what an update tells the readers of an issue. */
export const UpdateKind = S.Literals([
  /** The run continues. */
  "progress",
  /** The run cannot continue without help. */
  "blocker",
  /** The run ended with this result. */
  "result",
]);

/** Receive what an update tells the readers of an issue. */
export type UpdateKind = typeof UpdateKind.Type;

/** Fix the three commits that decide which lines a change shows. */
export const DiffRevision = S.Struct({
  /** Supply the last proposed commit. */
  head: commit,

  /** Supply the commit of the target branch that the change is compared with. */
  base: commit,

  /** Supply the commit where the comparison starts. GitHub has none, so it equals the base there. */
  start: commit,
});

/** Receive the three commits that decide which lines a change shows. */
export type DiffRevision = typeof DiffRevision.Type;

/** Name one line on one side of a change. */
export const LinePosition = S.Struct({
  /** Supply the path of the file at the head, also for a removed line. */
  path: filePath,

  /** Select the side whose numbers count. */
  side: S.Literals([
    /** The file before the change. */
    "old",
    /** The file after the change. */
    "new",
  ]),

  /** Supply the number of the line on that side. The first line has the number 1. */
  line: S.Int.check(S.isGreaterThan(0)),
});

/** Receive one line on one side of a change. */
export type LinePosition = typeof LinePosition.Type;

/** Name why a text is not published. No reason contains a value of the request or the host. */
export const FeedbackReason = S.Literals([
  /**
   * The kind of an update is not a known one, or a finding names an unknown side or a line number
   * that is no positive integer.
   */
  "form",
  /** The text contains nothing but whitespace. */
  "blank",
  /** The text is too long. */
  "length",
  /**
   * The text contains a control character or an invisible one, or the path of a finding does. A path
   * may contain no tab and no line feed either.
   */
  "hidden",
  /** The text contains a known form of a credential. */
  "secret",
  /** The text contains a private path. */
  "path",
  /** The text contains a reference of Tessera or a SHA-256 digest. */
  "artifact",
  /** The text opens a comment of HTML, which could be mistaken for a marker. */
  "markup",
  /** A line of the text has the form of a command to the host. */
  "command",
  /** The text contains an address outside the destination. */
  "link",
  /** A commit is not a complete object ID. */
  "revision",
  /** No recorded decision names this project, repository, account and kind of text. */
  "disabled",
  /** The run did not start from this issue. */
  "origin",
  /** The repository has other readers than the approved ones. */
  "audience",
  /** Only chosen accounts can read the issue. */
  "confidential",
  /** The host limits who may comment on the issue or the change. */
  "locked",
  /** The change is closed or merged. */
  "closed",
  /** Another object has the approved number. */
  "changed",
  /** The change has another head than the approved one. */
  "head-moved",
  /** The change is compared with another commit than the approved one. */
  "base-moved",
  /** The change does not show the approved line. */
  "position",
  /** The host does not show enough of the file to prove the line. */
  "precision",
  /** The grant for the write ended. */
  "forbidden",
  /** The host gave no usable answer before the write. */
  "unreachable",
  /** The host refused the write. */
  "rejected",
  /** The approval could not be confirmed in time before the write, and nothing was sent. */
  "unconfirmed",
]);

/** Receive why a text is not published. */
export type FeedbackReason = typeof FeedbackReason.Type;

/** Keep what one call learned about a publication. It contains no text and no path. */
export const FeedbackReceipt = S.Struct({
  /** Say what the call asked for. */
  kind: FeedbackKind,

  /** Say what is known about the write. */
  result: S.Literals([
    /** The write of this operation created the comment. */
    "published",
    /** The write of this operation had no effect. */
    "refused",
    /** The write may have had an effect. Nothing is sent again. */
    "uncertain",
  ]),

  /** Name the reason for a refusal that this call saw, and null in every other case. */
  reason: S.NullOr(FeedbackReason),

  /** Identify the operation behind a published write, and null in every other case. */
  operationId: S.NullOr(OperationId),

  /** Identify the repository that contains the issue or the change. */
  repository: S.Struct({
    /** Select the host. */
    apiRoot,

    /** Select the repository at that host. */
    repositoryId,
  }),

  /** Identify the approved issue or change. */
  target: S.Struct({
    /** Supply the immutable identifier of the host. */
    id: hostId,

    /** Supply the number within the repository. */
    number: objectNumber,
  }),

  /** Supply the readers that the approval names. */
  visibility: Visibility,

  /** Supply the digest of the approved bytes, and null if the text was refused before them. */
  payloadDigest: S.NullOr(digest),

  /** Supply the stored receipt of the effect, and null without an attributed one. */
  effect: S.NullOr(HostReceipt),

  /**
   * State that an operation is stored, although the reason of a recorded decision ended the call.
   * The operation had no effect. A missing field means "not stated", also in every receipt from
   * before the field existed.
   */
  stored: S.optionalKey(S.Literal(true)),

  /**
   * Supply the published comment. It was read after the outcome, or comes from the answer to this
   * call if that read failed. Null means that neither shows it or that a value of the host does not
   * fit here, such as an address with white space or a hidden character.
   */
  observed: S.NullOr(
    S.Struct({
      /** Supply the identifier of the comment. */
      id: hostId,

      /** Supply the address of the comment. */
      url: pageAddress,

      /** Say whether the change no longer shows the line, and null if the host does not tell. */
      outdated: S.NullOr(S.Boolean),
    }),
  ),
});

/** Receive what one call learned about a publication. */
export type FeedbackReceipt = typeof FeedbackReceipt.Type;

/** Reject undeclared fields, since a dropped one could carry the published text. */
export const decodeFeedbackReceipt = S.decodeUnknownResult(FeedbackReceipt, {
  onExcessProperty: "error",
});
