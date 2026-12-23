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

/** Decode the description of the installation. */
const decodeInstallation = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the release, which every GitLab installation reports as nonempty text. */
    version: S.NonEmptyString,
  }),
);

/** Decode the account that owns the credential. */
const decodeAccount = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the account's identifier, which survives a renamed user. */
    id: HostId,
  }),
);

/** Decode a project. */
const decodeProject = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the project's identifier, which survives a rename or a transfer. */
    id: HostId,
  }),
);

/** Decode the number and both sides of a merge request. */
const decodeMerge = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the number within the target project. The separate global id is never read. */
    iid: HostId,

    /** Receive the source project. GitLab reports null for a deleted fork, which is refused. */
    source_project_id: HostId,

    /** Receive the project that would accept the commits. */
    target_project_id: HostId,
  }),
);

/** Add no headers. GitLab selects the API version through the path of the API root. */
function headers() {
  return {};
}

/** Recognize the page of a merge request, whose project path can have any depth from two up. */
function readChange(segments: readonly string[]):
  /** The page shows this merge request. */
  | ChangeLink
  /** The page shows something else. */
  | undefined {
  const [separator, marker, text] = segments.slice(-3);

  const path = segments.slice(0, -3);

  const number = parseChangeNumber(text);

  /** The page has another marker, or its project has no group. */
  function isOtherPage() {
    return separator !== "-" || marker !== "merge_requests" || path.length < 2;
  }

  if (isOtherPage()) {
    return undefined;
  }

  if (number === undefined) {
    return undefined;
  }

  return {
    path,
    number,
  };
}

/** Register GitLab for one installation. */
export function gitlab(instance: RepositoryInstance): Registration<RepositoryProvider> {
  /** Address a project, or refuse a path without a group. */
  function projectSegments(
    path: readonly string[],
  ): Result.Result<readonly string[], RepositoryFailure> {
    // GitLab would read a single numeric segment as the ID of an unrelated project.
    if (path.length < 2) {
      return Result.fail(repositoryFailure(instance, "InvalidReport"));
    }

    // GitLab takes the whole path as one segment, so the host must encode its slashes.
    return Result.succeed(["projects", path.join("/")]);
  }

  /** Read the installation's release. */
  const release = Effect.fn(function* (api: RepositoryApi) {
    const { version } = yield* readReport(api, instance, ["version"], decodeInstallation);

    return version;
  });

  /** Read the account behind the credential. */
  const principal = Effect.fn(function* (api: RepositoryApi) {
    const { id } = yield* readReport(api, instance, ["user"], decodeAccount);

    return String(id);
  });

  /** Read the identifier of the project at a path. */
  const repository = Effect.fn(function* (api: RepositoryApi, path: readonly string[]) {
    const segments = yield* Effect.fromResult(projectSegments(path));

    const { id } = yield* readReport(api, instance, segments, decodeProject);

    return String(id);
  });

  /** Read both projects of a merge request. */
  const change = Effect.fn(function* (api: RepositoryApi, path: readonly string[], number: number) {
    const target = yield* Effect.fromResult(projectSegments(path));

    const segments = [...target, "merge_requests", String(number)];

    const merge = yield* readReport(api, instance, segments, decodeMerge);

    // Another number means that the answer describes a change nobody asked for.
    if (merge.iid !== number) {
      return yield* repositoryFailure(instance, "InvalidReport");
    }

    const observed: RepositoryChange = {
      kind: "change",
      number,
      sourceRepositoryId: String(merge.source_project_id),
      targetRepositoryId: String(merge.target_project_id),
    };

    return observed;
  });

  return registerProvider(instance, {
    // Nobody has observed this adapter against a real installation, so it may serve only fixtures.
    verification: "controlled",
    credential: {
      header: "private-token",
      prefix: "",
    },
    headers,
    readChange,
    release,
    principal,
    repository,
    change,
  });
}
