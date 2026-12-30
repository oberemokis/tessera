import { Effect, Option, Result, Schema as S } from "effect";
import type { RepositoryInstance } from "../core/repository.ts";
import type { TextChange } from "../core/review-request.ts";
import { Revision } from "../evaluation/change-gate.ts";
import type { ReviewOpening, ReviewState } from "../policies/review-request.ts";
import { repositorySegments } from "./github-address.ts";
import {
  HostId,
  readReport,
  repositoryFailure,
  type RepositoryApi,
  type RepositoryFailure,
  type WriteRequest,
} from "./repository-host.ts";
import { readReaders } from "./repository-readers.ts";
import {
  findReviews,
  orAbsent,
  pageAddress,
  readReview,
  type ReviewForm,
  type ReviewPlace,
  type ReviewProvider,
} from "./review-request.ts";

/** Receive a repository or an account, of which only the identifier is used. */
const Identified = S.Struct({
  /** Receive the identifier, which survives a rename. */
  id: HostId,
});

/** Decode a branch with its newest commit. */
const decodeBranch = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the newest commit. */
    commit: S.Struct({
      /** Receive the complete commit ID. */
      sha: Revision,
    }),
  }),
);

/** Describe a pull request whose page belongs to one installation. */
function pullRequest(instance: RepositoryInstance) {
  return S.Struct({
    /** Receive the identifier, which is unique within the installation. */
    id: HostId,

    /** Receive the number within the target repository. */
    number: HostId,

    /** Receive the address of the page. */
    html_url: pageAddress(instance),

    /** Receive the title. */
    title: S.String,

    /** Receive the body, or null for an empty one. */
    body: S.NullOr(S.String),

    /** Receive the account that opened the pull request, or null for a deleted one. */
    user: S.NullOr(Identified),

    /** Receive the state, which does not tell a merged pull request from a closed one. */
    state: S.Literals([
      /** The pull request can still be merged. */
      "open",
      /** The pull request was merged or closed without a merge. */
      "closed",
    ]),

    /** Receive the time of the merge, or null without one. */
    merged_at: S.NullOr(S.String),

    /** Receive whether the pull request is a draft. */
    draft: S.Boolean,

    /** Receive the side with the proposed commits. */
    head: S.Struct({
      /** Receive the short name of the source branch. */
      ref: S.String,

      /** Receive the source commit that the pull request shows. */
      sha: Revision,

      /** Receive the source repository, or null for a deleted one. */
      repo: S.NullOr(Identified),
    }),

    /** Receive the side that would accept the commits. */
    base: S.Struct({
      /** Receive the short name of the target branch. */
      ref: S.String,

      /** Receive the target repository. */
      repo: Identified,
    }),
  });
}

/** Receive one decoded pull request. */
type PullRequest = ReturnType<typeof pullRequest>["Type"];

/** Translate a reference to its identifier. A deleted repository or account has none. */
function idOf(reference: PullRequest["user"]) {
  return reference ? String(reference.id) : null;
}

/** Translate the state. Only the time of the merge shows that a closed pull request was merged. */
function phaseOf({ state, merged_at: mergedAt }: PullRequest): ReviewState["state"] {
  return mergedAt === null ? state : "merged";
}

/** Translate a pull request into the shared form of a review. */
function toReview(pull: PullRequest): ReviewState {
  const { id, number, html_url: url, title, body, user, draft, head, base } = pull;

  return {
    id: String(id),
    number,
    url,
    title,
    body: body ?? "",
    authorId: idOf(user),
    state: phaseOf(pull),
    draft,
    source: {
      repositoryId: idOf(head.repo),
      ref: head.ref,
    },
    head: head.sha,
    target: {
      repositoryId: idOf(base.repo),
      ref: base.ref,
    },
  };
}

/** Address the pull requests of a repository. */
function pullSegments(path: readonly string[]) {
  return [...repositorySegments(path), "pulls"];
}

/** Name a source branch together with the owner of its repository, as GitHub expects it. */
function headOf({ path }: ReviewPlace, ref: string) {
  const [owner = ""] = path;

  return `${owner}:${ref}`;
}

/** Name the source repository of an opening between two repositories. */
function headRepository(target: ReviewPlace, source: ReviewPlace): WriteRequest["body"] {
  if (source.repositoryId === target.repositoryId) {
    return {};
  }

  // GitHub ignores a wrong name without an error, so this field proves nothing about the source.
  return {
    head_repo: source.path.at(-1) ?? "",
  };
}

/** Build the write that opens a pull request in the target repository. */
function creation(
  target: ReviewPlace,
  source: ReviewPlace,
  { title, body, draft, source: from, target: into }: ReviewOpening,
): WriteRequest {
  return {
    method: "POST",
    segments: pullSegments(target.path),
    body: {
      title,
      head: headOf(source, from.ref),
      ...headRepository(target, source),
      base: into.ref,
      body,
      draft,

      // The approval names no right for others to push to the source branch. For a fork GitHub can
      // give the maintainers of the target that right, so the write must not depend on a default.
      maintainer_can_modify: false,
    },
  };
}

/** Build the write that changes one text. GitHub keeps every field that the write omits. */
function edit(
  path: readonly string[],
  { number }: ReviewState,
  { field, value }: TextChange,
): WriteRequest {
  return {
    method: "PATCH",
    segments: [...pullSegments(path), String(number)],
    body: {
      [field]: value,
    },
  };
}

/**
 * Speak the wire format of reviews of one GitHub installation.
 * @param instance Configured installation, whose web origin limits the addresses of its reviews.
 * @returns The wire format of its reviews.
 */
export function githubReviews(instance: RepositoryInstance): ReviewProvider {
  const decodePull = S.decodeUnknownOption(pullRequest(instance));

  /** Decode one pull request, or return nothing for another form. */
  function decode(body: unknown) {
    const pull = decodePull(body);

    return Option.isSome(pull) ? toReview(pull.value) : undefined;
  }

  const form: ReviewForm = {
    instance,
    decode,
  };

  /** Refuse a path that is not an owner and a name. */
  function requireRepository(path: readonly string[]): Result.Result<void, RepositoryFailure> {
    // A further segment would address another resource of the API.
    if (path.length !== 2) {
      return Result.fail(repositoryFailure(instance, "InvalidReport"));
    }

    return Result.succeed(undefined);
  }

  /** Read who can read the verified repository. */
  const readVisibility = Effect.fn(function* (
    api: RepositoryApi,
    path: readonly string[],
    repositoryId: string,
  ) {
    yield* Effect.fromResult(requireRepository(path));

    return yield* readReaders(api, instance, repositorySegments(path), repositoryId);
  });

  /** Read the present commit of a branch. */
  const readTip = Effect.fn(function* (api: RepositoryApi, path: readonly string[], ref: string) {
    yield* Effect.fromResult(requireRepository(path));

    const segments = [...repositorySegments(path), "branches", ref];

    const { commit } = yield* readReport(api, instance, segments, decodeBranch);

    return commit.sha;
  });

  /** Read the present commit of a branch, or null if the branch is absent. */
  function tip(api: RepositoryApi, path: readonly string[], ref: string) {
    return orAbsent(readTip(api, path, ref));
  }

  /** Find every pull request of a source branch. */
  const find = Effect.fn(function* (
    api: RepositoryApi,
    target: ReviewPlace,
    source: ReviewPlace,
    sourceRef: string,
  ) {
    yield* Effect.fromResult(requireRepository(target.path));

    yield* Effect.fromResult(requireRepository(source.path));

    return yield* findReviews(api, form, {
      segments: pullSegments(target.path),
      filters: {
        head: headOf(source, sourceRef),
        // GitHub lists only open pull requests without this parameter.
        state: "all",
      },
      repositoryId: source.repositoryId,
      ref: sourceRef,
    });
  });

  /** Read one pull request by its number. */
  const read = Effect.fn(function* (api: RepositoryApi, path: readonly string[], number: number) {
    yield* Effect.fromResult(requireRepository(path));

    return yield* readReview(api, form, [...pullSegments(path), String(number)], number);
  });

  return {
    provider: "github",
    visibility: readVisibility,
    tip,
    find,
    read,
    creation,
    edit,
    decode,
  };
}
