import { Effect, Result, Schema as S } from "effect";
import type { ChangeLink, RepositoryChange, RepositoryInstance } from "../core/repository.ts";
import type { Registration } from "./adapters.ts";
import {
  HostId,
  parseChangeNumber,
  readReport,
  registerProvider,
  repositoryFailure,
  type RepositoryApi,
  type RepositoryFailure,
  type RepositoryProvider,
} from "./repository-host.ts";

/** Name the header in which only GitHub Enterprise Server states its release. */
const releaseHeader = "x-github-enterprise-version";

/** Decode the account that owns the credential. */
const decodeAccount = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the account's identifier, which survives a renamed login. */
    id: HostId,
  }),
);

/** Receive the part of a repository that identifies it. */
const Repository = S.Struct({
  /** Receive the repository's identifier, which survives a rename or a transfer. */
  id: HostId,
});

/** Decode a repository. */
const decodeRepository = S.decodeUnknownEffect(Repository);

/** Decode the number and both sides of a pull request. */
const decodePull = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the number within the target repository. */
    number: HostId,

    /** Receive the side with the proposed commits. */
    head: S.Struct({
      /** Receive the source repository. GitHub reports null for a deleted fork, which is refused. */
      repo: Repository,
    }),

    /** Receive the side that would accept the commits. */
    base: S.Struct({
      /** Receive the target repository. */
      repo: Repository,
    }),
  }),
);

/** Select the configured API version, since GitHub would otherwise choose its own default. */
function headers(apiVersion: string) {
  return {
    "x-github-api-version": apiVersion,
    accept: "application/vnd.github+json",
  };
}

/** Recognize the page of a pull request, which has exactly an owner, a name, "pull" and a number. */
function readChange(segments: readonly string[]):
  /** The page shows this pull request. */
  | ChangeLink
  /** The page shows something else. */
  | undefined {
  const [marker, text] = segments.slice(2);

  const number = parseChangeNumber(text);

  /** The segments have another count or another marker. */
  function isOtherPage() {
    return segments.length !== 4 || marker !== "pull";
  }

  if (isOtherPage()) {
    return undefined;
  }

  if (number === undefined) {
    return undefined;
  }

  return {
    path: segments.slice(0, 2),
    number,
  };
}

/** Require both own addresses of GitHub, since a single match leaves the other one untested. */
function isOwnService({ webOrigin, apiRoot }: RepositoryInstance) {
  return webOrigin === "https://github.com" && apiRoot === "https://api.github.com";
}

/** List the API versions that the live check observed at GitHub's own service. */
const observedVersions = new Set(["2022-11-28", "2026-03-10"]);

/** Require the observed service and version, since another version can answer in another form. */
function isObservedLive(instance: RepositoryInstance) {
  return isOwnService(instance) && observedVersions.has(instance.apiVersion);
}

/**
 * Decide the evidence of one installation. Only GitHub's own service is observed live. An
 * Enterprise Server runs its own release, so that observation proves nothing about it.
 */
function installationEvidence(instance: RepositoryInstance): RepositoryProvider["verification"] {
  return isObservedLive(instance) ? "live" : "controlled";
}

/** Register GitHub or GitHub Enterprise Server for one installation. */
export function github(instance: RepositoryInstance): Registration<RepositoryProvider> {
  /** Address a repository, or refuse a path that is not an owner and a name. */
  function repositorySegments(
    path: readonly string[],
  ): Result.Result<readonly string[], RepositoryFailure> {
    // A further segment would address another resource of the API.
    if (path.length !== 2) {
      return Result.fail(repositoryFailure(instance, "InvalidReport"));
    }

    return Result.succeed(["repos", ...path]);
  }

  /** Read the release of an Enterprise Server, or null from GitHub's own service. */
  const release = Effect.fn(function* (api: RepositoryApi) {
    const { header } = yield* api.get(["user"]);

    return header(releaseHeader);
  });

  /** Read the account behind the credential. */
  const principal = Effect.fn(function* (api: RepositoryApi) {
    const { id } = yield* readReport(api, instance, ["user"], decodeAccount);

    return String(id);
  });

  /** Read the identifier of the repository at a path. */
  const repository = Effect.fn(function* (api: RepositoryApi, path: readonly string[]) {
    const segments = yield* Effect.fromResult(repositorySegments(path));

    const { id } = yield* readReport(api, instance, segments, decodeRepository);

    return String(id);
  });

  /** Read the answered number and both repositories of a pull request. */
  const change = Effect.fn(function* (api: RepositoryApi, path: readonly string[], number: number) {
    const target = yield* Effect.fromResult(repositorySegments(path));

    const segments = [...target, "pulls", String(number)];

    const pull = yield* readReport(api, instance, segments, decodePull);

    const observed: RepositoryChange = {
      kind: "change",

      // The requested number would hide from the host that the answer names another change.
      number: pull.number,
      sourceRepositoryId: String(pull.head.repo.id),
      targetRepositoryId: String(pull.base.repo.id),
    };

    return observed;
  });

  return registerProvider(instance, {
    name: "github",
    verification: installationEvidence(instance),
    credential: {
      header: "authorization",
      prefix: "Bearer ",
    },
    headers,
    readChange,
    release,
    principal,
    repository,
    change,
  });
}
