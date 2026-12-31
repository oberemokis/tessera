import { Effect, Result } from "effect";
import type { RepositoryReference } from "../core/repository.ts";
import type { ChangeReader, ChangeState } from "./change-inspection.ts";
import { RepositoryFailure, type VerifiedRead } from "./repository-host.ts";

/**
 * Detect a reference that names a change. A link to any other page is refused by the lookup.
 * @param reference Untrusted reference of a request.
 * @returns Whether the reference can only concern a change.
 */
export function namesChange(reference: RepositoryReference) {
  if (reference.kind === "link") {
    return true;
  }

  return reference.kind === "alias" && reference.change !== undefined;
}

/** Accept a comparison of identities, or report that the host now names another repository. */
function requireSame(
  { binding }: VerifiedRead,
  isSame: boolean,
): Result.Result<void, RepositoryFailure> {
  if (!isSame) {
    return Result.fail(
      new RepositoryFailure({
        instance: binding.binding.adapter,
        reason: "Changed",
      }),
    );
  }

  return Result.succeed(undefined);
}

/**
 * Accept a state of a change only if both of its repositories are the verified ones. A path can be
 * given to another repository, and a fork can be created again, while the change is read.
 * @param source Verified target with the identities of its lookup.
 * @param state State that the host reports now.
 * @returns Nothing, or a failure with the reason `Changed`.
 */
export function requireSameRepositories(
  source: VerifiedRead,
  { targetRepositoryId, sourceRepositoryId }: ChangeState,
): Result.Result<void, RepositoryFailure> {
  const { repositoryId, object } = source.binding;

  const hasSameTarget = targetRepositoryId === repositoryId;

  const hasSameSource = sourceRepositoryId === object?.sourceRepositoryId;

  return requireSame(source, hasSameTarget && hasSameSource);
}

/**
 * Read the present state of a change of the verified repositories. Every read of a change goes
 * through this function, so that no state of another repository is compared or recorded.
 * @param source Verified target with its API.
 * @param reader Translation of the provider that serves the target.
 * @param number Number of the change.
 * @returns The state. Another repository on either side fails with the reason `Changed`.
 */
export const readSameChange = Effect.fn(function* (
  source: VerifiedRead,
  reader: ChangeReader,
  number: number,
) {
  const state = yield* reader.change(source, number);

  yield* Effect.fromResult(requireSameRepositories(source, state));

  return state;
});

/**
 * Confirm that the path of the target still leads to the verified repository. A revision has no
 * change that would name it.
 * @param source Verified target with its API.
 * @param reader Translation of the provider that serves the target.
 * @returns The identifier. Another repository fails with the reason `Changed`.
 */
export const readSameRepository = Effect.fn(function* (source: VerifiedRead, reader: ChangeReader) {
  const repositoryId = yield* reader.repository(source);

  yield* Effect.fromResult(requireSame(source, repositoryId === source.binding.repositoryId));

  return repositoryId;
});
