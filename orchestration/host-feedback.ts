import { Data, Effect, Option, Result, Schema as S } from "effect";
import type { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import type { Blocked } from "../core/guided.ts";
import {
  DiffRevision,
  type FeedbackReason,
  FeedbackReceipt,
  LinePosition,
  UpdateKind,
  type Visibility,
} from "../core/host-feedback.ts";
import { decodeHostIntent, type HostEvidence, type HostIntent } from "../core/host-operation.ts";
import type { RepositoryBinding } from "../core/repository.ts";
import { jsonDigest, sha256 } from "../digest.ts";
import type { SavedIssue } from "../memory/repository-issue.ts";
import { AccessDenied } from "../policies/access.ts";
import {
  changeRefusal,
  issueRefusal,
  linkRefusal,
  renderFeedback,
  resolvePosition,
  routeFor,
  textRefusal,
  type FeedbackHeader,
  type FeedbackRoute,
  type Selected,
  type SelectedChange,
  type ShownComment,
} from "../policies/host-feedback.ts";
import { audienceRefusal } from "../policies/readers.ts";
import { markBody, markerOf, splitMarker } from "../policies/review-request.ts";
import { hidesCharacters, isVisibleAddress } from "../policies/visible-text.ts";
import {
  feedbackNotices,
  feedbackPayload,
  shownPayload,
  type FeedbackNotice,
  type FeedbackProvider,
  type FeedbackTarget,
  type FeedbackTerms,
} from "../runtime/host-feedback.ts";
import {
  readWithSaved,
  writeWithSaved,
  type ReadRefusal,
  type RepositoryApi,
  type RepositoryReading,
  type RepositoryRefusal,
  type VerifiedWrite,
} from "../runtime/repository-host.ts";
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

/** Identify the command, its destination and the approved text with its readers. */
type Requested = {
  /** Identify the project whose policy governs the write. */
  readonly projectId: string;

  /** Identify the actor who asks for the write. */
  readonly actorId: string;

  /** Identify the command. One actor reuses it only to repeat the same write. */
  readonly requestId: string;

  /** Identify the run that the text is about. */
  readonly runId: string;

  /** Supply the verified repository and account that the write is limited to. */
  readonly destination: RepositoryBinding;

  /** Name who may read the repository at the time of the write. */
  readonly visibility: Visibility;

  /** Supply the text to publish, without the line of Tessera. */
  readonly text: string;
};

/** Ask for an update on the issue that the run was started from. */
export type IssueUpdate = Requested & {
  /** Select an update. */
  readonly kind: "issue.update";

  /** Identify the execution whose start captured the issue. */
  readonly executionId: string;

  /** Say what the update tells the readers. */
  readonly update: UpdateKind;

  /** Name the issue. */
  readonly issue: Selected;

  /** Supply the commit that the update is about. */
  readonly revision:
    /** The update is about this commit. */
    | string
    /** The update names no commit. */
    | null;
};

/** Ask for a general comment on a change. */
export type ChangeComment = Requested & {
  /** Select a general comment. */
  readonly kind: "change.comment";

  /** Name the change. */
  readonly change: Selected;

  /** Supply the commits of the change at the time of the approval. */
  readonly revision: DiffRevision;
};

/** Ask for a comment on one line of a change. */
export type ChangeFinding = Requested & {
  /** Select a finding. */
  readonly kind: "change.finding";

  /** Name the change. */
  readonly change: Selected;

  /** Supply the commits of the change at the time of the approval. */
  readonly revision: DiffRevision;

  /** Name the line. */
  readonly position: LinePosition;
};

/** Ask for one new comment. */
export type FeedbackRequest =
  /** Report on the issue of the run. */
  | IssueUpdate
  /** Comment on a change as a whole. */
  | ChangeComment
  /** Comment on one line of a change. */
  | ChangeFinding;

/** Receive what an approval of a comment covers. */
export type FeedbackPlan = {
  /** Describe the write as a host operation. */
  readonly intent: HostIntent;

  /** Supply the exact bytes that the intent names by their digest. */
  readonly payload: Uint8Array;

  /** Supply the exact body for the approver, without the marker of the operation. */
  readonly body: string;

  /** List what the host cannot prevent. The payload contains the same list. */
  readonly notices: readonly FeedbackNotice[];
};

/** Identify the command that a receipt belongs to, without its destination and its text. */
type ReceiptKey = Pick<
  Requested,
  /** Identify the project of the command. */
  | "projectId"
  /** Identify the actor of the command. */
  | "actorId"
  /** Identify the command. */
  | "requestId"
  /** Identify the run that the text is about. */
  | "runId"
>;

/** Identify the execution whose captured issue is wanted. */
type SourceKey = Pick<
  IssueUpdate,
  /** Identify the project of the run. */
  | "projectId"
  /** Identify the run. */
  | "runId"
  /** Identify the execution that the start created. */
  | "executionId"
>;

/** Receive the issue that an execution was started from. */
type RunSource = {
  /** Identify the actor who started the run. */
  readonly actorId: string;

  /** Supply the issue as the start captured it. */
  readonly source: SavedIssue;
};

/**
 * Supply everything that a publication trusts. No field comes from a request. The shared services
 * supply the store, both checks, the hosts and the reader of each repository.
 */
export type FeedbackServices = DeliveryServices & {
  /** Read the captured issue of an execution from the trusted store. It never changes. */
  readonly source: (key: SourceKey) => Effect.Effect<
    /** The execution was started from this issue. */
    | RunSource
    /** The execution was not started from an issue. */
    | null,
    SqlError,
    SqlClient.SqlClient
  >;

  /** Store the receipt of one call. It commits before it returns, and earlier receipts stay. */
  readonly record: (
    key: ReceiptKey,
    receipt: FeedbackReceipt,
  ) => Effect.Effect<
    void,
    /** The database fails, so nothing is known to be committed. */
    | SqlError
    /** The step runs inside a transaction or on a restored copy. */
    | Blocked,
    SqlClient.SqlClient
  >;

  /** List the recorded decisions. Without one every publication is disabled. */
  readonly routes: readonly FeedbackRoute<FeedbackProvider>[];
};

/** Receive what a write would meet now. */
export type FeedbackPreview = {
  /** Receive the first reason against the write. */
  readonly refusal:
    /** The write would be refused for this reason. */
    | FeedbackReason
    /** Every check passes. */
    | null;

  /** Receive the exact body, without the marker of the operation. */
  readonly body:
    /** The approval covers this body. */
    | string
    /** The request was refused before a body existed. */
    | null;

  /** Receive the line that the comment belongs to. A refused finding with a body has it too. */
  readonly position:
    /** The approval covers this line. */
    | LinePosition
    /** The text belongs to no line, or the request was refused before a body existed. */
    | null;

  /** Receive the address of the page that would receive the comment. */
  readonly url:
    /** The host shows the issue or the change here. */
    | string
    /**
     * The issue or the change was not read, the number belongs to something else, the repository has
     * other readers than the approved ones, or the address contains white space or a hidden
     * character.
     */
    | null;

  /** Receive who can read the repository now. */
  readonly visibility:
    /** The host reports these readers. */
    | Visibility
    /** The host was not asked. */
    | null;

  /** List what the host cannot prevent. */
  readonly notices: readonly FeedbackNotice[];
};

/** Validate the kind of an update. */
const decodeUpdate = S.decodeUnknownResult(UpdateKind);

/** Detect an update of an unknown kind. A text on a change names no kind. */
function hasUnknownUpdate(request: FeedbackRequest) {
  // A caller can pass data that no type has checked, and the body would repeat it as approved.
  return request.kind === "issue.update" && Result.isFailure(decodeUpdate(request.update));
}

/** Name and number a line as an approved position does. */
const { side: lineSide, line: lineNumber } = LinePosition.fields;

/** Validate the side and the number of a line. The path is left out, as it has its own reason. */
const decodeLine = S.decodeUnknownResult(
  S.Struct({
    /** Select the side whose numbers count. */
    side: lineSide,

    /** Supply the number of the line on that side. */
    line: lineNumber,
  }),
);

/** Detect a finding on a line that no file can have. Any other text names no line. */
function hasMalformedLine(request: FeedbackRequest) {
  return request.kind === "change.finding" && Result.isFailure(decodeLine(request.position));
}

/** Detect a value of another form than its type promises. */
function hasUnknownForm(request: FeedbackRequest) {
  return hasUnknownUpdate(request) || hasMalformedLine(request);
}

/** Find a tab or a line feed, which a text may contain but a path may not. */
const pathLayout = /[\t\n]/u;

/** Detect a path that an approver would not see as it is. Only a finding names one. */
function hidesPath(request: FeedbackRequest) {
  if (request.kind !== "change.finding") {
    return false;
  }

  const { path } = request.position;

  return pathLayout.test(path) || hidesCharacters(path);
}

/** Validate a commit with the rule of an approved change. */
const decodeCommit = S.decodeUnknownResult(DiffRevision.fields.head);

/** Accept only a complete object ID, because an abbreviation can name another commit later. */
function isCommit(value: string) {
  return Result.isSuccess(decodeCommit(value));
}

/** List every commit that a request names. */
function commitsOf(request: FeedbackRequest): readonly string[] {
  if (request.kind === "issue.update") {
    return request.revision === null ? [] : [request.revision];
  }

  const { head, base, start } = request.revision;

  return [head, base, start];
}

/** Name why the form of a request is refused. It needs no host. */
function formRefusal(request: FeedbackRequest):
  /** The request is refused for this reason. */
  | FeedbackReason
  /** The form is acceptable. */
  | undefined {
  if (hasUnknownForm(request)) {
    return "form";
  }

  const refused = textRefusal(request.text);

  if (refused !== undefined) {
    return refused;
  }

  if (hidesPath(request)) {
    return "hidden";
  }

  return commitsOf(request).every(isCommit) ? undefined : "revision";
}

/** Name the commit that a text is about, or null for an update without one. */
function commitOf(request: FeedbackRequest) {
  return request.kind === "issue.update" ? request.revision : request.revision.head;
}

/** Read the approved issue or change of a request. */
function selectionOf(request: FeedbackRequest) {
  return request.kind === "issue.update" ? request.issue : request.change;
}

/** Keep only what identifies the target, because a receipt accepts no further field. */
function targetOf(request: FeedbackRequest): Selected {
  const { id, number } = selectionOf(request);

  return {
    id,
    number,
  };
}

/** Collect what the line of Tessera says above a text. */
function headerOf(request: FeedbackRequest): FeedbackHeader {
  return {
    kind: request.kind,
    update: request.kind === "issue.update" ? request.update : null,
    runId: request.runId,
    revision: commitOf(request),
  };
}

/** Collect what the approval of an acceptable request covers. */
function approvedTerms(request: FeedbackRequest): FeedbackTerms {
  const common = {
    repositoryId: request.destination.repositoryId,
    visibility: request.visibility,
    target: targetOf(request),
    text: renderFeedback(headerOf(request), request.text),
  };

  if (request.kind === "issue.update") {
    return {
      ...common,
      kind: request.kind,
      revision: request.revision,
    };
  }

  if (request.kind === "change.comment") {
    return {
      ...common,
      kind: request.kind,
      revision: request.revision,
    };
  }

  return {
    ...common,
    kind: request.kind,
    revision: request.revision,
    position: request.position,
  };
}

/** Collect what the approval of a request covers, or name the first reason against it. */
function termsOf(request: FeedbackRequest): Result.Result<FeedbackTerms, FeedbackReason> {
  const refused = formRefusal(request);

  if (refused !== undefined) {
    return Result.fail(refused);
  }

  return Result.succeed(approvedTerms(request));
}

/** Name one line in the form of a locator segment. */
function lineSegment({ path, side, line }: LinePosition) {
  // A path can have characters that a locator refuses, and it is private, so only a digest appears.
  return jsonDigest([path, side, line]);
}

/** Name the thread or the line that receives the comment. */
function locatorOf(terms: FeedbackTerms) {
  const { number } = terms.target;

  if (terms.kind === "issue.update") {
    return `issue/${number}`;
  }

  if (terms.kind === "change.comment") {
    return `change/${number}`;
  }

  return `change/${number}/line/${lineSegment(terms.position)}`;
}

/** Describe the write as a host operation. An ID of another form throws. */
function intentFor(
  request: FeedbackRequest,
  terms: FeedbackTerms,
  payload: Uint8Array,
): HostIntent {
  const { projectId, actorId, requestId, runId, destination } = request;

  const payloadDigest = sha256(payload);

  const decoded = decodeHostIntent({
    projectId,
    actorId,
    requestId,
    runId,
    action: request.kind,
    // The text comes from Tessera and not from a repository, so only the destination is read.
    source: destination,
    sourceRevision: commitOf(request),
    destination,
    locator: locatorOf(terms),
    // No host offers a condition for a new comment.
    expected: null,
    candidate: payloadDigest,
    payloadDigest,
  });

  // No reason of a publication describes a malformed ID, so it is a defect as in the operation.
  return Result.getOrThrow(decoded);
}

/** Describe acceptable terms as a plan. */
function planFor(request: FeedbackRequest, terms: FeedbackTerms): FeedbackPlan {
  const payload = feedbackPayload(terms);

  return {
    intent: intentFor(request, terms, payload),
    payload,
    body: terms.text,
    notices: feedbackNotices,
  };
}

/**
 * Plan one comment without a host.
 * An ID of another form than a host operation accepts is a defect.
 * @param request Requested comment.
 * @returns What the approval covers, or the first reason against the request.
 */
export function feedbackPlan(
  request: FeedbackRequest,
): Result.Result<FeedbackPlan, FeedbackReason> {
  /** Describe the accepted terms. */
  function describe(terms: FeedbackTerms) {
    return planFor(request, terms);
  }

  return Result.map(termsOf(request), describe);
}

/** Stop a write before it is sent. */
class FeedbackRefused extends Data.TaggedError("FeedbackRefused")<{
  /** Receive the first reason against the write. */
  readonly reason: FeedbackReason;
}> {}

/** Hold one planned comment together with the services that carry it out. */
type PlannedFeedback = {
  /** Supply the request behind the plan. */
  readonly request: FeedbackRequest;

  /** Supply everything that the approved bytes name. */
  readonly terms: FeedbackTerms;

  /** Supply what the approval covers. */
  readonly plan: FeedbackPlan;

  /** Supply the issue that the execution of an update was started from. */
  readonly captured:
    /** The start captured this issue. */
    | RunSource
    /** The execution has no issue, or the text belongs to a change. */
    | null;

  /** Supply the trusted configuration, credentials and checks. */
  readonly services: FeedbackServices;
};

/** Hold a planned comment whose destination has a recorded decision. */
type RoutedFeedback = PlannedFeedback & {
  /** Supply the wire format of the installation. */
  readonly provider: FeedbackProvider;
};

/** Hold the terms of an update. */
type UpdateTerms = Extract<
  FeedbackTerms,
  {
    /** Select an update. */
    readonly kind: "issue.update";
  }
>;

/** Hold the terms of a finding. */
type FindingTerms = Extract<
  FeedbackTerms,
  {
    /** Select a finding. */
    readonly kind: "change.finding";
  }
>;

/** Hold the terms of a text on a change. */
type ChangeTerms = Exclude<FeedbackTerms, UpdateTerms>;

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
  | FeedbackRefused
  /** The host did not confirm the repository, gave no usable answer or ended the access. */
  | RepositoryRefusal;

/** Read the captured issue of an update. A text on a change relies on none. */
function readSource(
  request: FeedbackRequest,
  { source }: FeedbackServices,
): ReturnType<FeedbackServices["source"]> {
  if (request.kind !== "issue.update") {
    return Effect.succeed(null);
  }

  const { projectId, runId, executionId } = request;

  return source({
    projectId,
    runId,
    executionId,
  });
}

/** Plan a copy of a request together with the services that carry it out. */
const planWrite = Effect.fn(function* (requested: FeedbackRequest, services: FeedbackServices) {
  // The caller can change its object while a host answers, but the approved write must stay.
  const request = structuredClone(requested);

  const accepted = termsOf(request);

  if (Result.isFailure(accepted)) {
    return yield* new FeedbackRefused({
      reason: accepted.failure,
    });
  }

  const terms = accepted.success;

  const planned: PlannedFeedback = {
    request,
    terms,
    plan: planFor(request, terms),
    // Read here, because a write can report only a reason and would hide a failed database. The
    // source never changes, so its age does not matter when it is judged.
    captured: yield* readSource(request, services),
    services,
  };

  return planned;
});

/** Find the wire format that a recorded decision enables for the write. */
function providerFor({ request, services }: PlannedFeedback) {
  return routeFor(services.routes, request.kind, request.projectId, request.destination);
}

/** Build the configured web address of the destination. An alias without a mapping has no path. */
function webAddressOf({ request, services }: PlannedFeedback) {
  const { alias, webOrigin } = request.destination;

  const path = services.host.directory.mappings.get(alias)?.path ?? [];

  return [webOrigin, ...path].join("/");
}

/** Name why no route can carry the write. It needs no request to the host. */
function withheldReason(planned: PlannedFeedback):
  /** No route can carry the write for this reason. */
  | FeedbackReason
  /** The route of the destination can carry the write. */
  | undefined {
  if (providerFor(planned) === undefined) {
    return "disabled";
  }

  // The rendered body is not searched, because the line of Tessera contains no address.
  return linkRefusal(planned.request.text, webAddressOf(planned));
}

/** Compare the repository of a captured issue with the destination. IDs are unique at one host. */
function isSameRepository(captured: RepositoryBinding, destination: RepositoryBinding) {
  return (
    captured.apiRoot === destination.apiRoot && captured.repositoryId === destination.repositoryId
  );
}

/** Compare a captured issue with the approved one. */
function isSameIssue(captured: Selected, approved: Selected) {
  return captured.id === approved.id && captured.number === approved.number;
}

/** Detect that the actor of an update started its execution from exactly this issue. */
function startedFrom({ actorId, source }: RunSource, request: IssueUpdate) {
  return (
    actorId === request.actorId &&
    isSameRepository(source.binding, request.destination) &&
    isSameIssue(source.issue, request.issue)
  );
}

/** Name why an update does not belong to its run. A text on a change has no such rule. */
function originRefusal({ request, captured }: PlannedFeedback):
  /** The run did not start from the issue. */
  | FeedbackReason
  /** The run started from the issue, or the text belongs to a change. */
  | undefined {
  if (request.kind !== "issue.update") {
    return undefined;
  }

  if (captured === null) {
    return "origin";
  }

  return startedFrom(captured, request) ? undefined : "origin";
}

/** Require a recorded decision for the destination. It needs no request to the host. */
const requireRoute = Effect.fn(function* (planned: PlannedFeedback) {
  const provider = providerFor(planned);

  if (provider === undefined) {
    return yield* new FeedbackRefused({
      reason: "disabled",
    });
  }

  const routed: RoutedFeedback = {
    ...planned,
    provider,
  };

  return routed;
});

/** Require everything that can be judged without a request to the host. */
const requireSendable = Effect.fn(function* (planned: PlannedFeedback) {
  const reason = withheldReason(planned) ?? originRefusal(planned);

  if (reason !== undefined) {
    return yield* new FeedbackRefused({
      reason,
    });
  }

  return yield* requireRoute(planned);
});

/** Hold what the checks found at the issue or the change. */
type TargetCheck = {
  /** Supply the address of its page. */
  readonly url: FeedbackPreview["url"];

  /** Supply the proven place of the comment, or the first reason against it. */
  readonly place: Result.Result<FeedbackTarget, FeedbackReason>;
};

/** Hold what the checks found at the verified destination. */
type Inspection = TargetCheck & {
  /** Supply who can read the repository now. */
  readonly visibility: Visibility;
};

/** Keep the place of a comment only if no check found a reason. */
function judgePlace(
  reason:
    /** The check found this reason. */
    | FeedbackReason
    /** The check passed. */
    | undefined,
  place: FeedbackTarget,
): TargetCheck["place"] {
  return reason === undefined ? Result.succeed(place) : Result.fail(reason);
}

/** Check the present issue. */
const inspectIssue = Effect.fn(function* (
  { provider }: RoutedFeedback,
  { api, path }: Contact,
  { kind, target }: UpdateTerms,
) {
  const { number } = target;

  const shown = yield* provider.issue(api, path, number);

  const place: FeedbackTarget = {
    kind,
    number,
  };

  const checked: TargetCheck = {
    url: shown?.url ?? null,
    place: judgePlace(issueRefusal(target, shown), place),
  };

  return checked;
});

/** Check the present change for a comment whose place is already known. */
const inspectChange = Effect.fn(function* (
  { provider }: RoutedFeedback,
  { api, path }: Contact,
  { kind, repositoryId, target, revision }: ChangeTerms,
  place: FeedbackTarget,
) {
  const shown = yield* provider.change(api, path, target.number, repositoryId);

  const approved: SelectedChange = {
    ...target,
    kind,
    revision,
  };

  const checked: TargetCheck = {
    url: shown.url,
    place: judgePlace(changeRefusal(approved, shown), place),
  };

  return checked;
});

/** Prove the line of a finding, then check the present change. */
const inspectFinding = Effect.fn(function* (
  routed: RoutedFeedback,
  contact: Contact,
  terms: FindingTerms,
) {
  const { target, revision, position } = terms;

  const { number } = target;

  const { api, path } = contact;

  const file = yield* routed.provider.file(api, path, number, position.path);

  const line = resolvePosition(position, file);

  if (Result.isFailure(line)) {
    const unproven: TargetCheck = {
      url: null,
      place: Result.fail(line.failure),
    };

    return unproven;
  }

  const place: FeedbackTarget = {
    kind: terms.kind,
    number,
    revision,
    line: line.success,
    side: position.side,
  };

  // The change is read after the file, so that a push during the read of the file is still noticed.
  return yield* inspectChange(routed, contact, terms, place);
});

/** Check the issue or the change that would receive the comment. */
function inspectTarget(
  routed: RoutedFeedback,
  contact: Contact,
): Effect.Effect<TargetCheck, ReadRefusal> {
  const { terms } = routed;

  if (terms.kind === "issue.update") {
    return inspectIssue(routed, contact, terms);
  }

  if (terms.kind === "change.finding") {
    return inspectFinding(routed, contact, terms);
  }

  return inspectChange(routed, contact, terms, {
    kind: terms.kind,
    number: terms.target.number,
  });
}

/**
 * Describe a destination with other readers than the approved ones. Nobody can approve the text for
 * them, so the page and what the check of the target found stay out of the preview.
 */
function withheldInspection(
  refusal: FeedbackReason,
  visibility: Inspection["visibility"],
): Inspection {
  return {
    visibility,
    url: null,
    place: Result.fail(refusal),
  };
}

/** Describe a destination with the approved readers by what the check of the target found. */
function readInspection(checked: TargetCheck, visibility: Inspection["visibility"]): Inspection {
  return {
    ...checked,
    visibility,
  };
}

/** Run every check that asks the verified destination. The preview and the write share them. */
const inspectDestination = Effect.fn(function* (routed: RoutedFeedback, contact: Contact) {
  const { provider, request } = routed;

  const { api, path } = contact;

  const checked = yield* inspectTarget(routed, contact);

  // The text is approved for these readers alone, so they are the last read of the repository
  // before the write. The access facts of the caller and the last check of the approval still lie
  // between them. All of it has to end within 30 seconds of the start of the mark.
  const visibility = yield* provider.visibility(api, path, request.destination.repositoryId);

  const refusal = audienceRefusal(request.visibility, visibility);

  return refusal === undefined
    ? readInspection(checked, visibility)
    : withheldInspection(refusal, visibility);
});

/** Require that every check at the destination passed. */
function requirePlace({ place }: Inspection): Effect.Effect<FeedbackTarget, FeedbackRefused> {
  if (Result.isFailure(place)) {
    return Effect.fail(
      new FeedbackRefused({
        reason: place.failure,
      }),
    );
  }

  return Effect.succeed(place.success);
}

/** Keep the comment that the answer to the write shows, for a receipt whose own read fails. */
type AnswerMemory = {
  /** Hold the comment. The sender sets it at most once in a call. */
  comment:
    /** The answer shows this comment. */
    | ShownComment
    /** No answer showed a comment. */
    | null;
};

/** Hold what one attempt to write needs besides its plan. */
type Sending = {
  /** Identify the operation that the marker names. */
  readonly operationId: string;

  /** Check the approval for the last time. */
  readonly mayStillSend: Effect.Effect<boolean>;

  /** Receive what the answer proves. */
  readonly progress: WriteProgress;

  /** Receive the comment that the answer shows. */
  readonly memory: AnswerMemory;
};

/** Detect a comment that our account wrote for the operation. A copied marker does not count. */
function belongsTo(
  { authorId, text }: ShownComment,
  principalId: string,
  operationId: string,
): boolean {
  return authorId === principalId && splitMarker(text).marker === markerOf(operationId);
}

/** Describe a comment as the effect of an operation, or return nothing for any other comment. */
function evidenceOf(
  { request, terms, plan }: PlannedFeedback,
  comment: ShownComment,
  operationId: string,
): HostEvidence | undefined {
  const { principalId, repositoryId } = request.destination;

  if (!belongsTo(comment, principalId, operationId)) {
    return undefined;
  }

  return {
    operationId,
    effectId: comment.id,
    principalId,
    repositoryId,
    // The comment was read from the approved thread, and the digest covers its line.
    locator: plan.intent.locator,
    revision: null,
    payloadDigest: sha256(shownPayload(terms, comment)),
  };
}

/** Read the effect that the body of an accepted write shows, and remember its comment. */
function learnFrom(
  routed: RoutedFeedback,
  { path }: Contact,
  { operationId, memory }: Sending,
  body: unknown,
) {
  const { provider, terms } = routed;

  const comment = provider.decode(terms.kind, body, path, terms.target.number);

  if (comment === undefined) {
    return undefined;
  }

  memory.comment = comment;

  return evidenceOf(routed, comment, operationId);
}

/** Run all checks and write once if they pass. The progress receives the answer. */
const writeChecked = Effect.fn(function* (
  routed: RoutedFeedback,
  verified: VerifiedWrite,
  sending: Sending,
) {
  const { api, path } = verified;

  const { operationId, mayStillSend, progress } = sending;

  const place = yield* requirePlace(yield* inspectDestination(routed, verified));

  const body = markBody(routed.plan.body, operationId);

  /** Read the comment that the answer shows. */
  function learn(answer: unknown) {
    return learnFrom(routed, verified, sending, answer);
  }

  yield* sendPrepared(
    api,
    routed.provider.creation(path, place, body),
    mayStillSend,
    progress,
    learn,
  );
});

/** Verify the destination, then check and write with the same credential. */
const contactDestination = Effect.fn(function* (planned: PlannedFeedback, sending: Sending) {
  const routed = yield* requireSendable(planned);

  const { host, caller } = planned.services;

  const { destination } = planned.request;

  /** Keep a refusal as a value, because the work may fail only with a refused read. */
  function run(verified: VerifiedWrite) {
    return Effect.result(writeChecked(routed, verified, sending));
  }

  const written = yield* writeWithSaved(host, destination, caller(destination), {
    provider: routed.provider.provider,
    run,
  });

  yield* Effect.fromResult(written);
});

/** Name the reason behind a failure from before the write. */
function checkReason(failure: CheckFailure): FeedbackReason {
  if (failure instanceof FeedbackRefused) {
    return failure.reason;
  }

  return failure instanceof AccessDenied ? "forbidden" : "unreachable";
}

/** Read from the saved destination with its own grant. */
function readDestination<A>(
  { request, services, provider }: RoutedFeedback,
  read: (contact: Contact) => Effect.Effect<A, ReadRefusal>,
): Effect.Effect<A, RepositoryRefusal> {
  const { host, caller } = services;

  const { destination } = request;

  /** Drop the identities, which equal the saved ones after the verification. */
  function valueOf({ value }: RepositoryReading<A>) {
    return value;
  }

  return readWithSaved(host, destination, caller(destination), {
    provider: provider.provider,
    downloadHosts: [],
    read,
  }).pipe(Effect.map(valueOf));
}

/** Read every comment of the approved thread. */
const readComments = Effect.fn(function* (planned: PlannedFeedback) {
  const routed = yield* requireRoute(planned);

  const { provider, terms } = routed;

  /** Read with the verified credential. */
  function read({ api, path }: Contact) {
    return provider.comments(api, path, terms.kind, terms.target.number);
  }

  return yield* readDestination(routed, read);
});

/** List the comments that belong to an operation. Any other comment is no candidate. */
const observeWrite = Effect.fn(function* (planned: PlannedFeedback, operationId: string) {
  const effects: HostEvidence[] = [];

  for (const comment of yield* readComments(planned)) {
    const effect = evidenceOf(planned, comment, operationId);

    if (effect !== undefined) {
      effects.push(effect);
    }
  }

  return effects;
});

/** Describe a planned comment for the shared delivery. */
function hostWriteOf(planned: PlannedFeedback, memory: AnswerMemory): HostWrite<FeedbackReason> {
  const { plan, services } = planned;

  /** Name why the route cannot carry the comment now. */
  function withheld() {
    return withheldReason(planned);
  }

  /** List the present comments that belong to the operation. */
  function observe(operationId: string) {
    return observeWrite(planned, operationId);
  }

  /** Check the comment at its destination, then write at most once. */
  function send(
    { operationId }: HostAttempt,
    mayStillSend: Effect.Effect<boolean>,
    progress: WriteProgress,
  ) {
    const sending: Sending = {
      operationId,
      mayStillSend,
      progress,
      memory,
    };

    return contactDestination(planned, sending).pipe(Effect.mapError(checkReason));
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

/** Describe a comment for a receipt, without its text and its line. A missing one gives null. */
function describeComment(
  comment:
    /** The host shows this comment. */
    | ShownComment
    /** The thread does not contain the comment. */
    | undefined,
): FeedbackReceipt["observed"] {
  if (comment === undefined) {
    return null;
  }

  const { id, url, outdated } = comment;

  return {
    id,
    url,
    outdated,
  };
}

/** Find the comment of an attributed effect, whatever its text is now. */
function effectComment(comments: readonly ShownComment[], effectId: string) {
  /** Compare a comment with the stored receipt. */
  function isEffect({ id }: ShownComment) {
    return id === effectId;
  }

  return comments.find(isEffect);
}

/** Read the comment of a published text again. */
const lookAgain = Effect.fn(function* (planned: PlannedFeedback, effectId: string) {
  const comments = yield* readComments(planned);

  return describeComment(effectComment(comments, effectId));
});

/** Describe the comment that the answer of this call showed, if it is the attributed one. */
function rememberedComment({ comment }: AnswerMemory, effectId: string) {
  return comment?.id === effectId ? describeComment(comment) : null;
}

/** Check a description of the host against the form that a receipt accepts. */
const decodeObserved = S.decodeUnknownOption(FeedbackReceipt.fields.observed);

/** Accept a missing description, or one whose page address a person sees completely. */
function hasClearAddress(observed: FeedbackReceipt["observed"]) {
  return observed === null || isVisibleAddress(observed.url);
}

/** Keep a description that a receipt can hold, and drop any other one as a whole. */
function storableObservation(observed: FeedbackReceipt["observed"]): FeedbackReceipt["observed"] {
  // The text of a host can be anything, and it must not cost the receipt of a sent write. The form
  // of a receipt still permits a hidden character in an address, so that one is checked apart.
  return Option.getOrNull(Option.filter(decodeObserved(observed), hasClearAddress));
}

/** Describe the comment behind a published text. A failed read never changes the result. */
function observeOutcome(
  planned: PlannedFeedback,
  outcome: HostOutcome,
  memory: AnswerMemory,
): Effect.Effect<FeedbackReceipt["observed"]> {
  if (outcome.result !== "observed") {
    return Effect.succeed(null);
  }

  const { effectId } = outcome.receipt;

  /** Use the answer of this call instead, but show nothing to a caller who lost access. */
  function fallBack(failure: CheckFailure) {
    return Effect.succeed(
      failure instanceof AccessDenied ? null : rememberedComment(memory, effectId),
    );
  }

  // The remembered answer comes from the host too, so it is checked after the fallback.
  return lookAgain(planned, effectId).pipe(Effect.catch(fallBack), Effect.map(storableObservation));
}

/** Describe the part of a receipt that every call knows. */
function requestedFacts(request: FeedbackRequest) {
  const { apiRoot, repositoryId } = request.destination;

  return {
    kind: request.kind,
    repository: {
      apiRoot,
      repositoryId,
    },
    target: targetOf(request),
    visibility: request.visibility,
  };
}

/** Keep only what identifies the command, because the request also holds the text. */
function receiptKey({ projectId, actorId, requestId, runId }: FeedbackRequest): ReceiptKey {
  return {
    projectId,
    actorId,
    requestId,
    runId,
  };
}

/** Describe a refusal that was decided without the host. */
function refusedReceipt(
  request: FeedbackRequest,
  reason: FeedbackReason,
  payloadDigest: FeedbackReceipt["payloadDigest"],
): FeedbackReceipt {
  return {
    ...requestedFacts(request),
    result: "refused",
    reason,
    operationId: null,
    payloadDigest,
    effect: null,
    observed: null,
  };
}

/** Describe a comment that no route carries, and store the receipt if its operation is stored. */
function withholdFeedback(
  { request, plan, services }: PlannedFeedback,
  { reason, stored }: WithheldEnd<FeedbackReason>,
) {
  const { intent } = plan;

  const receipt: FeedbackReceipt = {
    ...refusedReceipt(request, reason, intent.payloadDigest),
    ...storedFact(stored),
  };

  /** Store the receipt under the command of the request. */
  function record(kept: FeedbackReceipt) {
    return services.record(receiptKey(request), kept);
  }

  return keepWithheld(intent, services, stored, receipt, record);
}

/**
 * Publish one approved text as a new comment, or return what is known about an earlier attempt.
 * It sends at most one write for an operation and never repeats a write without an answer.
 *
 * The receipt of a planned write is stored before the call returns it, also if the outcome is open.
 * A refusal of the request alone stores nothing. Neither does a call that is denied, or one that
 * could not confirm the repository before it sent anything.
 *
 * Read access is checked again after the comment is read. A caller who lost it is denied, also after
 * a write, and the same command returns the stored outcome once the access is back.
 *
 * A disabled route and a foreign link leave no operation and no receipt in the store, only an audit
 * entry, and the approval stays usable. If the decision is withdrawn only after the operation was
 * stored, the receipt says so in `stored` and is stored as well. An earlier write keeps its outcome,
 * because its operation is found before the route is judged.
 * @param request Requested comment.
 * @param authority Terms and grant of the approval.
 * @param services Trusted stores, configuration, credentials and checks.
 * @returns A receipt without the text and without the path of a line.
 */
export function publishFeedback(
  request: FeedbackRequest,
  authority: Pick<
    HostCommand,
    /** Supply the terms of the approval. */
    | "scope"
    /** Supply the operation ID that the consumed approval created. */
    | "grant"
  >,
  services: FeedbackServices,
): Effect.Effect<FeedbackReceipt, HostFailure, SqlClient.SqlClient> {
  /** Report a refusal of the request alone, from before a payload existed. */
  function reportRefusal({ reason }: FeedbackRefused) {
    return Effect.succeed(refusedReceipt(request, reason, null));
  }

  return Effect.gen(
    /** Plan the write, deliver it, read the comment again and store the receipt. */
    function* publish() {
      const planned = yield* planWrite(request, services);

      const { payloadDigest } = planned.plan.intent;

      // Start each run with an empty memory, because the same effect can run more than once.
      const memory: AnswerMemory = {
        comment: null,
      };

      const end = yield* deliverWrite(hostWriteOf(planned, memory), authority);

      if (end.kind === "withheld") {
        return yield* withholdFeedback(planned, end);
      }

      const observed = yield* observeOutcome(planned, end.outcome, memory);

      // The caller can lose access while the host shows the comment.
      yield* requireResultReads(planned.plan.intent, services);

      const receipt: FeedbackReceipt = {
        ...requestedFacts(planned.request),
        ...settledFacts(end),
        payloadDigest,
        observed,
      };

      yield* services.record(receiptKey(planned.request), receipt);

      return receipt;
    },
  ).pipe(Effect.catchTag("FeedbackRefused", reportRefusal));
}

/** Hold what an approver sees of the request itself, whatever the host shows. */
type ApprovedView = Pick<
  FeedbackPreview,
  /** Supply the exact body. */
  | "body"
  /** Supply the line of a finding. */
  | "position"
>;

/** Show nothing of a request that was refused before a body existed. */
const unplannedView: ApprovedView = {
  body: null,
  position: null,
};

/**
 * Keep only the parts of a position, because the one of a request can carry further fields.
 * @param position Approved line, as the request names it.
 * @returns A new position with the file, the side and the line alone.
 */
function findingPosition({ path, side, line }: LinePosition): LinePosition {
  return {
    path,
    side,
    line,
  };
}

/** Name the line of a finding. Any other text belongs to no line. */
function positionOf(terms: FeedbackTerms): FeedbackPreview["position"] {
  return terms.kind === "change.finding" ? findingPosition(terms.position) : null;
}

/** Show the body and the line of a planned write. */
function approvedView({ plan, terms }: PlannedFeedback): ApprovedView {
  return {
    body: plan.body,
    position: positionOf(terms),
  };
}

/**
 * Keep the address of a page only if an approver sees all of it.
 * @param url Address as the host sent it, or null without one.
 * @returns The same address, or null for one with white space or a hidden character.
 */
function clearAddress(url: FeedbackPreview["url"]): FeedbackPreview["url"] {
  if (url === null) {
    return null;
  }

  return isVisibleAddress(url) ? url : null;
}

/** Describe a refusal from before the first request to the host. */
function unreadPreview(view: ApprovedView, refusal: FeedbackReason): FeedbackPreview {
  return {
    ...view,
    refusal,
    url: null,
    visibility: null,
    notices: feedbackNotices,
  };
}

/** Describe what the checks at the destination found. */
function readPreview(planned: PlannedFeedback, inspection: Inspection): FeedbackPreview {
  const { place, url, visibility } = inspection;

  return {
    ...approvedView(planned),
    refusal: Result.isFailure(place) ? place.failure : null,
    url: clearAddress(url),
    visibility,
    notices: planned.plan.notices,
  };
}

/** Run the checks of the write in the same order without sending it. */
const inspectSendable = Effect.fn(function* (planned: PlannedFeedback) {
  const routed = yield* requireSendable(planned);

  /** Check with the verified credential. */
  function read(contact: Contact) {
    return inspectDestination(routed, contact);
  }

  return readPreview(planned, yield* readDestination(routed, read));
});

/** Check a planned write, and show its body also if it is refused before any request. */
function inspectWrite(planned: PlannedFeedback): Effect.Effect<FeedbackPreview, RepositoryRefusal> {
  /** Report a refusal from before the host was read. */
  function reportUnread({ reason }: FeedbackRefused) {
    return Effect.succeed(unreadPreview(approvedView(planned), reason));
  }

  return inspectSendable(planned).pipe(Effect.catchTag("FeedbackRefused", reportUnread));
}

/**
 * Check everything that a write would check except the approval, without a record and a write.
 * A refusal of the request alone comes first. Every later answer, also a failure of the host, needs
 * read access to the destination, before the checks and again after them.
 * @param request Requested comment.
 * @param services Trusted configuration, credentials and checks.
 * @returns The exact body, the first reason against the write and what the host shows now.
 */
export function previewFeedback(
  request: FeedbackRequest,
  services: FeedbackServices,
): Effect.Effect<
  FeedbackPreview,
  /** The host gave no usable answer, or the caller may not read the destination. */
  | RepositoryRefusal
  /** The database fails, so the origin of an update is unknown. */
  | SqlError,
  SqlClient.SqlClient
> {
  /** Report a refusal of the request alone, from before a body existed. */
  function reportUnplanned({ reason }: FeedbackRefused) {
    return Effect.succeed(unreadPreview(unplannedView, reason));
  }

  return Effect.gen(
    /** Plan the write, then check it at the host between two checks of the access. */
    function* preview() {
      const planned = yield* planWrite(request, services);

      // Even a disabled route tells something about the project and its hosts.
      return yield* inspectBetweenReads(planned.plan.intent, services, inspectWrite(planned));
    },
  ).pipe(Effect.catchTag("FeedbackRefused", reportUnplanned));
}
