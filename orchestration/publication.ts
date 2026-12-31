import { Data, Effect, Result, Scope } from "effect";
import type { SqlClient } from "effect/sql";
import {
  decodeHostIntent,
  HostUnknown,
  type HostDenied,
  type HostEvidence,
  type HostIntent,
} from "../core/host-operation.ts";
import {
  identityOf,
  parseReference,
  type Directory,
  type RepositoryBinding,
  type RepositoryIdentity,
} from "../core/repository.ts";
import { sha256 } from "../digest.ts";
import { AccessDenied } from "../policies/access.ts";
import {
  destinationRefusal,
  hasRoute,
  publicationAddress,
  publicationPayload,
  remoteState,
  updateRefusal,
  type PublicationReason,
  type PublicationRoute,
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
  copyHistory,
  heldCommits,
  openStaging,
  probePush,
  pushRef,
  readBranches,
  readDeadline,
  remoteAddresses,
  stagingRepository,
  withStaging,
  type PublicationFailure,
  type PushAccess,
  type PushAnswer,
  type Staging,
} from "../workspace/publication.ts";
import { notingServices, storedFact, unsentReason, type StoredFact } from "./host-delivery.ts";
import {
  checkReads,
  requireResultReads,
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

/**
 * Return the reference of an acceptance that covers exactly this commit in this project and run.
 * The stored operation and its receipt belong to the run of the request. With the record of another
 * run they would name a run that never accepted the commit.
 */
function acceptanceReference({ projectId, runId, update, engineering }: PublicationRequest) {
  const route = acceptedRoute(engineering);

  const { plan } = engineering;

  /** Compare the accepted commit, the project and the run of the record with the request. */
  function coversRequest() {
    return (
      route?.artifact.revision === update.revision &&
      plan.projectId === projectId &&
      plan.runId === runId
    );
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
 * @throws If the actor or request ID has another form than a host operation accepts. A project or
 * run ID of another form cannot match an accepted record, so it is refused as "unaccepted".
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
   * List the recorded decisions. One entry enables the pushes of one project to one repository with
   * one account, and nothing else at the same installation. It ends when the configuration moves
   * the installation to another web origin. Without an entry a push is disabled.
   *
   * Each decision states three facts. The account cannot bypass branch protections or rulesets.
   * Every agent runs as another user or in a container with its own process namespace, because any
   * other agent could read the token from the environment of Git. For the same reason no agent can
   * change the settings or hooks of the project, which name programs that Git starts. The
   * installation serves the smart HTTP protocol of Git. Without it Git can fall back to WebDAV,
   * which ignores the expected value.
   */
  readonly routes: readonly PublicationRoute[];
};

/** Name a check of a push that a preview leaves out. */
type UncheckedStep =
  /** The preview does not ask for the approval. */
  | "approval"
  /** The preview does not confirm the source at its host. */
  | "source-at-host";

/** List what every preview leaves out, whatever it finds. */
const uncheckedSteps: readonly UncheckedStep[] = ["approval", "source-at-host"];

/** Receive what a push would meet now. */
export type PublicationPreview = {
  /**
   * List what stays open, also after a refusal. The preview does not ask for the approval and does
   * not confirm the source at its host, so a push can still be refused for one of them.
   */
  readonly unchecked: readonly UncheckedStep[];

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
export type Publication = {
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

/** Turn a failed step into the refusal that a caller receives. */
function refuseFailure(failure: PublicationFailure) {
  return Effect.fail(
    new PublicationRefused({
      reason: failureReason(failure),
    }),
  );
}

/**
 * Compare the approved address with the one that the configuration gives at the time of the call.
 * Call it again after a step that waits, because the configured path can move meanwhile.
 */
function addressRefusal({ plan, services }: Publication) {
  const configured = selectConfigured(services.host.directory, plan.intent.destination.alias);

  /** Detect a configured repository at the approved address. */
  function isUnmoved() {
    return Result.isSuccess(configured) && publicationAddress(configured.success) === plan.address;
  }

  return isUnmoved() ? undefined : "destination";
}

/** Require that the configuration and the Git remote lead to the approved destination now. */
const requireDestination = Effect.fn(function* (publication: Publication) {
  const { request, plan, services } = publication;

  const { projectId, destination } = plan.intent;

  const addresses = yield* remoteAddresses(request.project, request.remote).pipe(
    Effect.catch(refuseFailure),
  );

  const { host, routes } = services;

  // Git answers the read above from another process, so the configuration is read only after it.
  const { directory } = host;

  const configured = selectConfigured(directory, destination.alias);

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

  const refused = destinationRefusal({
    destination,
    projectId,
    configured,
    pushed: addresses.map(selectPushed),
    routes,
  });

  // The push goes to the approved address, so a path that moved since the plan must stop it.
  const reason = refused ?? addressRefusal(publication);

  if (reason !== undefined) {
    yield* new PublicationRefused({
      reason,
    });
  }
});

/** List every expected failure of work with the destination. */
type ContactFailure =
  /** The work did not start, because the destination or the private repository is not usable. */
  | PublicationRefused
  /** The host did not confirm the destination, or the access to it ended. */
  | RepositoryRefusal;

/**
 * Work with the credential of the destination, after the host has confirmed the destination. The
 * caller checks the destination before, so Git never sends the token to one that a push may not
 * reach.
 * @param publication Planned publication.
 * @param work Work with the address and the token.
 * @returns The result of the work. It is withheld if the access to the destination ended.
 */
function useAccess<A>(
  { plan, services }: Publication,
  work: (access: PushAccess) => Effect.Effect<A>,
): Effect.Effect<A, RepositoryRefusal> {
  const { host, caller } = services;

  const { destination } = plan.intent;

  /** Tie the token to the configured address. */
  function start({ token }: SavedCredential) {
    return work({
      address: plan.address,
      token,
    });
  }

  return useSavedCredential(host, destination, caller(destination), start);
}

/**
 * Check the destination, then work in a private repository that ends with the work.
 * @param publication Planned publication.
 * @param work Work with the empty private repository.
 * @returns The result of the work. A refused destination opens no repository.
 */
function contactDestination<A>(
  publication: Publication,
  work: (staging: Staging) => Effect.Effect<A, RepositoryRefusal>,
): Effect.Effect<A, ContactFailure> {
  return Effect.gen(
    /** Start the work only for a destination that a push may reach. */
    function* contact() {
      yield* requireDestination(publication);

      return yield* withStaging(publication.request.project, work);
    },
  ).pipe(Effect.catchTag("PublicationFailure", refuseFailure));
}

/** Hold the private repository of one push and what the copy brought into it. */
type CommitCopy = {
  /** Supply the private repository in which Git runs. */
  readonly staging: Staging;

  /** Say whether the accepted commit arrived with its complete history. */
  readonly holdsCommit: boolean;
};

/** Limit the copy of the accepted commit, which carries its whole history, in milliseconds. */
const copyDeadline = 120_000;

/**
 * Copy the accepted commit into a private repository. This never fails. A check reports the missing
 * commit later, so that a moved branch stays the first reason against the push.
 */
function copyCommit({ request, plan }: Publication, staging: Staging): Effect.Effect<CommitCopy> {
  const { candidate } = plan.intent;

  /** Look for the accepted commit among the copied ones. */
  function describeCopy(arrived: ReadonlySet<string>): CommitCopy {
    return {
      staging,
      holdsCommit: arrived.has(candidate),
    };
  }

  /** Describe a private repository without the commit. */
  function describeFailure() {
    return describeCopy(new Set());
  }

  return copyHistory(request.project, staging, [candidate], copyDeadline).pipe(
    Effect.match({
      onFailure: describeFailure,
      onSuccess: describeCopy,
    }),
  );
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
  /** Supply the project, which the check of the base asks for the tips of the destination. */
  readonly project: Project;

  /** Supply the private repository that receives those tips. */
  readonly staging: Staging;

  /** Supply the bare repository in which the checks read. */
  readonly root: string;

  /** Say whether the accepted commit arrived in the private repository. */
  readonly holdsCommit: boolean;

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

/** Ask the copied objects one question, and refuse the push unless the answer is yes. */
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

/** Require that the commit was copied from the project. */
function checkCommit({ root, update, holdsCommit }: Comparison) {
  /** Look at the type as well, because an annotated tag can be copied like a commit. */
  async function arrivedAsCommit() {
    return holdsCommit && (await isCommit(root, update.revision));
  }

  return checkObjects("missing", arrivedAsCommit);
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

/**
 * Copy the tips of the destination that the project holds. The host names each tip by its content,
 * so only a verified copy shows the same history as the host.
 */
const copyTips = Effect.fn(function* ({ project, staging, branches }: Comparison) {
  // One tip that the project lacks would fail the whole copy.
  const held = yield* heldCommits(project, staging, [...branches.values()]);

  return yield* copyHistory(project, staging, held, readDeadline);
});

/** Require that the destination has the base, so that only the accepted change is published. */
function checkBase(comparison: Comparison): Check {
  const { root, base } = comparison;

  /** Search the histories of the copied tips. */
  function searchTips(arrived: ReadonlySet<string>) {
    /** Look for the base below any of them. */
    function reachesBase() {
      return isReachable(root, base, [...arrived]);
    }

    return checkObjects("base", reachesBase);
  }

  /** Refuse the push, because without the copy nothing proves the base. */
  function refuseBase() {
    return Effect.succeed("base" as const);
  }

  return copyTips(comparison).pipe(Effect.flatMap(searchTips), Effect.catch(refuseBase));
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
  { request, plan }: Publication,
  { staging, holdsCommit }: CommitCopy,
  access: PushAccess,
) {
  const update = updateOf(plan);

  const branches = yield* readBranches(staging, access);

  const comparison: Comparison = {
    project: request.project,
    staging,
    // The staging directory itself is no repository. Git needs the bare one inside of it.
    root: stagingRepository(staging.directory),
    holdsCommit,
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
    unchecked: uncheckedSteps,
    tip: tipOf(branches, update),
    refusal,
  };

  return preview;
});

/** Report a refusal from before the branch was read. */
function unreadPreview(refusal: PublicationReason): PublicationPreview {
  return {
    unchecked: uncheckedSteps,
    tip: null,
    refusal,
  };
}

/**
 * Check a push up to the point where it would be sent. A preview and a push share these checks. A
 * moved address ends them before the first request to the Git server.
 * @param publication Planned publication.
 * @param copy Private repository to which the accepted commit was copied.
 * @param access Address and credential of the destination.
 * @returns The present tip of the branch and the first reason against the push.
 */
function inspectPush(
  publication: Publication,
  copy: CommitCopy,
  access: PushAccess,
): Effect.Effect<PublicationPreview> {
  /** Report branches that could not be read as a refusal. */
  function reportFailure(failure: PublicationFailure) {
    return Effect.succeed(unreadPreview(failureReason(failure)));
  }

  /**
   * Compare the address first, because Git would send the token to the approved one, even after the
   * configuration has left it.
   */
  function inspect() {
    // The configured path can move while the host confirms the destination.
    const moved = addressRefusal(publication);

    return moved === undefined
      ? runChecks(publication, copy, access).pipe(Effect.catch(reportFailure))
      : Effect.succeed(unreadPreview(moved));
  }

  return Effect.suspend(inspect);
}

/** Require that the caller may read the source and the destination now. */
function requireReads({ plan, services }: Publication) {
  return checkReads(plan.intent, boundRepositories(plan.intent), services);
}

/** Report a refusal from before the first request to the Git server. */
function reportUnread({ reason }: PublicationRefused) {
  return Effect.succeed(unreadPreview(reason));
}

/** Copy the accepted commit as a push does, then check with the verified credential. */
const inspectCopy = Effect.fn(function* (publication: Publication, staging: Staging) {
  const copy = yield* copyCommit(publication, staging);

  /** Run the checks on the copy. */
  function inspect(access: PushAccess) {
    return inspectPush(publication, copy, access);
  }

  return yield* useAccess(publication, inspect);
});

/** Run the checks of a push and stop where it would be sent. */
function inspectDestination(publication: Publication) {
  /** Copy and check in a repository that only this preview uses. */
  function inspect(staging: Staging) {
    return inspectCopy(publication, staging);
  }

  return contactDestination(publication, inspect).pipe(
    Effect.catchTag("PublicationRefused", reportUnread),
  );
}

/** Preview a request that nobody else can change. */
function previewRequest(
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

/**
 * Run the checks of a push up to the point where it would be sent, without a record and without an
 * update. `unchecked` names what stays open: the call does not ask for the approval, and it does not
 * confirm the source at its host.
 *
 * A refusal of the plan alone comes first. Every later answer needs read access to the source and
 * the destination, before the checks and again after them. Without it the call fails with
 * `AccessDenied`, whatever the checks say.
 *
 * The call copies the request when it starts, so a later change of the object has no effect. An
 * actor or request ID of another form than a host operation accepts is a defect.
 * @param request Requested publication.
 * @param services Trusted configuration, credentials and checks.
 * @returns The present tip of the branch and the first reason against the push.
 */
export function previewPublication(
  request: PublicationRequest,
  services: PublicationServices,
): Effect.Effect<PublicationPreview, RepositoryRefusal> {
  /** Copy the request, so that the checks and the preview speak about the same update. */
  function start() {
    return previewRequest(structuredClone(request), services);
  }

  return Effect.suspend(start);
}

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
export type PublicationReceipt = StoredFact & {
  /** Say what is known about the push. */
  readonly result:
    /** The push of this operation moved the branch. */
    | "published"
    /**
     * The push of this operation did not move the branch. A refusal from before the first request,
     * such as `disabled` or `destination`, only says that this call sent nothing. It makes no claim
     * about an earlier push of the same request. The stored operation of the request holds the
     * outcome of that push, and the same request returns it once its plan is accepted again.
     */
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

/** Keep what one call learns, so that a failure after it cannot hide it. */
type Delivery = {
  /** Hold the copy of the accepted commit, or the reason why there is none. */
  prepared: Result.Result<CommitCopy, PublicationRefused>;

  /** Say whether the store holds an operation for the push. Only the reservation sets it. */
  stored: boolean;

  /** Hold why the route could not carry the push. Only the judgement of the route sets it. */
  withheld:
    /** No recorded decision enables a push of this project to this repository with this account. */
    | "disabled"
    /** The route has never stopped the push. */
    | null;

  /** Say whether the sender or its last check was too late, or the store could not complete it. */
  unconfirmed: boolean;

  /** Hold the first reason against the push from before it started. */
  refusal:
    /** The push did not start for this reason. */
    | PublicationReason
    /** Nothing has refused the push. */
    | null;

  /** Hold the answer of the push. */
  answer:
    /**
     * The push has started or waits for its approval. Its answer is "unknown" until Git reports
     * another one.
     */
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

  /** Own the private repository from its preparation to the end of the call. */
  readonly lifetime: Scope.Scope;
};

/** Start a call that has learned nothing yet. A push without a preparation is refused. */
function startCall(publication: Publication, lifetime: Scope.Scope): PushCall {
  return {
    publication,
    delivery: {
      prepared: Result.fail(
        new PublicationRefused({
          reason: "unreachable",
        }),
      ),
      stored: false,
      withheld: null,
      unconfirmed: false,
      refusal: null,
      answer: null,
    },
    lifetime,
  };
}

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
 * commit leaves the outcome open, because it never says whose push it was. The read asks the address
 * of the push right after the push, even if the configuration has left it meanwhile, because only
 * this address can confirm the answer.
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

/**
 * Give the claim on the one push back. This is safe, because this call alone holds the claim and
 * its push has not started.
 */
function giveBackClaim(delivery: Delivery) {
  delivery.answer = null;
}

/** Note a missing decision now, and say whether the call may go on. */
function noteRoute({ publication, delivery }: PushCall) {
  if (!lacksDecision(publication)) {
    return true;
  }

  delivery.withheld = "disabled";

  return false;
}

/** Look at the configured path and at the decision without a wait, and keep what stops the push. */
function mayLeaveNow(call: PushCall) {
  const { publication, delivery } = call;

  delivery.refusal = addressRefusal(publication) ?? null;

  // Judge the decision for a moved path too, because the receipt names a missing decision first.
  const permitted = noteRoute(call);

  return permitted && delivery.refusal === null;
}

/**
 * Run all checks and push once if they pass. The delivery receives the outcome. A call that finds
 * an answer after its checks leaves the delivery as it is, because another call has started the
 * push.
 */
const pushChecked = Effect.fn(function* (
  call: PushCall,
  copy: CommitCopy,
  access: PushAccess,
  mayStillSend: Effect.Effect<boolean>,
) {
  const { publication, delivery } = call;

  const { refusal } = yield* inspectPush(publication, copy, access);

  // One approval covers one push, and only the call that started it knows its end.
  if (delivery.answer !== null) {
    return;
  }

  delivery.refusal = refusal;

  // A refused push does not ask for the authority, because a failed check can revoke the approval.
  if (refusal !== null) {
    return;
  }

  // No step waits between the check of the answer and this start, so no other call can start too.
  // An interruption while the authority is asked leaves the outcome open.
  delivery.answer = "unknown";

  // The authority can end while the host answers the checks, so it is the last step that waits.
  const denied = yield* checkAuthority(mayStillSend);

  // A check that failed has its own reason, so nothing else is looked at.
  if (denied !== null) {
    delivery.refusal = denied;

    giveBackClaim(delivery);

    return;
  }

  // The configured path can move during that step, and the decision can end. Nothing waits between
  // this look and the push.
  if (!mayLeaveNow(call)) {
    giveBackClaim(delivery);

    return;
  }

  // From here on, only an answer that the branch confirms can end in a refusal.
  delivery.answer = yield* pushOnce(copy.staging, access, updateOf(publication.plan));
});

/**
 * Permit the copy without a recorded decision, and keep every other refusal. This is safe, because
 * the copy stays on this machine. The mark judges the decision, and the check of the destination
 * after the mark is complete.
 */
function permitUndecidedCopy(refused: PublicationRefused): Effect.Effect<void, PublicationRefused> {
  return refused.reason === "disabled" ? Effect.void : Effect.fail(refused);
}

/** Copy the accepted commit into a private repository that lasts until the call ends. */
const copyForCall = Effect.fn(function* ({ publication, lifetime }: PushCall) {
  // A push that is refused for its destination needs no copy.
  yield* requireDestination(publication).pipe(Effect.catch(permitUndecidedCopy));

  const opened = openStaging(publication.request.project).pipe(Effect.catch(refuseFailure));

  const staging = yield* Scope.provide(opened, lifetime);

  return yield* copyCommit(publication, staging);
});

/** Prepare the copy before the mark of the request. A refusal waits until the push reports it. */
const prepareCall = Effect.fn(function* (call: PushCall) {
  call.delivery.prepared = yield* Effect.result(copyForCall(call));
});

/** Check the destination again, then push from the prepared copy with the verified credential. */
const pushPrepared = Effect.fn(function* (call: PushCall, mayStillSend: Effect.Effect<boolean>) {
  const { publication, delivery } = call;

  // The remote or the configuration can change while the commit is copied.
  yield* requireDestination(publication);

  const copy = yield* Effect.fromResult(delivery.prepared);

  /** Check and push from the copy, without another look at the commit in the project. */
  function push(access: PushAccess) {
    return pushChecked(call, copy, access, mayStillSend);
  }

  yield* useAccess(publication, push);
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
    /** Read the delivery only after the work has ended. */
    function reply() {
      return replyOf(attempt, delivery);
    }

    return pushPrepared(call, mayStillSend).pipe(Effect.catch(keepReason), Effect.flatMap(reply));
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
    prepare: prepareCall(call),
    dispatch,
    observe,
  };
}

/**
 * Start the delivery of one publication, which pushes at most once however often it is dispatched.
 * Of two overlapping dispatches, the one that finds the push started reports the shared answer.
 * A second dispatch can answer `refused` while the first one still inspects the branches. This says
 * nothing about the push of the first one, which can still start.
 * Run `prepare` before the dispatch, because a push without a prepared copy is refused.
 * No production code calls this function. Tests use it to dispatch one delivery twice.
 * @param publication Planned publication with its trusted services.
 * @param lifetime Owns the private repository of the push until it closes.
 * @returns The adapter that carries out the push. It does not check the approval by itself.
 */
export function pushDelivery(publication: Publication, lifetime: Scope.Scope): HostAdapter {
  return pushAdapter(startCall(publication, lifetime));
}

/** Detect a configured alias whose project, repository, account and server have no decision. */
function lacksDecision({ plan, services }: Publication) {
  const { projectId, destination } = plan.intent;

  const { host, routes } = services;

  const configured = selectConfigured(host.directory, destination.alias);

  // An alias that selects nothing has no origin, so no decision can be compared with it. The checks
  // of the destination refuse it: `confirmRepository` before the mark, `requireDestination` after
  // the mark and `mayLeaveNow` directly before the push.
  if (Result.isFailure(configured)) {
    return false;
  }

  return !hasRoute(routes, projectId, destination, configured.success.instance.webOrigin);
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
    // The lookup of an earlier operation comes before the approval, so an earlier push keeps its
    // outcome. A check before the lookup would report that push as refused.
    if (noteRoute(call)) {
      return write;
    }

    return Effect.fail(
      new AccessDenied({
        reason: "route",
      }),
    );
  }

  return {
    ...notingServices(store, delivery),
    adapter: pushAdapter(call),
    confirm,
    write: Effect.suspend(resolveWrite),
    read,
  };
}

/** Detect a denial of the approval that only the disabled route caused, before a push started. */
function isDisabledRoute({ reason }: HostDenied, { withheld, answer }: Delivery) {
  return reason === "approval" && withheld === "disabled" && answer === null;
}

/** Run the push as a host operation. A disabled route ends it without an outcome. */
function runPublication(command: HostCommand, call: PushCall) {
  /** Name the disabled route as the reason, and keep every other denial as it is. */
  function explainDenial(denied: HostDenied): Effect.Effect<"disabled", HostDenied> {
    return isDisabledRoute(denied, call.delivery)
      ? Effect.succeed("disabled")
      : Effect.fail(denied);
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

  /** Look from an empty private repository, because a list of branches needs no commit. */
  function look(staging: Staging) {
    /** Read the branches with the verified credential, unless the configured path has moved. */
    function read(access: PushAccess): Effect.Effect<ObservedTip> {
      // The path can move while the host confirms the destination, and Git would send the token to
      // the address that the configuration has left.
      if (addressRefusal(publication) !== undefined) {
        return leaveUnread();
      }

      return readBranches(staging, access).pipe(Effect.map(compare), Effect.catch(leaveUnread));
    }

    return useAccess(publication, read);
  }

  return contactDestination(publication, look).pipe(Effect.catch(leaveUnread));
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

/**
 * Name the reason that this call saw for a push without an effect. The answer of the push comes
 * first.
 */
function seenReason(delivery: Delivery): Delivery["refusal"] {
  const { answer } = delivery;

  return answer === null ? unsentReason(delivery) : answerRefusal(answer);
}

/** Report a push without an effect, and state the operation that a disabled route left stored. */
function undeliveredReceipt(
  request: PublicationRequest,
  delivery: Delivery,
  observed: ObservedTip,
): PublicationReceipt {
  const reason = seenReason(delivery);

  // Only a missing decision gives this reason, whichever check of the call saw it.
  const endedByRoute = reason === "disabled";

  return {
    ...refusedReceipt(request, reason, observed),
    ...storedFact(endedByRoute && delivery.stored),
  };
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
    return undeliveredReceipt(request, delivery, observed);
  }

  return {
    result: "uncertain",
    ...requestedFacts(request),
    observed,
    attribution: "none",
  };
}

/** Hold what the consumed approval of a push supplies. */
type PushAuthority = Pick<
  HostCommand,
  /** Supply the terms of the approval. */
  | "scope"
  /** Supply the operation ID that the consumed approval created. */
  | "grant"
>;

/** Publish a request that nobody else can change. */
function publishRequest(
  request: PublicationRequest,
  authority: PushAuthority,
  services: PublicationServices,
): Effect.Effect<PublicationReceipt, HostFailure, SqlClient.SqlClient> {
  const { scope, grant } = authority;

  /** Report a refusal of the plan, which reads no branch. */
  function reportRefusal({ reason }: PublicationRefused) {
    return Effect.succeed(refusedReceipt(request, reason, "unread"));
  }

  return Effect.gen(
    /** Plan the publication, run it as a host operation and read the branch again. */
    function* publish() {
      const publication = yield* openPublication(request, services);

      const { intent, payload } = publication.plan;

      const command: HostCommand = {
        intent,
        scope,
        grant,
        payload,
      };

      const lifetime = yield* Effect.scope;

      const call = startCall(publication, lifetime);

      const outcome = yield* runPublication(command, call);

      // A disabled route gives no outcome, so there is nothing to compare with the branch.
      if (outcome === "disabled") {
        return undeliveredReceipt(request, call.delivery, "unread");
      }

      const observed = yield* observeTip(publication);

      // The caller can lose access while the host shows the branch.
      yield* requireResultReads(intent, services);

      return receiptOf(request, outcome, call.delivery, observed);
    },
  ).pipe(
    Effect.catchTag("PublicationRefused", reportRefusal),
    // The private repository of the push ends here, however the call ends.
    Effect.scoped,
  );
}

/**
 * Publish one accepted commit to one branch, or return what is known about an earlier push.
 * It sends at most one push for an operation and never repeats a push without an answer.
 * A refusal of the plan leaves no record and sends no request. An actor or request ID of another
 * form than a host operation accepts is a defect.
 *
 * For a new command, a disabled route leaves no operation and sends no request. It leaves only an
 * audit entry, and the approval stays usable. If the decision is withdrawn only after the operation
 * was stored, the receipt says so in `stored`. An earlier push keeps its outcome.
 *
 * Read access is checked again after the branch is read. A caller who lost it is denied, also after
 * a push, and the same command returns the stored outcome once the access is back.
 *
 * The call copies the request when it starts, so a later change of the object has no effect.
 * @param request Requested publication.
 * @param authority Terms and grant of the approval.
 * @param services Trusted store, configuration, credentials and checks.
 * @returns A receipt that names the branch, both commits and the observed tip.
 */
export function publishRevision(
  request: PublicationRequest,
  authority: PushAuthority,
  services: PublicationServices,
): Effect.Effect<PublicationReceipt, HostFailure, SqlClient.SqlClient> {
  /** Copy the request, so that the receipt names the update that was approved and pushed. */
  function start() {
    return publishRequest(structuredClone(request), authority, services);
  }

  return Effect.suspend(start);
}
