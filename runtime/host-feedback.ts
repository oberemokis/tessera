import type { Effect } from "effect";
import type {
  DiffRevision,
  FeedbackKind,
  LinePosition,
  Visibility,
} from "../core/host-feedback.ts";
import type {
  ChangedFile,
  ResolvedLine,
  Selected,
  ShownChange,
  ShownComment,
  ShownIssue,
} from "../policies/host-feedback.ts";
import { splitMarker } from "../policies/review-request.ts";
import type { ReadRefusal, RepositoryApi, WriteRequest } from "./repository-host.ts";

/** Name the place of one new comment in the terms of a host. */
export type FeedbackTarget =
  /** Write to the thread of an issue. */
  | {
      /** Select an update. */
      readonly kind: "issue.update";

      /** Supply the number of the issue. */
      readonly number: number;
    }
  /** Write to the general thread of a change. */
  | {
      /** Select a general comment. */
      readonly kind: "change.comment";

      /** Supply the number of the change. */
      readonly number: number;
    }
  /** Write to one line of a change. */
  | {
      /** Select a finding. */
      readonly kind: "change.finding";

      /** Supply the number of the change. */
      readonly number: number;

      /** Supply the approved commits, which fix the meaning of the line. */
      readonly revision: DiffRevision;

      /** Supply the proven line with its number on each side that shows it. */
      readonly line: ResolvedLine;

      /** Select the approved side, because a context line stands on both. */
      readonly side: LinePosition["side"];
    };

/**
 * Translate one provider's wire format of comments. It builds the requests and reads the answers,
 * and it never sends a write itself.
 */
export type FeedbackProvider = {
  /** Name the provider as the adapter of the installation does. */
  readonly provider: string;

  /** Read who can read the verified repository now. Another repository at the path fails. */
  readonly visibility: (
    api: RepositoryApi,
    path: readonly string[],
    repositoryId: string,
  ) => Effect.Effect<Visibility, ReadRefusal>;

  /** Read one issue by its number. */
  readonly issue: (
    api: RepositoryApi,
    path: readonly string[],
    number: number,
  ) => Effect.Effect<
    /** The number belongs to this issue. */
    | ShownIssue
    /** The number belongs to a change. */
    | null,
    ReadRefusal
  >;

  /**
   * Read one change by its number in the target repository. A change of another target than the
   * verified repository fails.
   */
  readonly change: (
    api: RepositoryApi,
    path: readonly string[],
    number: number,
    repositoryId: string,
  ) => Effect.Effect<ShownChange, ReadRefusal>;

  /**
   * Read one file of a change by its path at the head. An incomplete list of files fails, because a
   * missing file looks like an unchanged one.
   */
  readonly file: (
    api: RepositoryApi,
    path: readonly string[],
    number: number,
    filePath: string,
  ) => Effect.Effect<
    /** The change contains this file. */
    | ChangedFile
    /** The change does not contain the file. */
    | null,
    ReadRefusal
  >;

  /**
   * Read every comment of the thread that this kind writes to. An incomplete list fails, because a
   * missing comment looks like a write without an effect.
   */
  readonly comments: (
    api: RepositoryApi,
    path: readonly string[],
    kind: FeedbackKind,
    number: number,
  ) => Effect.Effect<readonly ShownComment[], ReadRefusal>;

  /** Build the write that creates one comment. The body already has its marker. */
  readonly creation: (
    path: readonly string[],
    target: FeedbackTarget,
    body: string,
  ) => WriteRequest;

  /**
   * Decode the answer of a write, or return nothing for another form. The path and the number are
   * those of the write, because an answer of GitLab names no address of the comment.
   */
  readonly decode: (
    kind: FeedbackKind,
    body: unknown,
    path: readonly string[],
    number: number,
  ) =>
    /** The answer shows this comment. */
    | ShownComment
    /** The answer shows no comment in the documented form. */
    | undefined;
};

/** Say openly what no host can prevent. An approval covers these notices. */
export type FeedbackNotice =
  /**
   * No host offers a condition for a comment. The readers or the head can change after their last
   * read, less than 30 seconds before the write leaves.
   */
  | "unconditional"
  /** A new comment changes the content version of an issue that another run was started from. */
  | "version-of-issue"
  /**
   * The host finds the repository by its path. Another repository that is put there after the last
   * read of the readers would receive the text. That read compares the identifier of the
   * repository, and it ends less than 30 seconds before the write leaves.
   */
  | "repository-by-name";

/** List the notices of every publication in their fixed order. */
export const feedbackNotices: readonly FeedbackNotice[] = [
  "unconditional",
  "version-of-issue",
  "repository-by-name",
];

/** Hold what the approved bytes of every kind name. */
type CommonTerms = {
  /** Supply the verified identifier of the repository that receives the comment. */
  readonly repositoryId: string;

  /** Supply the approved readers. */
  readonly visibility: Visibility;

  /** Supply the approved issue or change. */
  readonly target: Selected;

  /** Supply the rendered body without a marker, exactly as the preview shows it. */
  readonly text: string;
};

/** Hold everything that the approved bytes of one publication name. */
export type FeedbackTerms =
  /** Write to an issue. */
  | (CommonTerms & {
      /** Select an update. */
      readonly kind: "issue.update";

      /** Supply the commit that the update is about. */
      readonly revision:
        /** The update is about this commit. */
        | string
        /** The update names no commit. */
        | null;
    })
  /** Write to the general thread of a change. */
  | (CommonTerms & {
      /** Select a general comment. */
      readonly kind: "change.comment";

      /** Supply the approved commits of the change. */
      readonly revision: DiffRevision;
    })
  /** Write to one line of a change. */
  | (CommonTerms & {
      /** Select a finding. */
      readonly kind: "change.finding";

      /** Supply the approved commits of the change. */
      readonly revision: DiffRevision;

      /** Supply the approved line. */
      readonly position: LinePosition;
    });

/** Hold the parts of a publication that a host shows afterwards. */
type ShownFeedback = Pick<
  ShownComment,
  /** Supply the body without its marker. */
  | "text"
  /** Say whether only the members of the project can read the comment. */
  | "internal"
  /** Supply the line and its head, or null for a general comment. */
  | "position"
>;

/** Detect the three commits of a change. An update names at most one commit. */
function isDiffRevision(revision: FeedbackTerms["revision"]): revision is DiffRevision {
  return revision !== null && typeof revision === "object";
}

/** List the commits in a fixed order, whatever the order of the keys in the terms is. */
function revisionFields({ revision }: FeedbackTerms) {
  // One commit or none has no fields to order.
  if (!isDiffRevision(revision)) {
    return revision;
  }

  return {
    head: revision.head,
    base: revision.base,
    start: revision.start,
  };
}

/** List the parts of a position in a fixed order, or null for a general comment. */
function positionFields(position: ShownFeedback["position"]) {
  if (position === null) {
    return null;
  }

  return {
    path: position.path,
    side: position.side,
    line: position.line,
    head: position.head,
  };
}

/** Encode a publication. The approval supplies only what no comment shows. */
function feedbackBytes(terms: FeedbackTerms, shown: ShownFeedback): Uint8Array {
  const { kind, repositoryId, visibility, target } = terms;

  // The approval keeps a digest of these bytes, so another order of keys would invalidate it.
  const text = JSON.stringify({
    version: 1,
    action: kind,
    repository: repositoryId,
    visibility,
    internal: shown.internal,
    target: {
      id: target.id,
      number: target.number,
    },
    revision: revisionFields(terms),
    position: positionFields(shown.position),
    text: shown.text,
    notices: feedbackNotices,
  });

  return new TextEncoder().encode(text);
}

/** Tie the approved line to the approved head. Only a finding has a line. */
function approvedPosition(terms: FeedbackTerms): ShownFeedback["position"] {
  if (terms.kind !== "change.finding") {
    return null;
  }

  return {
    ...terms.position,
    head: terms.revision.head,
  };
}

/**
 * Build the exact bytes that an approval covers.
 * @param terms Terms of the publication.
 * @returns UTF-8 text of a JSON object with a fixed order of its keys.
 */
export function feedbackPayload(terms: FeedbackTerms): Uint8Array {
  return feedbackBytes(terms, {
    text: terms.text,

    // An internal comment would reach other readers than the approved ones.
    internal: false,
    position: approvedPosition(terms),
  });
}

/**
 * Build the same bytes from what a host shows, so that an edited, internal or moved comment changes
 * their digest. A push only makes a comment outdated, so it does not change them.
 * @param terms Approved terms, which supply everything that a comment does not show.
 * @param comment Comment as the host shows it.
 * @returns The approved bytes if the comment shows the approved publication.
 */
export function shownPayload(terms: FeedbackTerms, comment: ShownComment): Uint8Array {
  return feedbackBytes(terms, {
    text: splitMarker(comment.text).body,
    internal: comment.internal,
    position: comment.position,
  });
}
