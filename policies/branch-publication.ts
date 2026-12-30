import { Result } from "effect";
import {
  isProtectedAddress,
  type ReferenceRejected,
  type RepositoryBinding,
  type SelectedRepository,
} from "../core/repository.ts";
import { coversTarget, type RouteTarget } from "./host-write.ts";

/** Describe one conditional change of one branch. */
export type RefUpdate = {
  /** Supply the full name of the branch below refs/heads/. */
  readonly ref: string;

  /** Supply the value that the branch must still have. */
  readonly expected:
    /** The branch must still be at this commit. */
    | string
    /** The branch must not exist. */
    | null;

  /** Supply the commit that the branch gets. */
  readonly revision: string;
};

/** Name why a commit is not published. No reason contains a value of the request or the host. */
export type PublicationReason =
  /** The name is not one plain branch below refs/heads/. */
  | "ref"
  /** The new or the expected commit is not a complete object ID. */
  | "revision"
  /** The update would delete the branch. */
  | "deletion"
  /** The branch would keep its value. */
  | "unchanged"
  /** The commit is not the accepted result of this project and run. */
  | "unaccepted"
  /** No recorded decision enables a push of this project to this repository with this account. */
  | "disabled"
  /** The connection could expose the credential. */
  | "transport"
  /** The Git remote has no push address. */
  | "remote"
  /** The Git remote pushes to more than one address. */
  | "multiple"
  /** The configuration or the Git remote leads to another repository or account. */
  | "destination"
  /** The project does not hold the commit. */
  | "missing"
  /** The commit does not contain the accepted base or the expected commit. */
  | "divergent"
  /** One of the commits contains a private path. */
  | "private"
  /** The branch no longer has the expected value. */
  | "stale"
  /** No branch of the destination contains the base of the accepted change. */
  | "base"
  /** The host cannot be read. */
  | "unreachable"
  /** The host refuses the update. */
  | "rejected"
  /** The approval could not be confirmed in time before the write, and nothing was sent. */
  | "unconfirmed"
  /** The branch already is at the commit, and this push did not move it. */
  | "present"
  /** The push grant ended. */
  | "forbidden";

const branchPrefix = "refs/heads/";

/** Limit the full name of a branch, in characters. */
const longestRef = 256;

/** Match the characters of one name segment. A leading hyphen could pass as an option. */
const segmentPattern = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/u;

/** Accept one name segment without the forms that Git reserves for itself. */
function isPlainSegment(segment: string) {
  return (
    segmentPattern.test(segment) &&
    !segment.includes("..") &&
    !segment.endsWith(".") &&
    !segment.endsWith(".lock")
  );
}

/**
 * Accept the full name of one branch. Any other text could address a tag or several refs.
 * @param ref Name to check, with refs/heads/ in front.
 * @returns Whether the name is one plain branch below refs/heads/.
 */
export function namesBranch(ref: string): boolean {
  return (
    ref.length <= longestRef &&
    ref.startsWith(branchPrefix) &&
    ref.slice(branchPrefix.length).split("/").every(isPlainSegment)
  );
}

/** Detect the ID that stands for no object. */
function isZeroId(id: string) {
  return /^0+$/u.test(id);
}

/** Detect an update that Git would carry out as a deletion. */
function deletesBranch({ revision }: RefUpdate) {
  return isZeroId(revision);
}

/** Accept a complete SHA-1 or SHA-256 object ID in the spelling of Git. */
function isObjectId(id: string) {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(id);
}

/** Accept an expected absence, or a commit in the object format of the new one. */
function hasUsableExpectation({ expected, revision }: RefUpdate) {
  if (expected === null) {
    return true;
  }

  return isObjectId(expected) && !isZeroId(expected) && expected.length === revision.length;
}

/** Accept only complete IDs, because an abbreviated one can later name another commit. */
function namesCommits(update: RefUpdate) {
  return isObjectId(update.revision) && hasUsableExpectation(update);
}

/** Detect an update that leaves the branch where it is. */
function keepsValue({ expected, revision }: RefUpdate) {
  return expected === revision;
}

/**
 * Check the form of an update without the project and without the host.
 * @param update Requested change of one branch.
 * @returns The first reason against the update, or nothing if its form is acceptable.
 */
export function updateRefusal(update: RefUpdate):
  /** The update is refused for this reason. */
  | PublicationReason
  /** The form of the update is acceptable. */
  | undefined {
  if (!namesBranch(update.ref)) {
    return "ref";
  }

  // Zeros also have the form of an object ID, so the deletion needs the earlier answer.
  if (deletesBranch(update)) {
    return "deletion";
  }

  if (!namesCommits(update)) {
    return "revision";
  }

  if (keepsValue(update)) {
    return "unchanged";
  }

  return undefined;
}

/** Receive the configured repository that an alias or a push address selects. */
export type PushTarget = Result.Result<SelectedRepository, ReferenceRejected>;

/**
 * Record the decision that enables the pushes of one project to one repository with one account at
 * one server.
 */
export type PublicationRoute = RouteTarget & {
  /**
   * Name the web origin of the server. The token and the commits go there and not to the API
   * address, so the facts behind the decision must be true for this server.
   */
  readonly webOrigin: string;
};

/** Accept a configuration that still leads to the approved repository and account. */
function selectsApproved(
  { repositoryId, principalId }: RepositoryBinding,
  { mapping }: SelectedRepository,
) {
  return mapping.repositoryId === repositoryId && mapping.principalId === principalId;
}

/** Judge the push addresses of the Git remote. A push must have exactly one destination. */
function pushedRefusal({ alias }: RepositoryBinding, pushed: readonly PushTarget[]) {
  if (pushed.length === 0) {
    return "remote";
  }

  // Git would push to each address, even if two of them are equal.
  if (pushed.length > 1) {
    return "multiple";
  }

  /** Accept an address that selects the approved alias. */
  function selectsAlias(target: PushTarget) {
    return Result.isSuccess(target) && target.success.mapping.alias === alias;
  }

  return pushed.every(selectsAlias) ? undefined : "destination";
}

/**
 * Say whether a recorded decision enables a push. A repository or an account that is added to an
 * installation later needs a decision of its own, and so does an installation that moves.
 * @param routes Recorded decisions. Without one every push is disabled.
 * @param projectId Project of the push.
 * @param destination Approved record of the destination.
 * @param webOrigin Web origin of the installation in the configuration of the call.
 * @returns Whether one decision names exactly this project, repository, account and origin.
 */
export function hasRoute(
  routes: readonly PublicationRoute[],
  projectId: string,
  destination: RepositoryBinding,
  webOrigin: string,
): boolean {
  /** Accept a decision that names exactly this destination at this server. */
  function enablesPush(route: PublicationRoute) {
    return route.webOrigin === webOrigin && coversTarget(route, projectId, destination);
  }

  return routes.some(enablesPush);
}

/**
 * Compare the approved destination with the configuration and with the Git remote of the project.
 * The recorded decision behind a route states that its account cannot bypass branch protections or
 * rulesets, because nothing here can detect such a right.
 * @param check Approved record, project, current configuration, push addresses and enabled routes.
 * @returns The first reason against the destination, or nothing if a push may go there.
 */
export function destinationRefusal(check: {
  /** Supply the approved record of the destination. */
  readonly destination: RepositoryBinding;

  /** Identify the project whose policy governs the push. */
  readonly projectId: string;

  /** Supply what the alias of the destination selects now. */
  readonly configured: PushTarget;

  /** List what each push address of the Git remote selects. */
  readonly pushed: readonly PushTarget[];

  /** List the recorded decisions. Each one enables one project, repository, account and origin. */
  readonly routes: readonly PublicationRoute[];
}):
  /** The destination is refused for this reason. */
  | PublicationReason
  /** A push may go to the destination. */
  | undefined {
  const { destination, projectId, configured, pushed, routes } = check;

  // An alias that selects nothing has no origin, so no decision can be compared with it.
  if (Result.isFailure(configured)) {
    return "destination";
  }

  const { webOrigin } = configured.success.instance;

  if (!hasRoute(routes, projectId, destination, webOrigin)) {
    return "disabled";
  }

  if (!selectsApproved(destination, configured.success)) {
    return "destination";
  }

  if (!isProtectedAddress(webOrigin)) {
    return "transport";
  }

  return pushedRefusal(destination, pushed);
}

/** Encode one path segment, so that it cannot change the rest of the address. */
function encodeSegment(segment: string) {
  return encodeURIComponent(segment);
}

/** Join the encoded segments of a repository path. */
function encodePath(segments: readonly string[]) {
  return segments.map(encodeSegment).join("/");
}

/**
 * Build the address that receives the push from the configuration alone.
 * @param repository Configured repository.
 * @returns Web origin, encoded path segments and the suffix ".git".
 */
export function publicationAddress(repository: SelectedRepository): string {
  const { instance, mapping } = repository;

  return `${instance.webOrigin}/${encodePath(mapping.path)}.git`;
}

/** Tie a publication to the accepted change that it publishes. */
export type PublicationBasis = {
  /** Supply the base commit of the accepted change. */
  readonly base: string;

  /** Supply the digest or the reference of the acceptance. */
  readonly acceptance: string;
};

/**
 * Encode everything that an approval of a publication covers.
 * @param address Address that receives the push.
 * @param update Requested change of one branch.
 * @param basis Accepted change behind the commit.
 * @returns UTF-8 bytes of a JSON object with a fixed order of keys.
 */
export function publicationPayload(
  address: string,
  update: RefUpdate,
  basis: PublicationBasis,
): Uint8Array {
  const { ref, expected, revision } = update;

  const { base, acceptance } = basis;

  // The approval keeps a digest of these bytes, so another order of keys would invalidate it.
  const text = JSON.stringify({
    version: 1,
    address,
    ref,
    expected,
    revision,
    base,
    acceptance,
  });

  return new TextEncoder().encode(text);
}

/** Compare the tip of a branch with an update. It never says who moved the branch. */
export type RemoteState =
  /** The branch is at the new commit. */
  | "matches"
  /** The branch still has the expected value. */
  | "unchanged"
  /** The branch has any other value. */
  | "moved";

/**
 * Compare the observed tip of a branch with an update.
 * @param update Requested change of the branch.
 * @param tip Commit that the branch has now.
 * @returns Whether the tip is the new commit, the expected value or neither.
 */
export function remoteState(
  update: RefUpdate,
  tip:
    /** The branch is at this commit. */
    | string
    /** The branch does not exist. */
    | null,
): RemoteState {
  if (tip === update.revision) {
    return "matches";
  }

  return tip === update.expected ? "unchanged" : "moved";
}
