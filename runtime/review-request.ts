import { Effect, Result, Schema as S } from "effect";
import type { Visibility } from "../core/readers.ts";
import type { RepositoryInstance } from "../core/repository.ts";
import type { TextChange } from "../core/review-request.ts";
import {
  splitMarker,
  type ReviewOpening,
  type ReviewState,
  type ShownSide,
} from "../policies/review-request.ts";
import {
  repositoryFailure,
  type ReadRefusal,
  type RepositoryApi,
  type RepositoryFailure,
  type RepositoryQuery,
  type WriteRequest,
} from "./repository-host.ts";

/** Name one verified repository of a review. */
export type ReviewPlace = {
  /** List the configured path segments of the repository. */
  readonly path: readonly string[];

  /** Supply the verified identifier of the repository. */
  readonly repositoryId: string;
};

/**
 * Translate one provider's wire format of reviews. It builds the requests and reads the answers,
 * and it never sends a write itself.
 */
export type ReviewProvider = {
  /** Name the provider as the adapter of the installation does. */
  readonly provider: string;

  /** Read who can read the verified repository now. Another repository at the path fails. */
  readonly visibility: (
    api: RepositoryApi,
    path: readonly string[],
    repositoryId: string,
  ) => Effect.Effect<Visibility, ReadRefusal>;

  /** Read the present commit of a branch, or null if the branch is absent. */
  readonly tip: (
    api: RepositoryApi,
    path: readonly string[],
    ref: string,
  ) => Effect.Effect<
    /** The branch has this commit. */
    | string
    /** The repository has no such branch. */
    | null,
    ReadRefusal
  >;

  /**
   * Find every review of a source branch, in every state and to every target branch.
   * A list that is not complete fails, because a missing review looks like none.
   */
  readonly find: (
    api: RepositoryApi,
    target: ReviewPlace,
    source: ReviewPlace,
    sourceRef: string,
  ) => Effect.Effect<readonly ReviewState[], ReadRefusal>;

  /** Read one review by its number in the target repository. */
  readonly read: (
    api: RepositoryApi,
    path: readonly string[],
    number: number,
  ) => Effect.Effect<ReviewState, ReadRefusal>;

  /** Build the write that opens a review. The body of the opening already has its marker. */
  readonly creation: (
    target: ReviewPlace,
    source: ReviewPlace,
    opening: ReviewOpening,
  ) => WriteRequest;

  /**
   * Build the write that changes one field and names no other. The present review decides how a
   * draft spells its title.
   */
  readonly edit: (path: readonly string[], review: ReviewState, change: TextChange) => WriteRequest;

  /** Decode the answer of a write, or return nothing for another form. */
  readonly decode: (body: unknown) =>
    /** The answer shows this review. */
    | ReviewState
    /** The answer shows no review in the documented form. */
    | undefined;
};

/** Say openly what no host can prevent. An approval covers these notices. */
export type ReviewNotice =
  /** The source branch can move between the last check and the opening. */
  | "moving-head"
  /** Another client can open a review of the same pair at the same time. */
  | "duplicate-race"
  /** An edit between the last check and the write is overwritten in the changed field. */
  | "unconditional-edit"
  /**
   * The host finds the repository by its path. Another repository that is put there after the last
   * read of the readers would receive the text. That read compares the identifier of the
   * repository, and it ends less than 30 seconds before the write leaves.
   */
  | "repository-by-name"
  /**
   * The readers of the target can change after their last read, less than 30 seconds before the
   * write leaves, so more people than approved can read the text.
   */
  | "readers-can-change"
  /**
   * The host finds the source by its owner and branch, so another repository of that owner can
   * become the source.
   */
  | "source-by-owner";

/** List the notices of an opening within one repository. */
const sameRepositoryNotices: readonly ReviewNotice[] = [
  "moving-head",
  "duplicate-race",
  "repository-by-name",
  "readers-can-change",
];

/** List the notices of an opening between two repositories. */
const crossRepositoryNotices: readonly ReviewNotice[] = [
  ...sameRepositoryNotices,
  "source-by-owner",
];

/**
 * List the notices of an opening in their fixed order.
 * @param sourceRepositoryId Repository with the proposed commits, or null for an unknown one.
 * @param targetRepositoryId Repository that would receive them, or null for an unknown one.
 * @returns The notices, one more if the two repositories differ.
 */
export function openingNotices(
  sourceRepositoryId: ShownSide["repositoryId"],
  targetRepositoryId: ShownSide["repositoryId"],
): readonly ReviewNotice[] {
  return sourceRepositoryId === targetRepositoryId ? sameRepositoryNotices : crossRepositoryNotices;
}

/** List the notices of a change. */
export const changeNotices: readonly ReviewNotice[] = [
  "unconditional-edit",
  "repository-by-name",
  "readers-can-change",
];

/** Hold everything that the approved bytes of one write name. */
export type ReviewTerms =
  /** Open a review. */
  | {
      /** Select an opening. */
      readonly kind: "open";

      /** Supply the verified identifier of the repository with the proposed commits. */
      readonly sourceRepositoryId: string;

      /** Supply the verified identifier of the repository that would receive them. */
      readonly targetRepositoryId: string;

      /** Supply the approved readers of that repository. */
      readonly visibility: Visibility;

      /** Supply the review. Its body has no marker. */
      readonly opening: ReviewOpening;
    }
  /** Change one text of a review. */
  | {
      /** Select a change. */
      readonly kind: "update";

      /** Supply the verified identifier of the repository that holds the review. */
      readonly targetRepositoryId: string;

      /** Supply the approved readers of that repository. */
      readonly visibility: Visibility;

      /** Supply the number of the review. */
      readonly number: number;

      /** Supply the version of the review that the approval relies on. */
      readonly version: string;

      /** Supply the new text without a marker. */
      readonly change: TextChange;
    };

/** Hold the terms of an opening. */
export type OpeningTerms = Extract<
  ReviewTerms,
  {
    /** Select an opening. */
    readonly kind: "open";
  }
>;

/** Hold the terms of a change. */
export type ChangeTerms = Extract<
  ReviewTerms,
  {
    /** Select a change. */
    readonly kind: "update";
  }
>;

/** Hold the parts of an opening that a host shows afterwards. */
type ShownOpening = Pick<
  ReviewState,
  /** Supply the title. */
  | "title"
  /** Supply the body without its marker. */
  | "body"
  /** Say whether the review is a draft. */
  | "draft"
  /** Name the branch with the proposed commits. */
  | "source"
  /** Name the branch that would receive the commits. */
  | "target"
>;

/** Hold the parts of a change that a host shows afterwards. */
type ShownChange = {
  /** Identify the repository that holds the review, or say that the host no longer knows it. */
  readonly targetRepositoryId: ShownSide["repositoryId"];

  /** Supply the number of the review. */
  readonly number: number;

  /** Supply the text of the changed field without a marker. */
  readonly value: string;
};

/** Encode an opening. The approval supplies only what no review shows, such as the readers. */
function openingBytes({ opening, visibility }: OpeningTerms, shown: ShownOpening) {
  const { source, target, head } = opening;

  // The approval keeps a digest of these bytes, so another order of keys would invalidate it.
  const text = JSON.stringify({
    version: 2,
    action: "review.open",
    sourceRepository: shown.source.repositoryId,
    sourceRef: shown.source.ref,
    sourceRevision: source.revision,
    targetRepository: shown.target.repositoryId,
    visibility,
    targetRef: shown.target.ref,
    targetRevision: target.revision,
    title: shown.title,
    body: shown.body,
    draft: shown.draft,
    head,
    notices: openingNotices(shown.source.repositoryId, shown.target.repositoryId),
  });

  return new TextEncoder().encode(text);
}

/** Encode a change. The approval supplies the readers, the field and the version it relies on. */
function changeBytes({ change, version, visibility }: ChangeTerms, shown: ShownChange) {
  // The approval keeps a digest of these bytes, so another order of keys would invalidate it.
  const text = JSON.stringify({
    version: 2,
    action: "review.update",
    targetRepository: shown.targetRepositoryId,
    visibility,
    number: shown.number,
    field: change.field,
    value: shown.value,
    expected: version,
    notices: changeNotices,
  });

  return new TextEncoder().encode(text);
}

/**
 * Build the exact bytes that an approval covers.
 * @param terms Terms of the write.
 * @returns UTF-8 text of a JSON object with a fixed order of its keys.
 */
export function reviewPayload(terms: ReviewTerms): Uint8Array {
  if (terms.kind === "update") {
    const { targetRepositoryId, number, change } = terms;

    return changeBytes(terms, {
      targetRepositoryId,
      number,
      value: change.value,
    });
  }

  const { sourceRepositoryId, targetRepositoryId, opening } = terms;

  return openingBytes(terms, {
    title: opening.title,
    body: opening.body,
    draft: opening.draft,
    source: {
      repositoryId: sourceRepositoryId,
      ref: opening.source.ref,
    },
    target: {
      repositoryId: targetRepositoryId,
      ref: opening.target.ref,
    },
  });
}

/** Read the text of one field without the marker, which no approval covers. */
function shownText({ field }: TextChange, { title, body }: ReviewState) {
  return field === "title" ? title : splitMarker(body).body;
}

/**
 * Build the same bytes from what a host shows, so that any difference changes their digest.
 * @param terms Approved terms, which supply everything that a review does not show.
 * @param review Review as the host shows it.
 * @returns The approved bytes if the review shows the approved write.
 */
export function shownPayload(terms: ReviewTerms, review: ReviewState): Uint8Array {
  if (terms.kind === "update") {
    return changeBytes(terms, {
      targetRepositoryId: review.target.repositoryId,
      number: review.number,
      value: shownText(terms.change, review),
    });
  }

  return openingBytes(terms, {
    ...review,
    body: splitMarker(review.body).body,
  });
}

/** Receive a decoded value, or nothing for an answer in another form. */
type Decoded<A> =
  /** The answer has the documented form. */
  | A
  /** The answer has another form. */
  | undefined;

/** Name the installation of some reviews and the form in which it sends them. */
export type ReviewForm = {
  /** Supply the installation, which every failure names. */
  readonly instance: RepositoryInstance;

  /** Decode one review, or return nothing for another form. */
  readonly decode: ReviewProvider["decode"];
};

/** Select one list of a host. */
export type ListQuery = {
  /** List the path segments of the list below the API root. */
  readonly segments: readonly string[];

  /**
   * Supply the parameters that select the entries, as the provider spells them. A host can leave
   * out closed entries without a parameter for their state.
   */
  readonly filters: RepositoryQuery;
};

/** Select the reviews of one source branch in one target repository, in every state. */
export type ReviewSearch = ListQuery & {
  /** Identify the source repository of every wanted review. */
  readonly repositoryId: string;

  /** Supply the short name of the source branch of every wanted review. */
  readonly ref: string;
};

/** Ask for the longest page that both providers offer. */
const pageLength = 100;

/** Limit the pages of one list, so that a host cannot use up the calls of a run. */
const pageLimit = 10;

/**
 * Supply the address of a page at one installation, as the host sent it.
 * @param instance Installation whose web origin the address must have.
 * @returns Schema that refuses another origin and an address with a user name or a password.
 */
export function pageAddress({ webOrigin }: RepositoryInstance) {
  /** Accept only a page that a reader can open without leaving the installation. */
  function isOwnPage(address: string) {
    if (!URL.canParse(address)) {
      return false;
    }

    const { origin, username, password } = new URL(address);

    return origin === webOrigin && username === "" && password === "";
  }

  return S.String.check(S.makeFilter(isOwnPage));
}

/**
 * Refuse an answer in another form without quoting it.
 * @param instance Installation that the failure names.
 * @param decoded Decoded answer, or nothing for another form.
 * @returns The decoded answer, or the failure `InvalidReport`.
 */
export function requireDecoded<A>(
  instance: RepositoryInstance,
  decoded: Decoded<A>,
): Result.Result<A, RepositoryFailure> {
  if (decoded === undefined) {
    return Result.fail(repositoryFailure(instance, "InvalidReport"));
  }

  return Result.succeed(decoded);
}

/** Detect the refusal with which a host reports an absent branch. */
function isRefused(failure: ReadRefusal) {
  return failure._tag === "RepositoryFailure" && failure.reason === "Refused";
}

/** Report an absent branch. */
function absentTip() {
  return Effect.succeed(null);
}

/**
 * Turn the refusal of a branch into its absence. Every other failure stays a failure.
 * @param reading Read of the present commit.
 * @returns The commit, or null if the host refused the read.
 */
export function orAbsent(reading: Effect.Effect<string, ReadRefusal>) {
  return reading.pipe(Effect.catchIf(isRefused, absentTip));
}

/** Read one review and refuse an answer that shows another number than the requested one. */
export const readReview = Effect.fn(function* (
  api: RepositoryApi,
  { instance, decode }: ReviewForm,
  segments: readonly string[],
  number: number,
) {
  const { body } = yield* api.get(segments);

  const review = yield* Effect.fromResult(requireDecoded(instance, decode(body)));

  if (review.number !== number) {
    return yield* repositoryFailure(instance, "InvalidReport");
  }

  return review;
});

/** Read the entries of a page, or return nothing if the answer is no list. */
function entriesOf(body: unknown): Decoded<readonly unknown[]> {
  return Array.isArray(body) ? body : undefined;
}

/** Read every entry of a list, or fail if the list does not end within the permitted pages. */
export const readEntries = Effect.fn(function* (
  api: RepositoryApi,
  instance: RepositoryInstance,
  { segments, filters }: ListQuery,
) {
  const entries: unknown[] = [];

  for (let page = 1; page <= pageLimit; page += 1) {
    const { body } = yield* api.get(segments, {
      ...filters,
      per_page: String(pageLength),
      page: String(page),
    });

    const found = yield* Effect.fromResult(requireDecoded(instance, entriesOf(body)));

    entries.push(...found);

    if (found.length < pageLength) {
      return entries;
    }
  }

  // An entry on a later page would look absent, and a second one could then be written.
  return yield* repositoryFailure(instance, "InvalidReport");
});

/** Decode every entry, or refuse the whole list, because a skipped review would look like none. */
function decodeEntries(
  { instance, decode }: ReviewForm,
  entries: readonly unknown[],
): Result.Result<readonly ReviewState[], RepositoryFailure> {
  const reviews: ReviewState[] = [];

  for (const entry of entries) {
    const review = requireDecoded(instance, decode(entry));

    if (Result.isFailure(review)) {
      return Result.fail(review.failure);
    }

    reviews.push(review.success);
  }

  return Result.succeed(reviews);
}

/** Keep the reviews of the wanted branch, because a host can filter by the owner alone. */
function reviewsOfBranch({ repositoryId, ref }: ReviewSearch, reviews: readonly ReviewState[]) {
  /** Compare the source of a review with the wanted one. */
  function isWanted({ source }: ReviewState) {
    return source.repositoryId === repositoryId && source.ref === ref;
  }

  return reviews.filter(isWanted);
}

/** Find every review of a source branch in every state, or fail if the list is not complete. */
export const findReviews = Effect.fn(function* (
  api: RepositoryApi,
  form: ReviewForm,
  search: ReviewSearch,
) {
  const entries = yield* readEntries(api, form.instance, search);

  const reviews = yield* Effect.fromResult(decodeEntries(form, entries));

  return reviewsOfBranch(search, reviews);
});
