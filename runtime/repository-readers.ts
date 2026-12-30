import { Effect, Schema as S } from "effect";
import { Visibility } from "../core/readers.ts";
import type { RepositoryInstance } from "../core/repository.ts";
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

/**
 * Read who can read the approved repository now, from the report of that repository.
 * @param api Client with the credential of the caller.
 * @param instance Installation that a failure names.
 * @param segments Path segments of the repository below the API root.
 * @param repositoryId Identifier of the approved repository, which the report must carry.
 * @returns The present readers. Another repository or an unknown word fails as `InvalidReport`.
 */
export const readReaders = Effect.fn(function* (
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
