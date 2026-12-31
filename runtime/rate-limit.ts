import type { ReadableStream } from "node:stream/web";
import { Effect } from "effect";
import type {
  ReadRefusal,
  RepositoryFailure,
  RepositoryQuery,
  VerifiedRead,
} from "./repository-host.ts";

/** Hold the request of a host to send less. */
type KnownLimit =
  /** The host asked for fewer requests. */
  | RepositoryFailure
  /** The host still answers. */
  | null;

/** Offer the reads of one collection together with the memory of a rate limit. */
type LimitedSource = {
  /** Read from the target until a rate limit is known. */
  readonly source: VerifiedRead;

  /** Look up the rate limit that ended the reads. */
  readonly knownLimit: () => KnownLimit;
};

/**
 * Answer every read after a rate limit with that limit, so that the host receives no more.
 * @param verified Verified target with its API.
 * @returns The same target with guarded reads, and a look at the limit that ended them.
 */
export function stopAfterRateLimit(verified: VerifiedRead): LimitedSource {
  let limit: KnownLimit = null;

  /** Read the remembered limit. */
  function knownLimit() {
    return limit;
  }

  /** Remember a rate limit and pass every failure on. */
  function remember(failure: RepositoryFailure) {
    if (failure.reason === "RateLimited") {
      limit = failure;
    }

    return Effect.fail(failure);
  }

  /** Send a request only while no limit is known. */
  function guard<A>(request: Effect.Effect<A, ReadRefusal>): Effect.Effect<A, ReadRefusal> {
    /** Look at the limit when the request is due. */
    function send(): Effect.Effect<A, ReadRefusal> {
      if (limit) {
        return Effect.fail(limit);
      }

      return request.pipe(Effect.catchTag("RepositoryFailure", remember));
    }

    return Effect.suspend(send);
  }

  /** Read one resource. */
  function get(segments: readonly string[], query?: RepositoryQuery) {
    return guard(verified.api.get(segments, query));
  }

  /** Read one file, whose storage can limit the requests too. */
  function download<A>(
    segments: readonly string[],
    read: (stream: ReadableStream<Uint8Array>) => Promise<A>,
  ) {
    return guard(verified.api.download(segments, read));
  }

  /** Read one body that the API sends itself. */
  function stream<A>(
    segments: readonly string[],
    read: (body: ReadableStream<Uint8Array>) => Promise<A>,
  ) {
    return guard(verified.api.stream(segments, read));
  }

  const source: VerifiedRead = {
    ...verified,
    api: {
      get,
      download,
      stream,
    },
  };

  return {
    source,
    knownLimit,
  };
}
