import { Effect, Schema as S } from "effect";
import { Visibility } from "../core/readers.ts";
import type { RepositoryInstance } from "../core/repository.ts";
import { repositorySegments, requireRepository } from "./github-address.ts";
import { projectSegments } from "./gitlab-address.ts";
import { HostId, readReport, repositoryFailure, type RepositoryApi } from "./repository-host.ts";

/** Decode who can read a repository. Both providers report it in the same fields. */
const decodeReaders = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the identifier of the repository, which survives a rename. */
    id: HostId,

    /** Receive the readers. An unknown word is refused, since it could mean more readers. */
    visibility: Visibility,
  }),
);

/** Read the readers from the report at an address. A report of another repository fails. */
const readReaders = Effect.fn(function* (
  api: RepositoryApi,
  instance: RepositoryInstance,
  segments: readonly string[],
  repositoryId: string,
) {
  const { id, visibility } = yield* readReport(api, instance, segments, decodeReaders);

  // The path can lead to another repository by now, and its readers say nothing about the approved
  // one.
  if (String(id) !== repositoryId) {
    return yield* repositoryFailure(instance, "InvalidReport");
  }

  return visibility;
});

/**
 * Read who can read the approved repository of a GitHub installation now.
 * @param api Client with the credential of the caller.
 * @param instance Installation that a failure names.
 * @param path Configured path segments of the repository.
 * @param repositoryId Identifier of the approved repository, which the report must carry.
 * @returns The present readers. Another repository or an unknown word fails as `InvalidReport`, and
 * a path that is not an owner and a name fails so before any request.
 */
export const readGithubReaders = Effect.fn(function* (
  api: RepositoryApi,
  instance: RepositoryInstance,
  path: readonly string[],
  repositoryId: string,
) {
  yield* Effect.fromResult(requireRepository(instance, path));

  return yield* readReaders(api, instance, repositorySegments(path), repositoryId);
});

/**
 * Read who can read the approved project of a GitLab installation now.
 * @param api Client with the credential of the caller.
 * @param instance Installation that a failure names.
 * @param path Configured path segments of the project.
 * @param repositoryId Identifier of the approved project, which the report must carry.
 * @returns The present readers. Another project or an unknown word fails as `InvalidReport`.
 */
export function readGitlabReaders(
  api: RepositoryApi,
  instance: RepositoryInstance,
  path: readonly string[],
  repositoryId: string,
) {
  return readReaders(api, instance, projectSegments(path), repositoryId);
}
