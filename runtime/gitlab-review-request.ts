import { Effect, Option, Schema as S } from "effect";
import type { RepositoryInstance } from "../core/repository.ts";
import type { TextChange } from "../core/review-request.ts";
import { Revision } from "../evaluation/change-gate.ts";
import type { ReviewOpening, ReviewState } from "../policies/review-request.ts";
import { HostId, readReport, type RepositoryApi, type WriteRequest } from "./repository-host.ts";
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

/** Start the title of every draft, because GitLab keeps the draft state only there. */
const draftPrefix = "Draft: ";

/** Decode a branch with its newest commit. */
const decodeBranch = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the newest commit. */
    commit: S.Struct({
      /** Receive the complete commit ID. */
      id: Revision,
    }),
  }),
);

/** Describe a merge request whose page belongs to one installation. */
function mergeRequest(instance: RepositoryInstance) {
  return S.Struct({
    /** Receive the identifier, which is unique within the installation. */
    id: HostId,

    /** Receive the number within the target project. */
    iid: HostId,

    /** Receive the address of the page. */
    web_url: pageAddress(instance),

    /** Receive the title, which starts with the prefix for a draft. */
    title: S.String,

    /** Receive the body, or null for an empty one. */
    description: S.NullOr(S.String),

    /** Receive the account that opened the merge request, or null for a deleted one. */
    author: S.NullOr(
      S.Struct({
        /** Receive the identifier, which survives a renamed user. */
        id: HostId,
      }),
    ),

    /** Receive the state. The short state during a merge is refused, as it proves no result. */
    state: S.Literals([
      /** The merge request can still be merged. */
      "opened",
      /** The merge request was closed without a merge. */
      "closed",
      /** The commits are in the target. */
      "merged",
    ]),

    /** Receive whether the merge request is a draft. */
    draft: S.Boolean,

    /** Receive the short name of the source branch. */
    source_branch: S.String,

    /** Receive the short name of the target branch. */
    target_branch: S.String,

    /** Receive the source project, or null for a deleted one. */
    source_project_id: S.NullOr(HostId),

    /** Receive the target project. */
    target_project_id: HostId,

    /** Receive the source commit that the merge request shows. */
    sha: Revision,
  });
}

/** Receive one decoded merge request. */
type MergeRequest = ReturnType<typeof mergeRequest>["Type"];

/** Translate the state of a merge request. */
const phases: Readonly<Record<MergeRequest["state"], ReviewState["state"]>> = {
  opened: "open",
  closed: "closed",
  merged: "merged",
};

/** Translate an identifier to text. A deleted project or account has none. */
function idOf(id: MergeRequest["source_project_id"]) {
  return id === null ? null : String(id);
}

/** Detect the prefix of a draft. A ready merge request can start with the same words. */
function hasDraftPrefix({ draft, title }: MergeRequest) {
  return draft && title.startsWith(draftPrefix);
}

/** Read the title without the prefix of a draft. */
function shownTitle(merge: MergeRequest) {
  return hasDraftPrefix(merge) ? merge.title.slice(draftPrefix.length) : merge.title;
}

/** Spell a title for GitLab, which would end the draft state without the prefix. */
function sentTitle(title: string, draft: boolean) {
  return draft ? `${draftPrefix}${title}` : title;
}

/** Translate a merge request into the shared form of a review. */
function toReview(merge: MergeRequest): ReviewState {
  return {
    id: String(merge.id),
    number: merge.iid,
    url: merge.web_url,
    title: shownTitle(merge),
    body: merge.description ?? "",
    authorId: idOf(merge.author?.id ?? null),
    state: phases[merge.state],
    draft: merge.draft,
    source: {
      repositoryId: idOf(merge.source_project_id),
      ref: merge.source_branch,
    },
    head: merge.sha,
    target: {
      repositoryId: idOf(merge.target_project_id),
      ref: merge.target_branch,
    },
  };
}

/** Address a project. GitLab takes the whole path as one segment with encoded slashes. */
function projectSegments(path: readonly string[]) {
  return ["projects", path.join("/")];
}

/** Address the merge requests of a project. */
function mergeSegments(path: readonly string[]) {
  return [...projectSegments(path), "merge_requests"];
}

/** Build the write that opens a merge request. GitLab receives it at the source project. */
function creation(
  target: ReviewPlace,
  source: ReviewPlace,
  { title, body, draft, source: from, target: into }: ReviewOpening,
): WriteRequest {
  return {
    method: "POST",
    segments: mergeSegments(source.path),
    body: {
      source_branch: from.ref,
      target_branch: into.ref,
      target_project_id: Number(target.repositoryId),
      title: sentTitle(title, draft),
      description: body,
    },
  };
}

/** Name the one changed field as GitLab spells it. */
function changedField({ field, value }: TextChange, draft: boolean): WriteRequest["body"] {
  if (field === "body") {
    return {
      description: value,
    };
  }

  return {
    title: sentTitle(value, draft),
  };
}

/** Build the write that changes one text. GitLab keeps every field that the write omits. */
function edit(
  path: readonly string[],
  { number, draft }: ReviewState,
  change: TextChange,
): WriteRequest {
  return {
    method: "PUT",
    segments: [...mergeSegments(path), String(number)],
    body: changedField(change, draft),
  };
}

/**
 * Speak the wire format of reviews of one GitLab installation.
 * @param instance Configured installation, whose web origin limits the addresses of its reviews.
 * @returns The wire format of its reviews.
 */
export function gitlabReviews(instance: RepositoryInstance): ReviewProvider {
  const decodeMerge = S.decodeUnknownOption(mergeRequest(instance));

  /** Decode one merge request, or return nothing for another form. */
  function decode(body: unknown) {
    const merge = decodeMerge(body);

    return Option.isSome(merge) ? toReview(merge.value) : undefined;
  }

  const form: ReviewForm = {
    instance,
    decode,
  };

  /** Read who can read the verified project. */
  function readVisibility(api: RepositoryApi, path: readonly string[], repositoryId: string) {
    return readReaders(api, instance, projectSegments(path), repositoryId);
  }

  /** Read the present commit of a branch. */
  const readTip = Effect.fn(function* (api: RepositoryApi, path: readonly string[], ref: string) {
    const segments = [...projectSegments(path), "repository", "branches", ref];

    const { commit } = yield* readReport(api, instance, segments, decodeBranch);

    return commit.id;
  });

  /** Read the present commit of a branch, or null if the branch is absent. */
  function tip(api: RepositoryApi, path: readonly string[], ref: string) {
    return orAbsent(readTip(api, path, ref));
  }

  /** Find every merge request of a source branch. */
  function find(api: RepositoryApi, target: ReviewPlace, source: ReviewPlace, sourceRef: string) {
    return findReviews(api, form, {
      segments: mergeSegments(target.path),
      filters: {
        source_branch: sourceRef,
        source_project_id: source.repositoryId,
        state: "all",
      },
      repositoryId: source.repositoryId,
      ref: sourceRef,
    });
  }

  /** Read one merge request by its number. */
  function read(api: RepositoryApi, path: readonly string[], number: number) {
    return readReview(api, form, [...mergeSegments(path), String(number)], number);
  }

  return {
    provider: "gitlab",
    visibility: readVisibility,
    tip,
    find,
    read,
    creation,
    edit,
    decode,
  };
}
