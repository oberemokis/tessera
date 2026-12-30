import { Data, Effect, Option, Result, Schema as S } from "effect";
import type { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import type { Blocked } from "../core/guided.ts";
import { decodeHostIntent, type HostEvidence, type HostIntent } from "../core/host-operation.ts";
import type { Visibility } from "../core/readers.ts";
import { identityOf, type RepositoryBinding } from "../core/repository.ts";
import {
  decodeReviewEdit,
  ReviewReceipt,
  type ObservedReview,
  type ReviewChange,
  type ReviewReason,
  type TextChange,
  type Tips,
} from "../core/review-request.ts";
import { jsonDigest, sha256 } from "../digest.ts";
import { AccessDenied } from "../policies/access.ts";
import { coversTarget, type RouteTarget } from "../policies/host-write.ts";
import { audienceRefusal } from "../policies/readers.ts";
import {
  changeRefusal,
  gitlabRefusal,
  markBody,
  markerOf,
  openingRefusal,
  openRefusal,
  reviewVersion,
  splitMarker,
  staleSides,
  updateRefusal,
  type ReviewOpening,
  type ReviewState,
  type ShownSide,
  type WrittenText,
} from "../policies/review-request.ts";
import { isVisibleAddress } from "../policies/visible-text.ts";
import {
  readWithSaved,
  writeWithSaved,
  type ReadRefusal,
  type RepositoryApi,
  type RepositoryReading,
  type RepositoryRefusal,
  type VerifiedRead,
  type VerifiedWrite,
  type WriteRequest,
} from "../runtime/repository-host.ts";
import {
  changeNotices,
  openingNotices,
  reviewPayload,
  shownPayload,
  type ChangeTerms,
  type OpeningTerms,
  type ReviewNotice,
  type ReviewPlace,
  type ReviewProvider,
  type ReviewTerms,
} from "../runtime/review-request.ts";
import {
  deliverWrite,
  inspectBetweenReads,
  keepWithheld,
  sendPrepared,
  settledFacts,
  storedFact,
  type DeliveryServices,
  type HostWrite,
  type WithheldEnd,
  type WriteProgress,
} from "./host-delivery.ts";
import {
  requireResultReads,
  type HostAttempt,
  type HostCommand,
  type HostFailure,
  type HostOutcome,
} from "./host-operation.ts";

/** Identify the command, the two repositories of a review and the readers of its text. */
type Requested = {
  /** Identify the project whose policy governs the write. */
  readonly projectId: string;

  /** Identify the actor who asks for the write. */
  readonly actorId: string;

  /** Identify the command. One actor reuses it only to repeat the same write. */
  readonly requestId: string;

  /** Identify the run that the write belongs to. */
  readonly runId: string;

  /** Supply the verified repository that contains the source branch. */
  readonly source: RepositoryBinding;

  /** Supply the verified repository and account that the write is limited to. */
  readonly destination: RepositoryBinding;

  /** Name who may read the destination at the time of the write. */
  readonly visibility: Visibility;
};

/** Ask for a new review. */
export type OpenRequest = Requested & {
  /** Select an opening. */
  readonly kind: "open";

  /** Describe the review. */
  readonly opening: ReviewOpening;
};

/** Ask for a new text of an existing review. The destination names the review by its number. */
export type UpdateRequest = Requested & {
  /** Select a change. */
  readonly kind: "update";

  /** Supply the target branch at the time of the approval. */
  readonly targetRef: string;

  /** Supply the version of the review at the time of the approval. */
  readonly version: string;

  /** Describe the change. */
  readonly change: ReviewChange;
};

/** Ask for one write to one review. */
export type ReviewRequest =
  /** Open a review. */
  | OpenRequest
  /** Change a review. */
  | UpdateRequest;

/** Receive what an approval of a review covers. */
export type ReviewPlan = {
  /** Describe the write as a host operation. */
  readonly intent: HostIntent;

  /** Supply the exact bytes that the intent names by their digest. */
  readonly payload: Uint8Array;

  /** List what the host cannot prevent. The payload contains the same list. */
  readonly notices: readonly ReviewNotice[];
};

/** Describe a recorded decision that enables review requests for one repository and one account. */
export type ReviewRoute = RouteTarget & {
  /** Supply the wire format of the host. */
  readonly provider: ReviewProvider;
};

/** Identify the command that a receipt belongs to, without its repositories and its text. */
type ReceiptKey = Pick<
  Requested,
  /** Identify the project of the command. */
  | "projectId"
  /** Identify the actor of the command. */
  | "actorId"
  /** Identify the command. */
  | "requestId"
  /** Identify the run that the review belongs to. */
  | "runId"
>;

/**
 * Supply everything that a review trusts. No field comes from a request. The shared services supply
 * the store, both checks, the hosts and the reader of each repository.
 */
export type ReviewServices = DeliveryServices & {
  /** Store the receipt of one call. It commits before it returns, and earlier receipts stay. */
  readonly record: (
    key: ReceiptKey,
    receipt: ReviewReceipt,
  ) => Effect.Effect<
    void,
    /** The database fails, so nothing is known to be committed. */
    | SqlError
    /** The step runs inside a transaction or on a restored copy. */
    | Blocked,
    SqlClient.SqlClient
  >;

  /** List the recorded decisions. Without one every write is disabled. */
  readonly routes: readonly ReviewRoute[];
};

/** Receive what a write would meet now. */
export type ReviewPreview = {
  /** Receive the first reason against the write. */
  readonly refusal:
    /** The write would be refused for this reason. */
    | ReviewReason
    /** Every check passes. */
    | null;

  /** Receive who can read the destination now. */
  readonly visibility:
    /** The host reports these readers. */
    | Visibility
    /** The host was not asked. */
    | null;

  /** Receive the present commits of both branches. */
  readonly tips:
    /** Both branches were read. */
    | Tips
    /** The branches were not read. */
    | null;

  /** Receive the selected review, or the one that already proposes the same branches. */
  readonly review:
    /** The host shows this review. */
    | ObservedReview
    /**
     * No review was read or found, or the address of its page contains white space or a hidden
     * character.
     */
    | null;

  /**
   * Receive the exact text that an approval of the write covers, also for a refused write. The
   * marker of the operation is not part of it, because the operation does not exist yet.
   */
  readonly text:
    /** The write gives this text to the host. */
    | WrittenText
    /** The request changes the draft state, which has no text, or its change has no known form. */
    | null;

  /** List what the host cannot prevent. */
  readonly notices: readonly ReviewNotice[];
};

/** Name an opening. The adapter takes the name from the intent. */
const openAction = "review.open";

/** Name a change. The adapter takes the name from the intent. */
const updateAction = "review.update";

/** Name the pair of branches of an opening. A second review of the pair has the same locator. */
function pairLocator(
  sourceRepositoryId: ShownSide["repositoryId"],
  sourceRef: string,
  targetRef: string,
) {
  // A branch name can have characters that a locator refuses, so only the digest appears.
  return `review/${jsonDigest([sourceRepositoryId, sourceRef, targetRef])}`;
}

/** Name one existing review. */
function numberLocator(number: number) {
  return `review/${number}`;
}

/** Detect an opening from a branch to itself. */
function proposesItself({ source, destination, opening }: OpenRequest) {
  return (
    source.repositoryId === destination.repositoryId && opening.source.ref === opening.target.ref
  );
}

/** Detect a source that cannot be the head of a review in the destination. */
function hasUnusableSource(request: OpenRequest) {
  return request.source.apiRoot !== request.destination.apiRoot || proposesItself(request);
}

/** Collect what the approval of an opening covers, or name the first reason against it. */
function openingTerms(request: OpenRequest): Result.Result<ReviewTerms, ReviewReason> {
  const { source, destination, visibility, opening } = request;

  const malformed = openingRefusal(opening);

  if (malformed !== undefined) {
    return Result.fail(malformed);
  }

  if (hasUnusableSource(request)) {
    return Result.fail("source");
  }

  const terms: ReviewTerms = {
    kind: "open",
    sourceRepositoryId: source.repositoryId,
    targetRepositoryId: destination.repositoryId,
    visibility,
    opening,
  };

  return Result.succeed(terms);
}

/** Read the number of the selected review, or nothing if it does not belong to both repositories. */
function selectedNumber({ source, destination }: UpdateRequest) {
  const { object } = destination;

  if (object === undefined) {
    return undefined;
  }

  const { number, sourceRepositoryId, targetRepositoryId } = object;

  /** Compare both repositories of the review with the ones of the request. */
  function connectsBoth() {
    return (
      targetRepositoryId === destination.repositoryId && sourceRepositoryId === source.repositoryId
    );
  }

  return connectsBoth() ? number : undefined;
}

/** Collect what the approval of a change covers, or name the first reason against it. */
function changeTerms(request: UpdateRequest): Result.Result<ReviewTerms, ReviewReason> {
  const { source, destination, visibility, version } = request;

  // A caller can pass data that no type has checked, and the payload would repeat it as approved.
  const decoded = decodeReviewEdit(request.change);

  if (Result.isFailure(decoded)) {
    return Result.fail("form");
  }

  const change = decoded.success;

  const malformed = changeRefusal(change);

  if (malformed !== undefined) {
    return Result.fail(malformed);
  }

  // The refusal above covers the draft state as well, but its type does not say so.
  if (change.field === "draft") {
    return Result.fail("draft-change");
  }

  if (source.apiRoot !== destination.apiRoot) {
    return Result.fail("source");
  }

  const number = selectedNumber(request);

  if (number === undefined) {
    return Result.fail("selection");
  }

  const terms: ReviewTerms = {
    kind: "update",
    targetRepositoryId: destination.repositoryId,
    visibility,
    number,
    version,
    change,
  };

  return Result.succeed(terms);
}

/** Describe the part of the intent that depends on the kind of the write. */
function writeFacts(terms: ReviewTerms, payloadDigest: string) {
  if (terms.kind === "update") {
    return {
      action: updateAction,
      sourceRevision: null,
      locator: numberLocator(terms.number),
      expected: terms.version,
      candidate: payloadDigest,
    };
  }

  const { sourceRepositoryId, opening } = terms;

  const { source, target } = opening;

  return {
    action: openAction,
    sourceRevision: source.revision,
    locator: pairLocator(sourceRepositoryId, source.ref, target.ref),
    expected: null,
    candidate: source.revision,
  };
}

/** Describe the write as a host operation. An ID of another form throws. */
function intentFor(request: ReviewRequest, terms: ReviewTerms, payload: Uint8Array): HostIntent {
  const { projectId, actorId, requestId, runId, source, destination } = request;

  const payloadDigest = sha256(payload);

  const decoded = decodeHostIntent({
    projectId,
    actorId,
    requestId,
    runId,
    source,
    destination,
    ...writeFacts(terms, payloadDigest),
    payloadDigest,
  });

  // No reason of a review describes a malformed ID, so it is a defect as in the operation.
  return Result.getOrThrow(decoded);
}

/** Collect what the approval of a request covers, or name the first reason against it. */
function termsOf(request: ReviewRequest) {
  return request.kind === "open" ? openingTerms(request) : changeTerms(request);
}

/** List what the host cannot prevent for one write. */
function noticesOf({ kind, source, destination }: ReviewRequest) {
  return kind === "open"
    ? openingNotices(source.repositoryId, destination.repositoryId)
    : changeNotices;
}

/** Describe acceptable terms as a plan. */
function planFor(request: ReviewRequest, terms: ReviewTerms): ReviewPlan {
  const payload = reviewPayload(terms);

  return {
    intent: intentFor(request, terms, payload),
    payload,
    notices: noticesOf(request),
  };
}

/**
 * Plan one write to a review without a host.
 * An ID of another form than a host operation accepts is a defect.
 * @param request Requested write.
 * @returns What the approval covers, or the first reason against the request.
 */
export function reviewPlan(request: ReviewRequest): Result.Result<ReviewPlan, ReviewReason> {
  /** Describe the accepted terms. */
  function describe(terms: ReviewTerms) {
    return planFor(request, terms);
  }

  return Result.map(termsOf(request), describe);
}

/** Stop a write before it is sent. */
class ReviewRefused extends Data.TaggedError("ReviewRefused")<{
  /** Receive the first reason against the write. */
  readonly reason: ReviewReason;
}> {}

/** Hold one planned write together with the services that carry it out. */
type PlannedReview = {
  /** Supply the copy of the request that belongs to this call alone. */
  readonly request: ReviewRequest;

  /** Supply everything that the approved bytes name. */
  readonly terms: ReviewTerms;

  /** Supply what the approval covers. */
  readonly plan: ReviewPlan;

  /** Supply the trusted configuration, credentials and checks. */
  readonly services: ReviewServices;
};

/** Hold a planned write with a recorded decision for its project, its repository and its account. */
type RoutedReview = PlannedReview & {
  /** Supply the wire format of the installation. */
  readonly provider: ReviewProvider;
};

/** Name both branches of an opening or of an existing review. */
type BranchPair = {
  /** Name the branch with the proposed commits. */
  readonly source: Pick<
    ShownSide,
    /** Supply the short name of the branch. */
    "ref"
  >;

  /** Name the branch that would receive the commits. */
  readonly target: Pick<
    ShownSide,
    /** Supply the short name of the branch. */
    "ref"
  >;
};

/** Read from the verified destination, whether or not the work may also write to it. */
type Contact = {
  /** Read below the API root. */
  readonly api: RepositoryApi;

  /** List the configured path segments of the destination. */
  readonly path: readonly string[];
};

/** List every expected failure of the checks before a write. */
type CheckFailure =
  /** A check found a reason against the write. */
  | ReviewRefused
  /** A host did not confirm a repository, gave no usable answer or ended the access. */
  | RepositoryRefusal;

/** Plan a copy of a request together with the services that carry it out. */
const planReview = Effect.fn(function* (requested: ReviewRequest, services: ReviewServices) {
  // The caller can change its object while a host answers, but the approved write must stay.
  const request = structuredClone(requested);

  const accepted = termsOf(request);

  if (Result.isFailure(accepted)) {
    return yield* new ReviewRefused({
      reason: accepted.failure,
    });
  }

  const terms = accepted.success;

  const planned: PlannedReview = {
    request,
    terms,
    plan: planFor(request, terms),
    services,
  };

  return planned;
});

/** Stop at the reason that a check found. */
function stopAt(
  reason:
    /** The check found this reason. */
    | ReviewReason
    /** The check passed. */
    | undefined,
): Effect.Effect<void, ReviewRefused> {
  if (reason === undefined) {
    return Effect.void;
  }

  return Effect.fail(
    new ReviewRefused({
      reason,
    }),
  );
}

/** Find the wire format of the destination, or nothing without a recorded decision. */
function routeOf(planned: PlannedReview) {
  const { request, services } = planned;

  /** Accept a decision that names exactly this destination. */
  function enablesWrite(route: ReviewRoute) {
    return coversTarget(route, request.projectId, request.destination);
  }

  const route = services.routes.find(enablesWrite);

  if (route === undefined) {
    return undefined;
  }

  const routed: RoutedReview = {
    ...planned,
    provider: route.provider,
  };

  return routed;
}

/** Read the configured path of a repository. An alias without a mapping has none. */
function configuredPath({ host }: ReviewServices, { alias }: RepositoryBinding): readonly string[] {
  return host.directory.mappings.get(alias)?.path ?? [];
}

/** Name the owner of a repository as GitHub compares it. */
function ownerOf(services: ReviewServices, saved: RepositoryBinding) {
  const [owner = ""] = configuredPath(services, saved);

  return owner.toLowerCase();
}

/** Detect a source in another repository of the same owner. */
function hasSiblingSource({ request, services }: PlannedReview) {
  const { source, destination } = request;

  return (
    source.repositoryId !== destination.repositoryId &&
    ownerOf(services, source) === ownerOf(services, destination)
  );
}

/** Detect an opening whose source the provider cannot name. */
function hidesSource(routed: RoutedReview) {
  // GitHub knows a source by its owner and branch, so it would open the branch of the target.
  return (
    routed.terms.kind === "open" &&
    routed.provider.provider === "github" &&
    hasSiblingSource(routed)
  );
}

/** Name why the provider would not keep the text of the write as it is approved. */
function interpretedText({ provider, terms }: RoutedReview) {
  return provider.provider === "gitlab" ? gitlabRefusal(terms) : undefined;
}

/** Name why no route can carry the write. It needs no request to the host. */
function withheldReason(planned: PlannedReview):
  /** No route can carry the write for this reason. */
  | ReviewReason
  /** The route of the destination can carry the write. */
  | undefined {
  const routed = routeOf(planned);

  if (routed === undefined) {
    return "disabled";
  }

  if (hidesSource(routed)) {
    return "source";
  }

  return interpretedText(routed);
}

/** Require a recorded decision for the destination. It needs no request to the host. */
const requireRoute = Effect.fn(function* (planned: PlannedReview) {
  const routed = routeOf(planned);

  if (routed === undefined) {
    return yield* new ReviewRefused({
      reason: "disabled",
    });
  }

  return routed;
});

/** Require a route that can carry the write. It needs no request to the host. */
const requireWritable = Effect.fn(function* (planned: PlannedReview) {
  yield* stopAt(withheldReason(planned));

  return yield* requireRoute(planned);
});

/** Read from one saved repository with the grant of that repository. */
function readSaved<A>(
  { services, provider }: RoutedReview,
  saved: RepositoryBinding,
  read: (verified: VerifiedRead) => Effect.Effect<A, ReadRefusal>,
): Effect.Effect<A, RepositoryRefusal> {
  const { host, caller } = services;

  /** Drop the identities, which equal the saved ones after the verification. */
  function valueOf({ value }: RepositoryReading<A>) {
    return value;
  }

  return readWithSaved(host, saved, caller(saved), {
    provider: provider.provider,
    downloadHosts: [],
    read,
  }).pipe(Effect.map(valueOf));
}

/** Read the present commit of a source branch, or null for an absent one. */
function readSourceTip(routed: RoutedReview, ref: string) {
  const { provider, request } = routed;

  /** Read the branch from the verified source. */
  function read({ api, path }: VerifiedRead) {
    return provider.tip(api, path, ref);
  }

  return readSaved(routed, request.source, read);
}

/** Locate the source. Its identity is verified when its branch is read. */
function sourcePlace({ request, services }: PlannedReview): ReviewPlace {
  const { source } = request;

  return {
    path: configuredPath(services, source),
    repositoryId: source.repositoryId,
  };
}

/** Locate the verified destination. */
function targetPlace({ request }: PlannedReview, { path }: Contact): ReviewPlace {
  return {
    path,
    repositoryId: request.destination.repositoryId,
  };
}

/** Read every review of the source branch, then the present commit of the target branch. */
const readPair = Effect.fn(function* (routed: RoutedReview, contact: Contact, pair: BranchPair) {
  const { provider } = routed;

  const { api, path } = contact;

  const reviews = yield* provider.find(
    api,
    targetPlace(routed, contact),
    sourcePlace(routed),
    pair.source.ref,
  );

  const target = yield* provider.tip(api, path, pair.target.ref);

  return {
    reviews,
    target,
  };
});

/** Name the target branch that the approval relies on. */
function approvedTargetRef(request: ReviewRequest) {
  return request.kind === "open" ? request.opening.target.ref : request.targetRef;
}

/** Compare the approved review of a change with the present one. */
function presentRefusal({ request }: PlannedReview, { version }: ChangeTerms, review: ReviewState) {
  const selected = {
    targetRef: approvedTargetRef(request),
    version,
  };

  return updateRefusal(selected, request.destination.principalId, review);
}

/** Detect an open review to one target branch. */
function isOpenTo({ state, target }: ReviewState, targetRef: string) {
  return state === "open" && target.ref === targetRef;
}

/** Describe a review without its text. A missing one stays missing. */
function describeReview(
  review:
    /** The host shows this review. */
    | ReviewState
    /** No review was found. */
    | undefined,
): ReviewPreview["review"] {
  if (review === undefined) {
    return null;
  }

  const { id, number, url, state, draft, source, target, head } = review;

  return {
    id,
    number,
    url,
    state,
    draft,
    sourceRef: source.ref,
    targetRef: target.ref,
    head,
    version: reviewVersion(review),
  };
}

/** Hold a write that passed every check of the host. */
type PreparedWrite = {
  /** Supply the request to send. */
  readonly request: WriteRequest;

  /** Supply the commit of the target branch before an opening, and null for a change. */
  readonly target: Tips["target"];
};

/** Identify a review by both names that the host gives it. */
function effectIdOf({ id, number }: ReviewState) {
  return `${id}/${number}`;
}

/** Name what a review shows in the form of the approved locator. */
function shownLocator({ kind }: ReviewTerms, { number, source, target }: ReviewState) {
  return kind === "update"
    ? numberLocator(number)
    : pairLocator(source.repositoryId, source.ref, target.ref);
}

/** Name the version of a review after the write. */
function shownRevision({ kind }: ReviewTerms, review: ReviewState, target: Tips["target"]) {
  if (kind === "update") {
    return reviewVersion(review);
  }

  // A deleted target branch has no commit to name.
  return target === null ? null : `${review.head}:${target}`;
}

/** Describe a review as the effect of a write. Everything comes from what the host shows. */
function evidenceOf(
  terms: ReviewTerms,
  review: ReviewState,
  operationId: HostEvidence["operationId"],
  target: Tips["target"],
): HostEvidence {
  return {
    operationId,
    effectId: effectIdOf(review),
    // The host operation accepts no empty ID, so a deleted account or repository proves nothing.
    principalId: review.authorId ?? "",
    repositoryId: review.target.repositoryId ?? "",
    locator: shownLocator(terms, review),
    revision: shownRevision(terms, review, target),
    payloadDigest: sha256(shownPayload(terms, review)),
  };
}

/** Add the marker of the operation to a new body. A title has no place for one. */
function markChange(change: TextChange, operationId: string): TextChange {
  if (change.field === "title") {
    return change;
  }

  return {
    field: "body",
    value: markBody(change.value, operationId),
  };
}

/** Check an opening against the present host and build its request. */
const prepareOpening = Effect.fn(function* (
  routed: RoutedReview,
  { opening }: OpeningTerms,
  contact: Contact,
  operationId: string,
) {
  const { reviews, target } = yield* readPair(routed, contact, opening);

  // The source is the last branch to be read, because it is the one that moves most often.
  const source = yield* readSourceTip(routed, opening.source.ref);

  const tips: Tips = {
    source,
    target,
  };

  yield* stopAt(openRefusal(opening, tips, reviews));

  const marked: ReviewOpening = {
    ...opening,
    body: markBody(opening.body, operationId),
  };

  const prepared: PreparedWrite = {
    request: routed.provider.creation(targetPlace(routed, contact), sourcePlace(routed), marked),
    target,
  };

  return prepared;
});

/** Check a change against the present review and build its request. */
const prepareChange = Effect.fn(function* (
  routed: RoutedReview,
  terms: ChangeTerms,
  { api, path }: Contact,
  operationId: string,
) {
  const { provider } = routed;

  const review = yield* provider.read(api, path, terms.number);

  yield* stopAt(presentRefusal(routed, terms, review));

  const prepared: PreparedWrite = {
    request: provider.edit(path, review, markChange(terms.change, operationId)),
    target: null,
  };

  return prepared;
});

/** Check the branches and the reviews of a write and build its request. */
function prepareReview(
  routed: RoutedReview,
  contact: Contact,
  operationId: string,
): Effect.Effect<PreparedWrite, CheckFailure> {
  const { terms } = routed;

  return terms.kind === "open"
    ? prepareOpening(routed, terms, contact, operationId)
    : prepareChange(routed, terms, contact, operationId);
}

/** Read who can read the approved destination now. Another repository at its path fails. */
function presentReaders({ provider, request }: RoutedReview, { api, path }: Contact) {
  return provider.visibility(api, path, request.destination.repositoryId);
}

/** Check a write against the present host and build its request. */
const prepareWrite = Effect.fn(function* (
  routed: RoutedReview,
  contact: Contact,
  operationId: string,
) {
  const prepared = yield* prepareReview(routed, contact, operationId);

  // The text is approved for these readers alone, so they are the last read of the host before the
  // write. Only the last check of the approval lies between them, which has to end within 30 seconds
  // of the start of the mark.
  const present = yield* presentReaders(routed, contact);

  yield* stopAt(audienceRefusal(routed.terms.visibility, present));

  return prepared;
});

/** Hold the review that the answer to the write of one call shows, whatever it proves. */
type AnsweredReview = {
  /** Hold the review. The sender replaces it once the host has answered. */
  review:
    /** The answer shows this review. */
    | ReviewState
    /** There is no answer, or it shows no review in the documented form. */
    | undefined;
};

/** Hold what the sender of one write receives from its call. */
type Sending = {
  /** Check the approval for the last time. */
  readonly mayStillSend: Effect.Effect<boolean>;

  /** Receive what the answer proves. */
  readonly progress: WriteProgress;

  /** Receive the review that the answer shows. */
  readonly answered: AnsweredReview;
};

/** Read the effect that the answer to a write shows, or nothing without a review. */
function effectIn(
  { terms }: RoutedReview,
  { target }: PreparedWrite,
  operationId: string,
  { review }: AnsweredReview,
) {
  return review === undefined ? undefined : evidenceOf(terms, review, operationId, target);
}

/** Run all checks and write once if they pass. The sending receives the answer. */
const writeChecked = Effect.fn(function* (
  routed: RoutedReview,
  { api, path }: VerifiedWrite,
  operationId: string,
  { mayStillSend, progress, answered }: Sending,
) {
  const contact: Contact = {
    api,
    path,
  };

  const prepared = yield* prepareWrite(routed, contact, operationId);

  /** Keep the review that the answer shows, and read the effect from it. */
  function learn(body: unknown) {
    // A review with another source than the approved one is found by no later look at the pair.
    answered.review = routed.provider.decode(body);

    return effectIn(routed, prepared, operationId, answered);
  }

  yield* sendPrepared(api, prepared.request, mayStillSend, progress, learn);
});

/** Verify the destination, then check and write with the same credential. */
const contactDestination = Effect.fn(function* (
  planned: PlannedReview,
  { operationId }: HostAttempt,
  sending: Sending,
) {
  const routed = yield* requireWritable(planned);

  const { host, caller } = planned.services;

  const { destination } = planned.request;

  /** Keep a refusal as a value, because the work may fail only with a refused read. */
  function run(verified: VerifiedWrite) {
    return Effect.result(writeChecked(routed, verified, operationId, sending));
  }

  const written = yield* writeWithSaved(host, destination, caller(destination), {
    provider: routed.provider.provider,
    run,
  });

  yield* Effect.fromResult(written);
});

/** Name the reason behind a failure from before the write. */
function checkReason(failure: CheckFailure): ReviewReason {
  if (failure instanceof ReviewRefused) {
    return failure.reason;
  }

  return failure instanceof AccessDenied ? "forbidden" : "unreachable";
}

/** Return the operation ID if a review carries its marker, and null for any other review. */
function claimedId({ body }: ReviewState, operationId: string) {
  return splitMarker(body).marker === markerOf(operationId) ? operationId : null;
}

/** Read every review of the source branch and the target branch from the saved destination. */
function readOpeningPair(routed: RoutedReview, { opening }: OpeningTerms) {
  /** Read with the verified credential. */
  function read(contact: Contact) {
    return readPair(routed, contact, opening);
  }

  return readSaved(routed, routed.request.destination, read);
}

/** List every review that an opening could have created. */
const observeOpening = Effect.fn(function* (
  routed: RoutedReview,
  terms: OpeningTerms,
  operationId: string,
) {
  const { reviews, target } = yield* readOpeningPair(routed, terms);

  /** Describe one review, whoever opened it. */
  function describe(review: ReviewState) {
    return evidenceOf(terms, review, claimedId(review, operationId), target);
  }

  return reviews.map(describe);
});

/** Describe the selected review. Only a changed body can carry the marker of the operation. */
const observeChange = Effect.fn(function* (
  routed: RoutedReview,
  terms: ChangeTerms,
  operationId: string,
) {
  const { provider, request } = routed;

  /** Read the review with the verified credential. */
  function read({ api, path }: Contact) {
    return provider.read(api, path, terms.number);
  }

  const review = yield* readSaved(routed, request.destination, read);

  return [evidenceOf(terms, review, claimedId(review, operationId), null)];
});

/** List the effects that could belong to a write. */
function listEffects(
  routed: RoutedReview,
  operationId: string,
): Effect.Effect<readonly HostEvidence[], RepositoryRefusal> {
  const { terms } = routed;

  return terms.kind === "open"
    ? observeOpening(routed, terms, operationId)
    : observeChange(routed, terms, operationId);
}

/** Look for the effect of a write through the route that a recorded decision enables. */
const observeWrite = Effect.fn(function* (planned: PlannedReview, operationId: string) {
  const routed = yield* requireRoute(planned);

  return yield* listEffects(routed, operationId);
});

/** Describe a planned review for the shared delivery. The holder receives the answered review. */
function hostWriteOf(planned: PlannedReview, answered: AnsweredReview): HostWrite<ReviewReason> {
  const { plan, services } = planned;

  /** Name why the route cannot carry the review now. */
  function withheld() {
    return withheldReason(planned);
  }

  /** List the present reviews that could belong to the operation. */
  function observe(operationId: string) {
    return observeWrite(planned, operationId);
  }

  /** Check the review at its destination, then write at most once. */
  function send(
    attempt: HostAttempt,
    mayStillSend: Effect.Effect<boolean>,
    progress: WriteProgress,
  ) {
    const sending: Sending = {
      mayStillSend,
      progress,
      answered,
    };

    return contactDestination(planned, attempt, sending).pipe(Effect.mapError(checkReason));
  }

  return {
    intent: plan.intent,
    payload: plan.payload,
    services,
    withheld,
    observe,
    send,
  };
}

/** Hold what the host shows about a write after its outcome. */
type Sighting = {
  /** Supply the review of the operation. */
  readonly review:
    /** The host shows this review. */
    | ReviewState
    /** No review is attributed to the operation. */
    | undefined;

  /** List every review of the source branch, in every state and to every target branch. */
  readonly reviews: readonly ReviewState[];

  /** Name the target branch that a further review would share. */
  readonly targetRef: string;

  /** Supply the present commits of both branches. */
  readonly tips: Tips;
};

/** Find the review of an attributed effect, whatever its state is now. */
function effectReview(outcome: HostOutcome, reviews: readonly ReviewState[]) {
  if (outcome.result !== "observed") {
    return undefined;
  }

  const { effectId } = outcome.receipt;

  /** Compare a review with the stored receipt. */
  function isEffect(review: ReviewState) {
    return effectIdOf(review) === effectId;
  }

  return reviews.find(isEffect);
}

/** Read every review and both branches of an opening. */
const readOpening = Effect.fn(function* (routed: RoutedReview, terms: OpeningTerms) {
  const { reviews, target } = yield* readOpeningPair(routed, terms);

  const tips: Tips = {
    source: yield* readSourceTip(routed, terms.opening.source.ref),
    target,
  };

  return {
    reviews,
    tips,
  };
});

/** Look at an opening after its outcome. */
const sightOpening = Effect.fn(function* (
  routed: RoutedReview,
  terms: OpeningTerms,
  outcome: HostOutcome,
) {
  const { reviews, tips } = yield* readOpening(routed, terms);

  const sighting: Sighting = {
    review: effectReview(outcome, reviews),
    reviews,
    targetRef: terms.opening.target.ref,
    tips,
  };

  return sighting;
});

/** Read the selected review, then everything else that shares its branches. */
const readSurroundings = Effect.fn(function* (
  routed: RoutedReview,
  contact: Contact,
  number: number,
) {
  const review = yield* routed.provider.read(contact.api, contact.path, number);

  const { reviews, target } = yield* readPair(routed, contact, review);

  return {
    review,
    reviews,
    target,
  };
});

/** Look at a changed review after its outcome. */
const sightChange = Effect.fn(function* (routed: RoutedReview, { number }: ChangeTerms) {
  /** Read with the verified credential. */
  function read(contact: Contact) {
    return readSurroundings(routed, contact, number);
  }

  const { review, reviews, target } = yield* readSaved(routed, routed.request.destination, read);

  const tips: Tips = {
    source: yield* readSourceTip(routed, review.source.ref),
    target,
  };

  const sighting: Sighting = {
    review,
    reviews,
    targetRef: review.target.ref,
    tips,
  };

  return sighting;
});

/** Look at the host after the outcome of a write. */
function sightWrite(
  routed: RoutedReview,
  outcome: HostOutcome,
): Effect.Effect<Sighting, RepositoryRefusal> {
  const { terms } = routed;

  return terms.kind === "open" ? sightOpening(routed, terms, outcome) : sightChange(routed, terms);
}

/** Read the number of a review. */
function numberOf({ number }: ReviewState) {
  return number;
}

/** List the numbers of the further open reviews with the same two branches. */
function otherNumbers({ review, reviews, targetRef }: Sighting) {
  /** Skip the review of the operation and every review that is not open to the same target. */
  function isOther(candidate: ReviewState) {
    return candidate.id !== review?.id && isOpenTo(candidate, targetRef);
  }

  return reviews.filter(isOther).map(numberOf);
}

/** Read the approved commits of an opening. A change names none. */
function approvedCommits(request: ReviewRequest): ReviewReceipt["approved"] {
  if (request.kind === "update") {
    return null;
  }

  const { source, target } = request.opening;

  return {
    source: source.revision,
    target: target.revision,
  };
}

/** Name the sides that left their approved commit. A change relies on no commit. */
function staleFor(request: ReviewRequest, tips: Tips) {
  const approved = approvedCommits(request);

  return approved === null ? [] : staleSides(approved, tips);
}

/** Read the host again after the outcome. */
const lookAgain = Effect.fn(function* (
  planned: PlannedReview,
  outcome: HostOutcome,
  answered: AnsweredReview,
) {
  const routed = yield* requireRoute(planned);

  const sighting = yield* sightWrite(routed, outcome);

  const { review, tips } = sighting;

  const observed: ReviewReceipt["observed"] = {
    // The answer can show a review that is not the approved one, and a person has to find it.
    review: describeReview(review ?? answered.review),
    tips,
    stale: staleFor(planned.request, tips),
    others: otherNumbers(sighting),
  };

  return observed;
});

/** Check a description of the host against the form that a receipt accepts. */
const decodeObserved = S.decodeUnknownOption(ReviewReceipt.fields.observed);

/** Accept a description without a review, or one whose page address a person sees completely. */
function hasClearAddress(observed: ReviewReceipt["observed"]) {
  const url = observed?.review?.url;

  return url === undefined || isVisibleAddress(url);
}

/** Keep a description that a receipt can hold, and drop any other one as a whole. */
function storableObservation(observed: ReviewReceipt["observed"]): ReviewReceipt["observed"] {
  // The text of a host can be anything, and it must not cost the receipt of a sent write. The form
  // of a receipt still permits a hidden character in an address, so that one is checked apart.
  return Option.getOrNull(Option.filter(decodeObserved(observed), hasClearAddress));
}

/** Describe the host after the outcome. Any failure leaves it unread and changes nothing. */
function observeOutcome(
  planned: PlannedReview,
  outcome: HostOutcome,
  answered: AnsweredReview,
): Effect.Effect<ReviewReceipt["observed"]> {
  /** Report that nothing is known about the present state. */
  function leaveUnread() {
    return Effect.succeed(null);
  }

  return lookAgain(planned, outcome, answered).pipe(
    Effect.map(storableObservation),
    Effect.catch(leaveUnread),
  );
}

/** Describe the part of a receipt that every call knows. */
function requestedFacts({ kind, source, destination }: ReviewRequest) {
  return {
    kind,
    source: identityOf(source),
    destination: identityOf(destination),
  };
}

/** Keep only what identifies the command, because the request also holds the title and the body. */
function receiptKey({ projectId, actorId, requestId, runId }: ReviewRequest): ReceiptKey {
  return {
    projectId,
    actorId,
    requestId,
    runId,
  };
}

/** Describe a refusal that was decided without the host. */
function refusedReceipt(request: ReviewRequest, reason: ReviewReason): ReviewReceipt {
  return {
    ...requestedFacts(request),
    result: "refused",
    reason,
    operationId: null,
    // The refused text of a commit can be anything, so the receipt does not repeat it.
    approved: null,
    effect: null,
    observed: null,
  };
}

/** Describe a review that no route carries, and store the receipt if its operation is stored. */
function withholdReview(
  { request, plan, services }: PlannedReview,
  { reason, stored }: WithheldEnd<ReviewReason>,
) {
  const receipt: ReviewReceipt = {
    ...refusedReceipt(request, reason),
    ...storedFact(stored),
  };

  /** Store the receipt under the command of the request. */
  function record(kept: ReviewReceipt) {
    return services.record(receiptKey(request), kept);
  }

  return keepWithheld(plan.intent, services, stored, receipt, record);
}

/**
 * Open or change one review, or return what is known about an earlier attempt.
 * It sends at most one write for an operation and never repeats a write without an answer.
 *
 * The receipt of a planned write is stored before the call returns it, also if the outcome is open.
 * A refusal of the request alone stores nothing. Neither does a call that is denied, or one that
 * could not confirm a repository before it sent anything.
 *
 * Read access is checked again after the host is read. A caller who lost it is denied, also after a
 * write, and the same command returns the stored outcome once the access is back.
 *
 * A disabled route, a source that the provider cannot name and a text that GitLab would not keep as
 * approved leave no operation and no receipt in the store, only an audit entry, and the approval
 * stays usable. If the decision is withdrawn only after the operation was stored, the receipt says
 * so in `stored` and is stored as well. An earlier write keeps its outcome, because its operation is
 * found before the route is judged.
 * @param request Requested write. The call works on a copy, so a later change has no effect.
 * @param authority Terms and grant of the approval.
 * @param services Trusted stores, configuration, credentials and checks.
 * @returns A receipt without the title and the body.
 */
export function publishReviewRequest(
  request: ReviewRequest,
  authority: Pick<
    HostCommand,
    /** Supply the terms of the approval. */
    | "scope"
    /** Supply the operation ID that the consumed approval created. */
    | "grant"
  >,
  services: ReviewServices,
): Effect.Effect<ReviewReceipt, HostFailure, SqlClient.SqlClient> {
  /** Report a refusal of the request alone. */
  function reportRefusal({ reason }: ReviewRefused) {
    return Effect.succeed(refusedReceipt(request, reason));
  }

  return Effect.gen(
    /** Plan the write, deliver it, read the host again and store the receipt. */
    function* publish() {
      const planned = yield* planReview(request, services);

      // Each run starts without an answer, because the same effect can run more than once.
      const answered: AnsweredReview = {
        review: undefined,
      };

      const end = yield* deliverWrite(hostWriteOf(planned, answered), authority);

      if (end.kind === "withheld") {
        return yield* withholdReview(planned, end);
      }

      const observed = yield* observeOutcome(planned, end.outcome, answered);

      // The caller can lose access while the host shows the review.
      yield* requireResultReads(planned.plan.intent, services);

      const receipt: ReviewReceipt = {
        ...requestedFacts(planned.request),
        ...settledFacts(end),
        approved: approvedCommits(planned.request),
        observed,
      };

      yield* services.record(receiptKey(planned.request), receipt);

      return receipt;
    },
  ).pipe(Effect.catchTag("ReviewRefused", reportRefusal));
}

/** Read the text of a request as it is, so that an approver sees also what the policy refuses. */
function writtenText(request: ReviewRequest): ReviewPreview["text"] {
  if (request.kind === "open") {
    const { title, body } = request.opening;

    return {
      kind: "open",
      opening: {
        title,
        body,
      },
    };
  }

  const decoded = decodeReviewEdit(request.change);

  // A change without a known form has no text that a write could give to the host.
  if (Result.isFailure(decoded)) {
    return null;
  }

  const change = decoded.success;

  if (change.field === "draft") {
    return null;
  }

  return {
    kind: "update",
    change,
  };
}

/** Hold what the checks at the branches and the reviews found. */
type InspectedReview = Pick<
  ReviewPreview,
  /** Supply the first reason against the write. */
  | "refusal"
  /** Supply the present commits of both branches. */
  | "tips"
  /** Supply the selected review, or the one that already proposes the same branches. */
  | "review"
>;

/** Describe a refusal from before the first read of a branch or a review. */
function unreadReview(refusal: ReviewReason): InspectedReview {
  return {
    refusal,
    tips: null,
    review: null,
  };
}

/** Describe a review for an approver. One with an unclear page address is left out. */
function describeForApprover(
  review:
    /** The host shows this review. */
    | ReviewState
    /** No review was found. */
    | undefined,
): ReviewPreview["review"] {
  const described = describeReview(review);

  if (described === null) {
    return null;
  }

  // A described review requires an address, so white space or a hidden character in the address
  // costs the whole description.
  return isVisibleAddress(described.url) ? described : null;
}

/** Check an opening against the present host without a write. */
const inspectOpening = Effect.fn(function* (routed: RoutedReview, terms: OpeningTerms) {
  const { opening } = terms;

  const { reviews, tips } = yield* readOpening(routed, terms);

  /** Detect a review that already proposes the same branches. */
  function isDuplicate(review: ReviewState) {
    return isOpenTo(review, opening.target.ref);
  }

  const inspected: InspectedReview = {
    refusal: openRefusal(opening, tips, reviews) ?? null,
    tips,
    review: describeForApprover(reviews.find(isDuplicate)),
  };

  return inspected;
});

/** Read the selected review, then the present commit of its target branch. */
const readSelected = Effect.fn(function* (
  { provider }: RoutedReview,
  { api, path }: Contact,
  number: number,
) {
  const review = yield* provider.read(api, path, number);

  const target = yield* provider.tip(api, path, review.target.ref);

  return {
    review,
    target,
  };
});

/** Check a change against the present review without a write. */
const inspectChange = Effect.fn(function* (routed: RoutedReview, terms: ChangeTerms) {
  /** Read with the verified credential. */
  function read(contact: Contact) {
    return readSelected(routed, contact, terms.number);
  }

  const { review, target } = yield* readSaved(routed, routed.request.destination, read);

  const tips: Tips = {
    source: yield* readSourceTip(routed, review.source.ref),
    target,
  };

  const inspected: InspectedReview = {
    refusal: presentRefusal(routed, terms, review) ?? null,
    tips,
    review: describeForApprover(review),
  };

  return inspected;
});

/** Check the branches and the reviews of a routed write without sending it. */
function inspectReview(routed: RoutedReview): Effect.Effect<InspectedReview, RepositoryRefusal> {
  const { terms } = routed;

  return terms.kind === "open" ? inspectOpening(routed, terms) : inspectChange(routed, terms);
}

/** Read who can read the destination now, with a connection of its own. */
function readAudience(routed: RoutedReview) {
  /** Read the readers with the verified credential. */
  function read(contact: Contact) {
    return presentReaders(routed, contact);
  }

  return readSaved(routed, routed.request.destination, read);
}

/** Check a routed write against the present host without sending it. */
const inspectRouted = Effect.fn(function* (routed: RoutedReview) {
  const { request, terms, plan } = routed;

  const visibility = yield* readAudience(routed);

  const refusal = audienceRefusal(terms.visibility, visibility);

  // Nobody can approve the text for other readers, so they end the preview before a branch or a
  // review is read. For a write the readers are the last read of the host. Only the last check of
  // the approval lies between them and the write, and it has to end within 30 seconds of the start
  // of the mark.
  const inspected = refusal === undefined ? yield* inspectReview(routed) : unreadReview(refusal);

  const preview: ReviewPreview = {
    ...inspected,
    visibility,
    text: writtenText(request),
    notices: plan.notices,
  };

  return preview;
});

/** Judge the route before any request, then check the write at the host. */
const inspectWrite = Effect.fn(function* (planned: PlannedReview) {
  const routed = yield* requireWritable(planned);

  return yield* inspectRouted(routed);
});

/** Describe a refusal from before the first request to the host. */
function unreadPreview(request: ReviewRequest, refusal: ReviewReason): ReviewPreview {
  return {
    ...unreadReview(refusal),
    visibility: null,
    text: writtenText(request),
    notices: noticesOf(request),
  };
}

/** Check the write of a request that nobody else can change. */
function previewOwnRequest(
  request: ReviewRequest,
  services: ReviewServices,
): Effect.Effect<ReviewPreview, RepositoryRefusal> {
  /** Report a refusal from before the host was read. */
  function reportUnread({ reason }: ReviewRefused) {
    return Effect.succeed(unreadPreview(request, reason));
  }

  return Effect.gen(
    /** Plan the write, then check it at the host between two checks of the access. */
    function* preview() {
      const planned = yield* planReview(request, services);

      // Even a disabled route tells something about the project and its hosts.
      return yield* inspectBetweenReads(planned.plan.intent, services, inspectWrite(planned));
    },
  ).pipe(Effect.catchTag("ReviewRefused", reportUnread));
}

/**
 * Check everything that a write would check except the approval, without a record and a write.
 * A refusal of the request alone comes first. Every later answer, also a failure, needs read access
 * to the source and the destination, before the checks and again after them.
 * @param request Requested write. The call works on a copy, so a later change has no effect.
 * @param services Trusted configuration, credentials and checks.
 * @returns The first reason against the write, its exact text and what the host shows now.
 */
export function previewReviewRequest(
  request: ReviewRequest,
  services: ReviewServices,
): Effect.Effect<ReviewPreview, RepositoryRefusal> {
  /** Copy the request when the call starts. */
  function previewCopy() {
    return previewOwnRequest(structuredClone(request), services);
  }

  return Effect.suspend(previewCopy);
}
