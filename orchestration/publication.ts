import { Data, Effect, Result } from "effect";
import type { SqlClient } from "effect/sql";
import {
  decodeHostIntent,
  HostUnknown,
  type HostDenied,
  type HostEvidence,
  type HostIntent,
} from "../core/host-operation.ts";
import { parseReference, type Directory, type RepositoryBinding } from "../core/repository.ts";
import { sha256 } from "../digest.ts";
import { AccessDenied } from "../policies/access.ts";
import {
  destinationRefusal,
  publicationAddress,
  publicationPayload,
  remoteState,
  updateRefusal,
  type PublicationReason,
  type PushTarget,
  type RefUpdate,
  type RemoteState,
} from "../policies/branch-publication.ts";
import { boundRepositories } from "../policies/host-write.ts";
import {
  confirmRepository,
  useSavedCredential,
  type RepositoryCaller,
  type RepositoryHost,
  type RepositoryRefusal,
  type SavedCredential,
} from "../runtime/repository-host.ts";
import type { EngineeringSnapshot } from "../workflows/artifacts.ts";
import { engineeringRoute } from "../workflows/engineering.ts";
import type { Project } from "../workspace/allocation.ts";
import { hasPrivatePaths, isAncestor, isCommit, isReachable } from "../workspace/delivery-git.ts";
import {
  probePush,
  pushRef,
  readBranches,
  remoteAddresses,
  stagingRepository,
  withStaging,
  type PublicationFailure,
  type PushAccess,
  type PushAnswer,
  type Staging,
} from "../workspace/publication.ts";
import {
  checkReads,
  runHostOperation,
  type HostAdapter,
  type HostAttempt,
  type HostCommand,
  type HostFailure,
  type HostOutcome,
  type HostReply,
  type HostServices,
} from "./host-operation.ts";

/** Ask for the publication of one accepted commit to one branch. */
export type PublicationRequest = {
  /** Identify the project whose policy governs the push. */
  readonly projectId: string;

  /** Identify the actor who asks for the push. */
  readonly actorId: string;

  /** Identify the command. One actor reuses it only to repeat the same push. */
  readonly requestId: string;

  /** Identify the run that the push belongs to. */
  readonly runId: string;

  /** Supply the registered checkout that holds the accepted commit. */
  readonly project: Project;

  /** Name the Git remote whose push address must be the destination. */
  readonly remote: string;

  /** Supply the verified repository that the commit comes from. */
  readonly source: RepositoryBinding;

  /** Supply the verified repository and account that the push is limited to. */
  readonly destination: RepositoryBinding;

  /** Describe the change of the branch. */
  readonly update: RefUpdate;

  /**
   * Supply the record whose acceptance covers the commit. Load it from trusted storage. A replay
   * shows that the record is consistent, but not who wrote it.
   */
  readonly engineering: EngineeringSnapshot;
};

/** Receive what an approval of a publication covers. */
export type PublicationPlan = {
  /** Describe the push as a host operation. */
  readonly intent: HostIntent;

  /** Supply the exact bytes that the intent names by their digest. */
  readonly payload: Uint8Array;

  /** Supply the address that receives the push. */
  readonly address: string;

  /** Supply the base commit of the accepted change. */
  readonly base: string;
};

/** Name the write in the intent and in the adapter, which must agree. */
const publishAction = "ref.update";

/** Replay the record of a change. Only an accepted one has a route here. */
function acceptedRoute(engineering: EngineeringSnapshot) {
  /** Read the route, which throws for a malformed or stale record. */
  function replay() {
    return engineeringRoute(engineering);
  }

  const replayed = Result.try(replay);

  if (Result.isFailure(replayed)) {
    return undefined;
  }

  const route = replayed.success;

  return route.status === "accepted" ? route : undefined;
}

/** Return the reference of an acceptance that covers exactly this commit of this project. */
function acceptanceReference({ projectId, update, engineering }: PublicationRequest) {
  const route = acceptedRoute(engineering);

  const { plan } = engineering;

  /** Compare the accepted commit and the project of the record with the request. */
  function coversRequest() {
    return route?.artifact.revision === update.revision && plan.projectId === projectId;
  }

  return coversRequest() ? route?.reference : undefined;
}

/** Select the repository that the configuration has under an alias now. */
function selectConfigured(directory: Directory, alias: string): PushTarget {
  return parseReference(
    directory,
    {
      kind: "alias",
      alias,
    },
    new Map(),
  );
}

/** Describe the push as a host operation. An ID of another form throws. */
function intentFor(request: PublicationRequest, payload: Uint8Array): HostIntent {
  const { projectId, actorId, requestId, runId, source, destination, update } = request;

  const { ref, expected, revision } = update;

  const decoded = decodeHostIntent({
    projectId,
    actorId,
    requestId,
    runId,
    action: publishAction,
    source,
    sourceRevision: revision,
    destination,
    locator: ref,
    expected,
    candidate: revision,
    payloadDigest: sha256(payload),
  });

  // No reason of a publication describes a malformed ID, so it is a defect as in the operation.
  return Result.getOrThrow(decoded);
}

/**
 * Plan a publication without contacting a host.
 * @param directory Configured installations and repositories.
 * @param request Requested publication.
 * @returns The plan to approve, or the first reason against it.
 * @throws If the project, actor, request or run ID has another form than a host operation accepts.
 */
export function publicationPlan(
  directory: Directory,
  request: PublicationRequest,
): Result.Result<PublicationPlan, PublicationReason> {
  const { destination, update, engineering } = request;

  const malformed = updateRefusal(update);

  if (malformed !== undefined) {
    return Result.fail(malformed);
  }

  const acceptance = acceptanceReference(request);

  if (acceptance === undefined) {
    return Result.fail("unaccepted");
  }

  const configured = selectConfigured(directory, destination.alias);

  if (Result.isFailure(configured)) {
    return Result.fail("destination");
  }

  const address = publicationAddress(configured.success);

  const { base } = engineering.plan;

  const payload = publicationPayload(address, update, {
    base,
    acceptance,
  });

  return Result.succeed({
    intent: intentFor(request, payload),
    payload,
    address,
    base,
  });
}

/** Supply everything that a publication trusts. No field comes from a request. */
export type PublicationServices = Pick<
  HostServices,
  /** Supply the durable store of intents and outcomes. */
  | "store"
  /** Resolve the current facts for the approval. */
  | "write"
  /** Check whether the caller may read a saved repository now. */
  | "read"
> & {
  /** Supply the configuration and the credentials of the repository hosts. */
  readonly host: RepositoryHost;

  /**
   * Identify who reads one saved repository from its host, and under which limits. The source and
   * the destination have grants of their own, so the facts are asked for each of them.
   */
  readonly caller: (saved: RepositoryBinding) => RepositoryCaller;

  /**
   * List the names of the installations whose push route has a recorded decision. The decision
   * states three facts. The account of the installation cannot bypass branch protections or
   * rulesets. Every agent runs as another user or in a container with its own process namespace,
   * because any other agent could read the token from the environment of Git. The installation
   * serves the smart HTTP protocol of Git. Without it Git can fall back to WebDAV, which ignores
   * the expected value.
   */
  readonly routes: ReadonlySet<string>;
};

/** Receive what a push would meet now. */
export type PublicationPreview = {
  /** Receive the commit that the branch has now. */
  readonly tip:
    /** The branch is at this commit. */
    | string
    /** The branch does not exist, or it was not read. */
    | null;

  /** Receive the first reason against the push. */
  readonly refusal:
    /** A push would be refused for this reason. */
    | PublicationReason
    /** Every check passes. */
    | null;
};

/** Stop a publication before the work with its destination starts. */
class PublicationRefused extends Data.TaggedError("PublicationRefused")<{
  /** Receive the first reason against the publication. */
  readonly reason: PublicationReason;
}> {}

/** Hold one planned publication together with the services that carry it out. */
type Publication = {
  /** Supply the request behind the plan. */
  readonly request: PublicationRequest;

  /** Supply what the approval covers. */
  readonly plan: PublicationPlan;

  /** Supply the trusted configuration, credentials and checks. */
  readonly services: PublicationServices;
};

/** Plan a request against the present configuration. */
const openPublication = Effect.fn(function* (
  request: PublicationRequest,
  services: PublicationServices,
) {
  const planned = publicationPlan(services.host.directory, request);

  if (Result.isFailure(planned)) {
    return yield* new PublicationRefused({
      reason: planned.failure,
    });
  }

  const publication: Publication = {
    request,
    plan: planned.success,
    services,
  };

  return publication;
});

/** Read the change of the branch from the intent, so that a push sends what was approved. */
function updateOf({ intent }: PublicationPlan): RefUpdate {
  return {
    ref: intent.locator,
    expected: intent.expected,
    revision: intent.candidate,
  };
}

/** Name the reason behind a step of Git that failed before a push. */
function failureReason({ step }: PublicationFailure): PublicationReason {
  return step === "remote" ? "remote" : "unreachable";
}

/** Require that the configuration and the Git remote lead to the approved destination now. */
const requireDestination = Effect.fn(function* ({ request, plan, services }: Publication) {
  const { host, routes } = services;

  const { directory } = host;

  const { destination } = plan.intent;

  const addresses = yield* remoteAddresses(request.project, request.remote);

  /** Select the configured repository behind one push address. */
  function selectPushed(address: string): PushTarget {
    return parseReference(
      directory,
      {
        kind: "remote",
        fetch: address,
        push: [address],
      },
      new Map(),
    );
  }

  const reason = destinationRefusal({
    destination,
    configured: selectConfigured(directory, destination.alias),
    pushed: addresses.map(selectPushed),
    routes,
  });

  if (reason !== undefined) {
    yield* new PublicationRefused({
      reason,
    });
  }
});

/** List every expected failure of work with the destination. */
type ContactFailure =
  /** The work did not start, because the destination or the staging repository is not usable. */
  | PublicationRefused
  /** The host did not confirm the destination, or the access to it ended. */
  | RepositoryRefusal;

/**
 * Work with the destination in a new staging repository. The check of the destination comes before
 * any request of Git, so Git never sends the token to a destination that a push may not reach. The
 * host operation looks up both repositories through the API before that.
 * @param publication Planned publication.
 * @param work Work with the private repository, the address and the token.
 * @returns The result of the work. It is withheld if the access to the destination ended.
 */
function contactDestination<A>(
  publication: Publication,
  work: (staging: Staging, access: PushAccess) => Effect.Effect<A>,
): Effect.Effect<A, ContactFailure> {
  const { request, plan, services } = publication;

  const { host, caller } = services;

  const { destination } = plan.intent;

  /** Verify the destination with the credential that the work receives. */
  function openAccess(staging: Staging) {
    /** Tie the token to the configured address. */
    function start({ token }: SavedCredential) {
      return work(staging, {
        address: plan.address,
        token,
      });
    }

    return useSavedCredential(host, destination, caller(destination), start);
  }

  /** Turn a failed step into the reason that a caller receives. */
  function refuseFailure(failure: PublicationFailure) {
    return Effect.fail(
      new PublicationRefused({
        reason: failureReason(failure),
      }),
    );
  }

  return Effect.gen(
    /** Check the destination, then prepare the repository and the access. */
    function* contact() {
      yield* requireDestination(publication);

      return yield* withStaging(request.project, openAccess);
    },
  ).pipe(Effect.catchTag("PublicationFailure", refuseFailure));
}

/** Receive what one check says about a push. */
type Check = Effect.Effect<
  /** The push is refused for this reason. */
  | PublicationReason
  /** The check passes. */
  | null
>;

/** Hold what the checks of one push compare. */
type Comparison = {
  /** Supply the bare repository in which Git runs. */
  readonly root: string;

  /** Describe the change of the branch. */
  readonly update: RefUpdate;

  /** Supply the base commit of the accepted change. */
  readonly base: string;

  /** Map the full name of each branch of the destination to its commit. */
  readonly branches: ReadonlyMap<string, string>;
};

/** Read the tip of the branch, which is null for an absent branch. */
function tipOf(branches: ReadonlyMap<string, string>, { ref }: RefUpdate) {
  return branches.get(ref) ?? null;
}

/** Require that the branch still has the expected value. */
function checkTip({ update, branches }: Comparison): Check {
  return Effect.succeed(tipOf(branches, update) === update.expected ? null : "stale");
}

/** Ask the objects of the project one question, and refuse the push unless the answer is yes. */
function checkObjects(reason: PublicationReason, ask: () => Promise<boolean>): Check {
  /** Read the answer. */
  async function judge() {
    try {
      return (await ask()) ? null : reason;
    } catch {
      // A failed command answers nothing, so it cannot permit a push.
      return reason;
    }
  }

  return Effect.promise(judge);
}

/** Require that the project holds the commit. */
function checkCommit({ root, update }: Comparison) {
  /** Look for the commit. */
  function holdsCommit() {
    return isCommit(root, update.revision);
  }

  return checkObjects("missing", holdsCommit);
}

/** Require that the commit contains the accepted base and the present value of the branch. */
function checkHistory({ root, update, base }: Comparison) {
  const { expected, revision } = update;

  /** Look for both commits. An absent branch has no value to keep. */
  async function continuesHistory() {
    const containsBase = await isAncestor(root, base, revision);

    return containsBase && (expected === null || (await isAncestor(root, expected, revision)));
  }

  return checkObjects("divergent", continuesHistory);
}

/** Require that no commit after the base contains a private path. */
function checkPaths({ root, update, base }: Comparison) {
  /** Search every commit of the change. */
  async function hasPublicPaths() {
    return !(await hasPrivatePaths(root, base, update.revision));
  }

  return checkObjects("private", hasPublicPaths);
}

/** Require that the destination has the base, so that only the accepted change is published. */
function checkBase({ root, base, branches }: Comparison) {
  /** Search the branches of the destination. */
  function reachesBase() {
    return isReachable(root, base, [...branches.values()]);
  }

  return checkObjects("base", reachesBase);
}

/** Name why a push with this answer did not move the branch, or null if it did. */
function answerRefusal(answer: PushAnswer):
  /** The push did not move the branch, or its answer proves nothing. */
  | PublicationReason
  /** The push moved the branch. */
  | null {
  if (answer === "updated") {
    return null;
  }

  return answer === "unknown" ? "unreachable" : answer;
}

/** Ask the host to open the same push without an update. */
function checkHost(staging: Staging, access: PushAccess, update: RefUpdate): Check {
  return probePush(staging, access, update).pipe(
    Effect.match({
      onFailure: failureReason,
      onSuccess: answerRefusal,
    }),
  );
}

/** Run the checks in order. The first refusal ends them. */
const firstRefusal = Effect.fn(function* (checks: readonly Check[]) {
  for (const check of checks) {
    const reason = yield* check;

    if (reason !== null) {
      return reason;
    }
  }

  return null;
});

/** Read the branches and compare them, the commit and the host with the plan. */
const runChecks = Effect.fn(function* (
  staging: Staging,
  access: PushAccess,
  plan: PublicationPlan,
) {
  const update = updateOf(plan);

  const branches = yield* readBranches(staging, access);

  const comparison: Comparison = {
    // The staging directory itself is no repository. Git needs the bare one inside of it.
    root: stagingRepository(staging.directory),
    update,
    base: plan.base,
    branches,
  };

  const refusal = yield* firstRefusal([
    checkTip(comparison),
    checkCommit(comparison),
    checkHistory(comparison),
    checkPaths(comparison),
    checkBase(comparison),
    checkHost(staging, access, update),
  ]);

  const preview: PublicationPreview = {
    tip: tipOf(branches, update),
    refusal,
  };

  return preview;
});

/** Report a refusal from before the branch was read. */
function unreadPreview(refusal: PublicationReason): PublicationPreview {
  return {
    tip: null,
    refusal,
  };
}

/**
 * Check a push up to the point where it would be sent. A preview and a push share these checks.
 * @param staging Private repository in which Git runs.
 * @param access Address and credential of the destination.
 * @param plan Planned publication.
 * @returns The present tip of the branch and the first reason against the push.
 */
function inspectPush(
  staging: Staging,
  access: PushAccess,
  plan: PublicationPlan,
): Effect.Effect<PublicationPreview> {
  /** Report branches that could not be read as a refusal. */
  function reportFailure(failure: PublicationFailure) {
    return Effect.succeed(unreadPreview(failureReason(failure)));
  }

  return runChecks(staging, access, plan).pipe(Effect.catch(reportFailure));
}

/** Require that the caller may read the source and the destination now. */
function requireReads({ plan, services }: Publication) {
  return checkReads(plan.intent, boundRepositories(plan.intent), services);
}

/** Report a refusal from before the first request to the Git server. */
function reportUnread({ reason }: PublicationRefused) {
  return Effect.succeed(unreadPreview(reason));
}

/** Run the checks of a push and stop where it would be sent. */
function inspectDestination(publication: Publication) {
  /** Check with the verified credential. */
  function inspect(staging: Staging, access: PushAccess) {
    return inspectPush(staging, access, publication.plan);
  }

  return contactDestination(publication, inspect).pipe(
    Effect.catchTag("PublicationRefused", reportUnread),
  );
}

/**
 * Check everything that a push would check except the approval, without a record and without an
 * update. A refusal of the plan alone comes first. Every later answer needs read access to the
 * source and the destination, before the checks and again after them. Without it the call fails
 * with `AccessDenied`, whatever the checks say.
 *
 * An ID of another form than a host operation accepts is a defect.
 * @param request Requested publication.
 * @param services Trusted configuration, credentials and checks.
 * @returns The present tip of the branch and the first reason against the push.
 */
export function previewPublication(
  request: PublicationRequest,
  services: PublicationServices,
): Effect.Effect<PublicationPreview, RepositoryRefusal> {
  return Effect.gen(
    /** Plan the publication, then run the checks of a push between two checks of the access. */
    function* preview() {
      const publication = yield* openPublication(request, services);

      // Even a refused destination tells something about the project and its remote.
      yield* requireReads(publication);

      const inspected = yield* Effect.result(inspectDestination(publication));

      // The caller can lose access while Git or the host works, so a failure is withheld as well.
      yield* requireReads(publication);

      return yield* Effect.fromResult(inspected);
    },
  ).pipe(Effect.catchTag("PublicationRefused", reportUnread));
}

/** Identify a repository across all hosts, since two hosts can assign the same ID. */
export type RepositoryIdentity = Pick<
  RepositoryBinding,
  /** Select the host. */
  | "apiRoot"
  /** Select the repository at that host. */
  | "repositoryId"
>;

/** Receive the branch as it was read after the outcome of a push. */
export type ObservedTip =
  /** The branch was read. */
  | {
      /** Receive the commit that the branch had. */
      readonly tip:
        /** The branch was at this commit. */
        | string
        /** The branch did not exist. */
        | null;

      /** Compare the tip with the update. It never says who moved the branch. */
      readonly state: RemoteState;
    }
  /** The branch was not read, or the read failed. */
  | "unread";

/** Receive what is known about a publication after one call. */
export type PublicationReceipt = {
  /** Say what is known about the push. */
  readonly result:
    /** The push of this operation moved the branch. */
    | "published"
    /** The push of this operation did not move the branch. */
    | "refused"
    /** The branch may have moved. Nothing is sent again. */
    | "uncertain";

  /** Receive the reason for a refusal that this call saw. */
  readonly reason?: PublicationReason;

  /** Identify the operation that moved the branch. Present only for a published commit. */
  readonly operationId?: string;

  /** Identify the repository that the commit comes from. */
  readonly source: RepositoryIdentity;

  /** Identify the repository that contains the branch. */
  readonly destination: RepositoryIdentity;

  /** Supply the full name of the branch. */
  readonly ref: string;

  /** Supply the value that the branch had to have. */
  readonly expected: RefUpdate["expected"];

  /** Supply the commit that the branch was to get. */
  readonly revision: string;

  /** Receive the branch after the outcome. */
  readonly observed: ObservedTip;

  /** Say whether the new tip is attributed to this operation. */
  readonly attribution:
    /** A stored receipt attributes the tip to the operation. */
    | "operation"
    /** Nothing proves who moved the branch, even if the tip matches. */
    | "none";
};

/** Keep only what identifies a repository. */
function identityOf({ apiRoot, repositoryId }: RepositoryBinding): RepositoryIdentity {
  return {
    apiRoot,
    repositoryId,
  };
}

/** Keep what one call learns, so that a failure after it cannot hide it. */
type Delivery = {
  /** Hold the first reason against the push from before it started. */
  refusal:
    /** The push did not start for this reason. */
    | PublicationReason
    /** Nothing has refused the push. */
    | null;

  /** Hold the answer of the push. */
  answer:
    /** The push has started. Its answer is "unknown" until Git reports another one. */
    | PushAnswer
    /** The push has not started. */
    | null;
};

/** Hold one call that may push. */
type PushCall = {
  /** Supply the planned publication. */
  readonly publication: Publication;

  /** Receive what the call learns. */
  readonly delivery: Delivery;
};

/** Ask whether the push may still leave. The reason does not say which check or limit failed. */
const checkAuthority = Effect.fn(function* (mayStillSend: Effect.Effect<boolean>) {
  const allowed = yield* mayStillSend;

  return allowed ? null : ("forbidden" as const);
});

/** Keep a push without an end as an open outcome. */
function leaveOpen() {
  return Effect.succeed("unknown" as const);
}

/** Detect an answer that the branch cannot change. "unknown" stays open whatever the tip is. */
function isFinalAnswer(answer: PushAnswer) {
  return answer === "updated" || answer === "unknown";
}

/**
 * Accept any answer except "updated" only if the branch is not at the new commit. Its words can
 * come from the host, which can apply the update and still report a refusal. They can also belong
 * to a second copy of the request, although the first one moved the branch. A tip at the new
 * commit leaves the outcome open, because it never says whose push it was.
 */
const settleAnswer = Effect.fn(function* (
  staging: Staging,
  access: PushAccess,
  update: RefUpdate,
  answer: PushAnswer,
) {
  if (isFinalAnswer(answer)) {
    return answer;
  }

  const branches = yield* readBranches(staging, access);

  return tipOf(branches, update) === update.revision ? "unknown" : answer;
});

/**
 * Push once. The words of any answer except "updated" can come from the host or belong to a second
 * copy of the request, so only the branch confirms them. A lost answer and an answer that cannot
 * be confirmed both stay open.
 */
function pushOnce(staging: Staging, access: PushAccess, update: RefUpdate) {
  /** Compare the answer with the branch. */
  function settle(answer: PushAnswer) {
    return settleAnswer(staging, access, update, answer);
  }

  return pushRef(staging, access, update).pipe(Effect.flatMap(settle), Effect.catch(leaveOpen));
}

/** Run all checks and push once if they pass. The delivery receives the outcome. */
const pushChecked = Effect.fn(function* (
  { publication, delivery }: PushCall,
  staging: Staging,
  access: PushAccess,
  mayStillSend: Effect.Effect<boolean>,
) {
  const { plan } = publication;

  const { refusal } = yield* inspectPush(staging, access, plan);

  // The authority can end while the host answers the checks, so nothing comes between it and the
  // push. A refused push does not ask, because a failed check can revoke the approval.
  delivery.refusal = refusal ?? (yield* checkAuthority(mayStillSend));

  if (delivery.refusal !== null) {
    return;
  }

  // From here on, only an answer that the branch confirms can end in a refusal.
  delivery.answer = "unknown";

  delivery.answer = yield* pushOnce(staging, access, updateOf(plan));
});

/** Name the reason behind a failure from before the push. */
function contactReason(failure: ContactFailure): PublicationReason {
  if (failure instanceof PublicationRefused) {
    return failure.reason;
  }

  return failure instanceof AccessDenied ? "forbidden" : "unreachable";
}

/** Describe the effect of a push that moved the branch. */
function evidenceOf({ intent, operationId }: HostAttempt): HostEvidence {
  const { destination, locator, candidate, payloadDigest } = intent;

  const { principalId, repositoryId } = destination;

  return {
    operationId,
    effectId: `push:${candidate}`,
    principalId,
    repositoryId,
    locator,
    revision: candidate,
    payloadDigest,
  };
}

/** Answer for one attempt from what the call has learned. */
function replyOf(
  attempt: HostAttempt,
  { answer }: Delivery,
): Effect.Effect<HostReply, HostUnknown> {
  if (answer === "unknown") {
    return Effect.fail(new HostUnknown());
  }

  if (answer === "updated") {
    return Effect.succeed(evidenceOf(attempt));
  }

  // Either no push started, or the branch confirmed that the push was refused.
  return Effect.succeed("refused");
}

/** Translate a publication for the host operation. */
function pushAdapter(call: PushCall): HostAdapter {
  const { publication, delivery } = call;

  const { apiRoot, principalId, binding } = publication.plan.intent.destination;

  /** Keep the reason of a failure, unless a check has named one before. */
  function keepReason(failure: ContactFailure) {
    delivery.refusal ??= contactReason(failure);

    return Effect.void;
  }

  /** Push at most once. The answer of the push counts even if the access ends after it. */
  function dispatch(
    attempt: HostAttempt,
    _payload: Uint8Array,
    mayStillSend: Effect.Effect<boolean>,
  ) {
    /** Check and push with the verified credential. */
    function push(staging: Staging, access: PushAccess) {
      return pushChecked(call, staging, access, mayStillSend);
    }

    /** Read the delivery only after the work has ended. */
    function reply() {
      return replyOf(attempt, delivery);
    }

    return contactDestination(publication, push).pipe(
      Effect.catch(keepReason),
      Effect.flatMap(reply),
    );
  }

  /** List no effect, because the tip of a branch never proves who moved it. */
  function observe() {
    return Effect.succeed([]);
  }

  return {
    action: publishAction,
    // Copying the saved values is sound, because every read and write of a delivery goes through
    // `recallBinding`, which refuses another registration or changed settings.
    installation: binding.adapter,
    settings: binding.settings,
    apiRoot,
    principalId,
    idempotencyMs: null,
    dispatch,
    observe,
  };
}

/** Detect a destination whose installation has a recorded decision for its push route. */
function hasEnabledRoute({ plan, services }: Publication) {
  const { binding } = plan.intent.destination;

  // The adapter has the name of the installation, which is what the routes list.
  return services.routes.has(binding.adapter);
}

/** Supply the trusted services of the host operation for one call. */
function operationServices(call: PushCall): HostServices {
  const { publication, delivery } = call;

  const { store, write, read, host, caller } = publication.services;

  /** Ask the host for a saved repository with the grant of that repository. */
  function confirm(saved: RepositoryBinding) {
    return confirmRepository(host, saved, caller(saved));
  }

  /** Resolve the facts for the approval, or deny them on a route without a recorded decision. */
  function resolveWrite(): HostServices["write"] {
    if (hasEnabledRoute(publication)) {
      return write;
    }

    // The lookup of an earlier operation comes before the approval, so an earlier push keeps its
    // outcome. A check before the lookup would report that push as refused.
    delivery.refusal = "disabled";

    return Effect.fail(
      new AccessDenied({
        reason: "grant",
      }),
    );
  }

  return {
    store,
    adapter: pushAdapter(call),
    confirm,
    write: Effect.suspend(resolveWrite),
    read,
  };
}

/** Detect a denial of the approval that only the disabled route caused. */
function isDisabledRoute({ reason }: HostDenied, { refusal }: Delivery) {
  return reason === "approval" && refusal === "disabled";
}

/** Run the push as a host operation. A disabled route ends it like a refusal of the plan. */
function runPublication(command: HostCommand, call: PushCall) {
  /** Name the disabled route as the reason, and keep every other denial as it is. */
  function explainDenial(denied: HostDenied): Effect.Effect<
    never,
    /** The denial has another cause than the route. */
    | HostDenied
    /** The route has no recorded decision, so nothing was sent. */
    | PublicationRefused
  > {
    if (isDisabledRoute(denied, call.delivery)) {
      return Effect.fail(
        new PublicationRefused({
          reason: "disabled",
        }),
      );
    }

    return Effect.fail(denied);
  }

  return runHostOperation(command, operationServices(call)).pipe(
    Effect.catchTag("HostDenied", explainDenial),
  );
}

/** Read the branch again after the outcome. Any failure leaves it unread and changes nothing. */
function observeTip(publication: Publication): Effect.Effect<ObservedTip> {
  const update = updateOf(publication.plan);

  /** Compare the present tip with the update. */
  function compare(branches: ReadonlyMap<string, string>): ObservedTip {
    const tip = tipOf(branches, update);

    return {
      tip,
      state: remoteState(update, tip),
    };
  }

  /** Report that nothing is known about the present tip. */
  function leaveUnread() {
    return Effect.succeed("unread" as const);
  }

  /** Read the branches with the verified credential. */
  function read(staging: Staging, access: PushAccess) {
    return readBranches(staging, access).pipe(Effect.map(compare), Effect.catch(leaveUnread));
  }

  return contactDestination(publication, read).pipe(Effect.catch(leaveUnread));
}

/** Describe the part of a receipt that does not depend on the outcome. */
function requestedFacts({ source, destination, update }: PublicationRequest) {
  const { ref, expected, revision } = update;

  return {
    source: identityOf(source),
    destination: identityOf(destination),
    ref,
    expected,
    revision,
  };
}

/** Report a push that did not move the branch. */
function refusedReceipt(
  request: PublicationRequest,
  reason:
    /** This call saw the refusal. */
    | PublicationReason
    /** An earlier call saw the refusal, and only its outcome is stored. */
    | null,
  observed: ObservedTip,
): PublicationReceipt {
  const seen = reason
    ? {
        reason,
      }
    : {};

  return {
    result: "refused",
    ...seen,
    ...requestedFacts(request),
    observed,
    attribution: "none",
  };
}

/** Name the reason that this call saw for a push without an effect. */
function seenReason({ refusal, answer }: Delivery) {
  return answer === null ? refusal : answerRefusal(answer);
}

/** Combine the stored outcome with what this call saw. */
function receiptOf(
  request: PublicationRequest,
  outcome: HostOutcome,
  delivery: Delivery,
  observed: ObservedTip,
): PublicationReceipt {
  if (outcome.result === "observed") {
    return {
      result: "published",
      operationId: outcome.operationId,
      ...requestedFacts(request),
      observed,
      attribution: "operation",
    };
  }

  if (outcome.result === "absent") {
    return refusedReceipt(request, seenReason(delivery), observed);
  }

  return {
    result: "uncertain",
    ...requestedFacts(request),
    observed,
    attribution: "none",
  };
}

/**
 * Publish one accepted commit to one branch, or return what is known about an earlier push.
 * It sends at most one push for an operation and never repeats a push without an answer.
 * A refusal of the plan leaves no record and sends no request. An ID of another form than a host
 * operation accepts is a defect.
 *
 * For a new command, a disabled route leaves no operation and sends no request. It leaves only an
 * audit entry, and the approval stays usable. An earlier push keeps its outcome.
 * @param request Requested publication.
 * @param authority Terms and grant of the approval.
 * @param services Trusted store, configuration, credentials and checks.
 * @returns A receipt that names the branch, both commits and the observed tip.
 */
export function publishRevision(
  request: PublicationRequest,
  authority: Pick<
    HostCommand,
    /** Supply the terms of the approval. */
    | "scope"
    /** Supply the operation ID that the consumed approval created. */
    | "grant"
  >,
  services: PublicationServices,
): Effect.Effect<PublicationReceipt, HostFailure, SqlClient.SqlClient> {
  const { scope, grant } = authority;

  /** Report a refusal of the plan or of a disabled route. Neither one reads the branch. */
  function reportRefusal({ reason }: PublicationRefused) {
    return Effect.succeed(refusedReceipt(request, reason, "unread"));
  }

  return Effect.gen(
    /** Plan the publication, run it as a host operation and read the branch again. */
    function* publish() {
      const publication = yield* openPublication(request, services);

      const { intent, payload } = publication.plan;

      const delivery: Delivery = {
        refusal: null,
        answer: null,
      };

      const command: HostCommand = {
        intent,
        scope,
        grant,
        payload,
      };

      const outcome = yield* runPublication(command, {
        publication,
        delivery,
      });

      const observed = yield* observeTip(publication);

      return receiptOf(request, outcome, delivery, observed);
    },
  ).pipe(Effect.catchTag("PublicationRefused", reportRefusal));
}
