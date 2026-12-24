import { Data, Effect, Result, Schema as S } from "effect";
import type { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import type { Blocked } from "../core/guided.ts";
import {
  decodeHostIntent,
  HostUnknown,
  type HostDenied,
  type HostEvidence,
  type HostIntent,
} from "../core/host-operation.ts";
import type { RepositoryBinding } from "../core/repository.ts";
import type { ObservedReview, ReviewReason, ReviewReceipt, Tips } from "../core/review-request.ts";
import { OperationId } from "../core/vocabulary.ts";
import { jsonDigest, sha256 } from "../digest.ts";
import { AccessDenied } from "../policies/access.ts";
import { boundRepositories } from "../policies/host-write.ts";
import {
  changeRefusal,
  markBody,
  markerOf,
  openingRefusal,
  openRefusal,
  reviewVersion,
  splitMarker,
  staleSides,
  updateRefusal,
  type ReviewChange,
  type ReviewOpening,
  type ReviewState,
  type ShownSide,
  type TextChange,
} from "../policies/review-request.ts";
import {
  confirmRepository,
  readWithSaved,
  writeWithSaved,
  type ReadRefusal,
  type RepositoryApi,
  type RepositoryCaller,
  type RepositoryHost,
  type RepositoryReading,
  type RepositoryRefusal,
  type VerifiedRead,
  type VerifiedWrite,
  type WriteAnswer,
  type WriteRequest,
} from "../runtime/repository-host.ts";
import {
  changeNotices,
  openingNotices,
  reviewPayload,
  shownPayload,
  type ReviewNotice,
  type ReviewPlace,
  type ReviewProvider,
  type ReviewTerms,
} from "../runtime/review-request.ts";
import {
  checkReads,
  reconcileHostOperation,
  runHostOperation,
  type HostAdapter,
  type HostAttempt,
  type HostCommand,
  type HostFailure,
  type HostOutcome,
  type HostReply,
  type HostServices,
} from "./host-operation.ts";

/** Identify the command and the two repositories of a review. */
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

/** Supply everything that a review trusts. No field comes from a request. */
export type ReviewServices = Pick<
  HostServices,
  /** Supply the durable store of intents and outcomes. */
  | "store"
  /** Resolve the current facts for the approval. */
  | "write"
  /** Check whether the caller may read a saved repository now. */
  | "read"
> & {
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

  /** Supply the configuration and the credentials of the repository hosts. */
  readonly host: RepositoryHost;

  /**
   * Identify who reads one saved repository from its host, and under which limits. The source and
   * the destination have grants of their own, so the facts are asked for each of them.
   */
  readonly caller: (saved: RepositoryBinding) => RepositoryCaller;

  /** Map each installation with a recorded decision for this route to its wire format. */
  readonly routes: ReadonlyMap<string, ReviewProvider>;
};

/** Receive what a write would meet now. */
export type ReviewPreview = {
  /** Receive the first reason against the write. */
  readonly refusal:
    /** The write would be refused for this reason. */
    | ReviewReason
    /** Every check passes. */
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
    /** No review was read or found. */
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
  const { source, destination, opening } = request;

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
  const { source, destination, version, change } = request;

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

/** List what the host cannot prevent for one kind of write. */
function noticesOf(kind: ReviewRequest["kind"]) {
  return kind === "open" ? openingNotices : changeNotices;
}

/** Describe acceptable terms as a plan. */
function planFor(request: ReviewRequest, terms: ReviewTerms): ReviewPlan {
  const payload = reviewPayload(terms);

  return {
    intent: intentFor(request, terms, payload),
    payload,
    notices: noticesOf(terms.kind),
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
  /** Supply the request behind the plan. */
  readonly request: ReviewRequest;

  /** Supply everything that the approved bytes name. */
  readonly terms: ReviewTerms;

  /** Supply what the approval covers. */
  readonly plan: ReviewPlan;

  /** Supply the trusted configuration, credentials and checks. */
  readonly services: ReviewServices;
};

/** Hold a planned write whose installation has a recorded decision. */
type RoutedReview = PlannedReview & {
  /** Supply the wire format of the installation. */
  readonly provider: ReviewProvider;
};

/** Hold the terms of an opening. */
type OpeningTerms = Extract<
  ReviewTerms,
  {
    /** Select an opening. */
    readonly kind: "open";
  }
>;

/** Hold the terms of a change. */
type ChangeTerms = Extract<
  ReviewTerms,
  {
    /** Select a change. */
    readonly kind: "update";
  }
>;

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

/** Plan a request together with the services that carry it out. */
const planReview = Effect.fn(function* (request: ReviewRequest, services: ReviewServices) {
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

  const provider = services.routes.get(request.destination.binding.adapter);

  if (provider === undefined) {
    return undefined;
  }

  const routed: RoutedReview = {
    ...planned,
    provider,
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

/** Require a recorded decision for the installation. It needs no request to the host. */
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
  const routed = yield* requireRoute(planned);

  yield* stopAt(hidesSource(routed) ? "source" : undefined);

  return routed;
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

/** Keep what one call learns, so that a failure after it cannot hide it. */
type Delivery = {
  /** Hold the first reason against the write from before it started. */
  refusal:
    /** The write did not start for this reason. */
    | ReviewReason
    /** Nothing has refused the write. */
    | null;

  /** Hold the answer to the write. */
  answer:
    /** The host reports this effect. */
    | HostEvidence
    /** The host refused the write. */
    | "rejected"
    /** The write has started, and no answer proves its result. */
    | "unknown"
    /** The write has not started. */
    | null;
};

/** Hold one call that may write. */
type ReviewCall = {
  /** Supply the planned write. */
  readonly planned: PlannedReview;

  /** Receive what the call learns. */
  readonly delivery: Delivery;
};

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

  // The source comes last, because its branch is the one that moves most often.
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

/** Check a write against the present host and build its request. */
function prepareWrite(
  routed: RoutedReview,
  contact: Contact,
  operationId: string,
): Effect.Effect<PreparedWrite, CheckFailure> {
  const { terms } = routed;

  return terms.kind === "open"
    ? prepareOpening(routed, terms, contact, operationId)
    : prepareChange(routed, terms, contact, operationId);
}

/** Read what the answer to a write proves. An answer in another form proves nothing. */
function learnedFrom(
  { provider, terms }: RoutedReview,
  { target }: PreparedWrite,
  operationId: string,
  answer: WriteAnswer,
): Delivery["answer"] {
  if (answer.outcome !== "accepted") {
    return answer.outcome;
  }

  const review = provider.decode(answer.body);

  return review === undefined ? "unknown" : evidenceOf(terms, review, operationId, target);
}

/** Run all checks and write once if they pass. The delivery receives the answer. */
const writeChecked = Effect.fn(function* (
  routed: RoutedReview,
  delivery: Delivery,
  { api, path }: VerifiedWrite,
  operationId: string,
  mayStillSend: Effect.Effect<boolean>,
) {
  /** Take the start back, because a write that fails was never sent. */
  function takeBack(failure: ReadRefusal) {
    delivery.answer = null;

    return Effect.fail(failure);
  }

  const contact: Contact = {
    api,
    path,
  };

  const prepared = yield* prepareWrite(routed, contact, operationId);

  // The authority can end while the host answers the checks, so nothing comes between it and the
  // write. A refused write does not ask, because a failed check can revoke the approval.
  const allowed = yield* mayStillSend;

  yield* stopAt(allowed ? undefined : "forbidden");

  // From here on, only an answer can prove that the write had no effect.
  delivery.answer = "unknown";

  const answer = yield* api.write(prepared.request).pipe(Effect.catch(takeBack));

  delivery.answer = learnedFrom(routed, prepared, operationId, answer);
});

/** Verify the destination, then check and write with the same credential. */
const contactDestination = Effect.fn(function* (
  { planned, delivery }: ReviewCall,
  { operationId }: HostAttempt,
  mayStillSend: Effect.Effect<boolean>,
) {
  const routed = yield* requireWritable(planned);

  const { host, caller } = planned.services;

  const { destination } = planned.request;

  /** Keep a refusal as a value, because the work may fail only with a refused read. */
  function run(verified: VerifiedWrite) {
    return Effect.result(writeChecked(routed, delivery, verified, operationId, mayStillSend));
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

/** Answer for one attempt from what the call has learned. */
function replyOf({ answer }: Delivery): Effect.Effect<HostReply, HostUnknown> {
  if (answer === "unknown") {
    return Effect.fail(new HostUnknown());
  }

  // Without an answer no write has started, so there is no effect either.
  if (answer === null) {
    return Effect.succeed("refused");
  }

  return Effect.succeed(answer === "rejected" ? "refused" : answer);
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

/** Look for the effect of a write through the route of its installation. */
const observeWrite = Effect.fn(function* (planned: PlannedReview, operationId: string) {
  const routed = yield* requireRoute(planned);

  return yield* listEffects(routed, operationId);
});

/** Report a failed observation, which proves neither an effect nor its absence. */
function leaveUnknown() {
  return new HostUnknown();
}

/** Describe the part of an adapter that never writes. */
function observingPart(planned: PlannedReview): Omit<
  HostAdapter,
  /** Leave out the part that can write. */
  "dispatch"
> {
  const { action, destination } = planned.plan.intent;

  const { apiRoot, principalId } = destination;

  /** List the present effects. The list never proves that a write had none. */
  function observe({ operationId }: HostAttempt) {
    return observeWrite(planned, operationId).pipe(Effect.mapError(leaveUnknown));
  }

  return {
    action,
    apiRoot,
    principalId,
    idempotencyMs: null,
    observe,
  };
}

/** Translate a review for the host operation. */
function writingAdapter(call: ReviewCall): HostAdapter {
  const { planned, delivery } = call;

  /** Keep the reason of a failure. */
  function keepReason(failure: CheckFailure) {
    delivery.refusal = checkReason(failure);

    return Effect.void;
  }

  /** Read the delivery only after the work has ended. */
  function reply() {
    return replyOf(delivery);
  }

  /** Write at most once. The answer to the write counts even if the access ends after it. */
  function dispatch(
    attempt: HostAttempt,
    _payload: Uint8Array,
    mayStillSend: Effect.Effect<boolean>,
  ) {
    return contactDestination(call, attempt, mayStillSend).pipe(
      Effect.catch(keepReason),
      Effect.flatMap(reply),
    );
  }

  return {
    ...observingPart(planned),
    dispatch,
  };
}

/** Look for the effect of an earlier write without any way to send another one. */
function recoveringAdapter(planned: PlannedReview): HostAdapter {
  /** Send nothing. Such an attempt has no effect, which is what a refusal says. */
  function dispatch() {
    return Effect.succeed("refused" as const);
  }

  return {
    ...observingPart(planned),
    dispatch,
  };
}

/** Supply the trusted services of the host operation for one adapter. */
function operationServices({ services }: PlannedReview, adapter: HostAdapter): HostServices {
  const { store, write, read, host, caller } = services;

  /** Ask the host for a saved repository with the grant of that repository. */
  function confirm(saved: RepositoryBinding) {
    return confirmRepository(host, saved, caller(saved));
  }

  return {
    store,
    adapter,
    confirm,
    write,
    read,
  };
}

/**
 * Judge the route each time before the current facts for the approval are resolved.
 * A route that cannot carry the write denies the approval, and the delivery keeps the reason.
 */
function judgedWrite({ planned, delivery }: ReviewCall): HostServices["write"] {
  const { write } = planned.services;

  /** Keep the reason here, because the denial of an approval cannot name it. */
  function denyApproval({ reason }: ReviewRefused) {
    delivery.refusal = reason;

    return Effect.fail(
      new AccessDenied({
        reason: "grant",
      }),
    );
  }

  return Effect.gen(
    /** Require a route that can carry the write, then resolve the facts. */
    function* resolve() {
      yield* requireWritable(planned).pipe(Effect.catchTag("ReviewRefused", denyApproval));

      return yield* write;
    },
  );
}

/** Supply the services of the call that may write. */
function writingServices(call: ReviewCall): HostServices {
  return {
    ...operationServices(call.planned, writingAdapter(call)),
    // The lookup of an earlier operation comes before the approval, so an earlier write keeps its
    // outcome. A check before the lookup would report a write that was sent as refused.
    write: judgedWrite(call),
  };
}

/** List every failure that ends a call although its write may have been sent. */
type RecoveryFailure = Exclude<
  HostFailure,
  /** A refusal only stops the look for the effect, so the outcome stays open. */
  RepositoryRefusal
>;

/** Look for the effect of a write whose outcome is open. It sends nothing. */
function recoverWrite(
  planned: PlannedReview,
  command: HostCommand,
  open: HostOutcome,
): Effect.Effect<HostOutcome, RecoveryFailure, SqlClient.SqlClient> {
  /** Keep the open outcome, because a write may have been sent whatever stops the look for it. */
  function keepOpen() {
    return Effect.succeed(open);
  }

  // The return type names no refusal, so a new one does not compile until it is listed here.
  return reconcileHostOperation(
    command,
    operationServices(planned, recoveringAdapter(planned)),
  ).pipe(
    Effect.catchTag(
      [
        "ReferenceRejected",
        "AccessDenied",
        "BindingFailure",
        "SecretFailure",
        "RepositoryDenied",
        "RepositoryFailure",
        "HostBudgetRefused",
      ],
      keepOpen,
    ),
  );
}

/** Write once, or look for the effect of an earlier write whose outcome is open. */
const runWrite = Effect.fn(function* (call: ReviewCall, command: HostCommand) {
  const { planned } = call;

  const outcome = yield* runHostOperation(command, writingServices(call));

  if (outcome.result !== "uncertain") {
    return outcome;
  }

  return yield* recoverWrite(planned, command, outcome);
});

/** Read the reason if this call denied the approval itself, and null for any other denial. */
function ownReason({ refusal }: Delivery, { reason }: HostDenied) {
  // The dispatch keeps a reason as well, but no call that got so far is denied as "approval".
  return reason === "approval" ? refusal : null;
}

/** Turn a denial that the route caused into a refusal, and keep any other denial. */
function explainDenial(
  delivery: Delivery,
  denied: HostDenied,
): Effect.Effect<
  never,
  /** The denial has another cause than the route. */
  | HostDenied
  /** The route cannot carry the write, so nothing was sent. */
  | ReviewRefused
> {
  const reason = ownReason(delivery, denied);

  if (reason === null) {
    return Effect.fail(denied);
  }

  return Effect.fail(
    new ReviewRefused({
      reason,
    }),
  );
}

/** Run a write, and refuse it like a malformed request if its route cannot carry it. */
function runRoutedWrite(call: ReviewCall, command: HostCommand) {
  /** Look for the reason that this call kept. */
  function explain(denied: HostDenied) {
    return explainDenial(call.delivery, denied);
  }

  return runWrite(call, command).pipe(Effect.catchTag("HostDenied", explain));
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
const lookAgain = Effect.fn(function* (planned: PlannedReview, outcome: HostOutcome) {
  const routed = yield* requireRoute(planned);

  const sighting = yield* sightWrite(routed, outcome);

  const { review, tips } = sighting;

  const observed: ReviewReceipt["observed"] = {
    review: describeReview(review),
    tips,
    stale: staleFor(planned.request, tips),
    others: otherNumbers(sighting),
  };

  return observed;
});

/** Describe the host after the outcome. Any failure leaves it unread and changes nothing. */
function observeOutcome(
  planned: PlannedReview,
  outcome: HostOutcome,
): Effect.Effect<ReviewReceipt["observed"]> {
  /** Report that nothing is known about the present state. */
  function leaveUnread() {
    return Effect.succeed(null);
  }

  return lookAgain(planned, outcome).pipe(Effect.catch(leaveUnread));
}

/** Keep only what identifies a repository. */
function identityOf({ apiRoot, repositoryId }: RepositoryBinding) {
  return {
    apiRoot,
    repositoryId,
  };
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

/** Describe a refusal that was decided without the host. No call stores this receipt. */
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

/** Name the reason that this call saw for a write without an effect. */
function seenReason({ refusal, answer }: Delivery) {
  return answer === "rejected" ? answer : refusal;
}

/** Validate an operation ID for a receipt. */
const decodeOperationId = S.decodeUnknownResult(OperationId);

/** Describe the part of a receipt that the stored outcome decides. */
function outcomeFacts(
  outcome: HostOutcome,
  delivery: Delivery,
): Pick<
  ReviewReceipt,
  /** Say what is known about the write. */
  | "result"
  /** Name the reason for a refusal that this call saw. */
  | "reason"
  /** Identify the operation behind a published write. */
  | "operationId"
  /** Supply the stored receipt of the effect. */
  | "effect"
> {
  if (outcome.result === "observed") {
    return {
      result: "published",
      reason: null,
      // The store has validated the ID already, so another form is a defect.
      operationId: Result.getOrThrow(decodeOperationId(outcome.operationId)),
      effect: outcome.receipt,
    };
  }

  if (outcome.result === "absent") {
    return {
      result: "refused",
      reason: seenReason(delivery),
      operationId: null,
      effect: null,
    };
  }

  return {
    result: "uncertain",
    reason: null,
    operationId: null,
    effect: null,
  };
}

/**
 * Open or change one review, or return what is known about an earlier attempt.
 * It sends at most one write for an operation and never repeats a write without an answer.
 *
 * The receipt of a planned write is stored before the call returns it, also if the outcome is open.
 * A refusal of the request alone stores nothing. Neither does a call that is denied, or one that
 * could not confirm a repository before it sent anything.
 *
 * A disabled route and a source that the provider cannot name leave no operation and no receipt in
 * the store, only an audit entry, and the approval stays usable. An earlier write keeps its
 * outcome, because its operation is found before the route is judged.
 * @param request Requested write.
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
  const { scope, grant } = authority;

  /** Report a refusal that was decided without the host. */
  function reportRefusal({ reason }: ReviewRefused) {
    return Effect.succeed(refusedReceipt(request, reason));
  }

  return Effect.gen(
    /** Plan the write, run it as a host operation, read the host again and store the receipt. */
    function* publish() {
      const planned = yield* planReview(request, services);

      const { intent, payload } = planned.plan;

      const delivery: Delivery = {
        refusal: null,
        answer: null,
      };

      const call: ReviewCall = {
        planned,
        delivery,
      };

      const command: HostCommand = {
        intent,
        scope,
        grant,
        payload,
      };

      const outcome = yield* runRoutedWrite(call, command);

      const receipt: ReviewReceipt = {
        ...requestedFacts(request),
        ...outcomeFacts(outcome, delivery),
        approved: approvedCommits(request),
        observed: yield* observeOutcome(planned, outcome),
      };

      yield* services.record(receiptKey(request), receipt);

      return receipt;
    },
  ).pipe(Effect.catchTag("ReviewRefused", reportRefusal));
}

/** Check an opening against the present host without a write. */
const inspectOpening = Effect.fn(function* (routed: RoutedReview, terms: OpeningTerms) {
  const { opening } = terms;

  const { reviews, tips } = yield* readOpening(routed, terms);

  /** Detect a review that already proposes the same branches. */
  function isDuplicate(review: ReviewState) {
    return isOpenTo(review, opening.target.ref);
  }

  const inspected: ReviewPreview = {
    refusal: openRefusal(opening, tips, reviews) ?? null,
    tips,
    review: describeReview(reviews.find(isDuplicate)),
    notices: routed.plan.notices,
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

  const inspected: ReviewPreview = {
    refusal: presentRefusal(routed, terms, review) ?? null,
    tips,
    review: describeReview(review),
    notices: routed.plan.notices,
  };

  return inspected;
});

/** Check a routed write against the present host without sending it. */
function inspectRouted(routed: RoutedReview): Effect.Effect<ReviewPreview, RepositoryRefusal> {
  const { terms } = routed;

  return terms.kind === "open" ? inspectOpening(routed, terms) : inspectChange(routed, terms);
}

/** Judge the route before any request, then check the write at the host. */
const inspectWrite = Effect.fn(function* (planned: PlannedReview) {
  const routed = yield* requireWritable(planned);

  return yield* inspectRouted(routed);
});

/** Describe a refusal from before the first request to the host. */
function unreadPreview({ kind }: ReviewRequest, refusal: ReviewReason): ReviewPreview {
  return {
    refusal,
    tips: null,
    review: null,
    notices: noticesOf(kind),
  };
}

/** Require that the caller may read the source and the destination now. */
function requireReads({ plan, services }: PlannedReview) {
  return checkReads(plan.intent, boundRepositories(plan.intent), services);
}

/**
 * Check everything that a write would check except the approval, without a record and a write.
 * A refusal of the request alone comes first. Every later answer, also a failure, needs read access
 * to the source and the destination, before the checks and again after them.
 * @param request Requested write.
 * @param services Trusted configuration, credentials and checks.
 * @returns The first reason against the write and what the host shows now.
 */
export function previewReviewRequest(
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
      yield* requireReads(planned);

      const inspected = yield* Effect.result(inspectWrite(planned));

      // The caller can lose access while the host answers, so a failure is withheld as well.
      yield* requireReads(planned);

      return yield* Effect.fromResult(inspected);
    },
  ).pipe(Effect.catchTag("ReviewRefused", reportUnread));
}
