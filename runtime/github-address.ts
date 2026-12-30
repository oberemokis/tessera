import { Result } from "effect";
import type { RepositoryInstance } from "../core/repository.ts";
import { repositoryFailure, type RepositoryFailure } from "./repository-host.ts";

/**
 * Address a repository below the API root of a GitHub installation.
 * @param path Owner and name of the repository, as a verified lookup returned them.
 * @returns The segments of the address. Each caller adds the ones of its own resource behind them.
 */
export function repositorySegments(path: readonly string[]) {
  return ["repos", ...path];
}

/**
 * Refuse a path that is not an owner and a name.
 * @param instance Installation that the failure names.
 * @param path Configured path segments of the repository.
 * @returns Nothing for an owner and a name, or the failure `InvalidReport`.
 */
export function requireRepository(
  instance: RepositoryInstance,
  path: readonly string[],
): Result.Result<void, RepositoryFailure> {
  // A further segment would address another resource of the API.
  if (path.length !== 2) {
    return Result.fail(repositoryFailure(instance, "InvalidReport"));
  }

  return Result.succeed(undefined);
}
