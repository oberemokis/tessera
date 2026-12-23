import { Data, Effect, Result } from "effect";
import { authorize, type AccessDenied } from "./access.ts";

/** Name the actor, project and configured repository of one read. */
export type RepositoryScope = {
  /** Identify the actor who asks for the lookup. */
  readonly actorId: string;

  /** Identify the project whose grants apply. */
  readonly projectId: string;

  /** Name the configured repository, which policy treats as the target. */
  readonly alias: string;
};

/** Pair the two identities that decide whether a lookup reached its intended target. */
export type RepositoryIdentity = {
  /** Supply the host's immutable repository identifier in decimal digits. */
  readonly repositoryId: string;

  /** Supply the host's identifier of the acting account in decimal digits. */
  readonly principalId: string;
};

/** Report which identity differs, without revealing either value. */
export class RepositoryDenied extends Data.TaggedError("RepositoryDenied")<{
  /** Receive the identity that failed the comparison. */
  readonly reason:
    /** The path now leads to another repository. */
    | "repository"
    /** The credential belongs to another account. */
    | "principal";
}> {}

/**
 * Check fresh facts for permission to read one configured repository.
 * Every run resolves the facts again, and a failure to resolve them denies the read unchanged.
 */
export function authorizeScope(
  { actorId, projectId, alias }: RepositoryScope,
  facts: Effect.Effect<unknown, AccessDenied>,
): Effect.Effect<void, AccessDenied> {
  const request = {
    actorId,
    projectId,
    action: "repository.read",
    target: alias,
  };

  return Effect.asVoid(authorize(request, facts));
}

/** Refuse the lookup because the host returned another identity than the configured one. */
function denyIdentity(reason: RepositoryDenied["reason"]) {
  return Result.fail(
    new RepositoryDenied({
      reason,
    }),
  );
}

/** Admit only the configured repository, read by the configured account. */
export function admitRepository(
  expected: RepositoryIdentity,
  observed: RepositoryIdentity,
): Result.Result<void, RepositoryDenied> {
  // In a foreign repository the account no longer matters, so report the wrong target first.
  if (observed.repositoryId !== expected.repositoryId) {
    return denyIdentity("repository");
  }

  if (observed.principalId !== expected.principalId) {
    return denyIdentity("principal");
  }

  return Result.succeed(undefined);
}
