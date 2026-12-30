import { Effect, Schema as S } from "effect";
import { Visibility } from "../core/readers.ts";
import type { RepositoryInstance } from "../core/repository.ts";
import { readReport, type RepositoryApi } from "./repository-host.ts";

/** Decode who can read a repository. Both providers report it in the same field. */
const decodeReaders = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the readers. An unknown word is refused, since it could mean more readers. */
    visibility: Visibility,
  }),
);

/**
 * Read who can read a repository now, from the report of that repository.
 * @param api Client with the credential of the caller.
 * @param instance Installation that a failure names.
 * @param segments Path segments of the repository below the API root.
 * @returns The present readers. An unknown word fails as `InvalidReport`.
 */
export const readReaders = Effect.fn(function* (
  api: RepositoryApi,
  instance: RepositoryInstance,
  segments: readonly string[],
) {
  const { visibility } = yield* readReport(api, instance, segments, decodeReaders);

  return visibility;
});
