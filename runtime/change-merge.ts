import type { Effect } from "effect";
import type { RequiredCheck } from "../evaluation/change-gate.ts";
import type { MergeCandidate } from "../evaluation/merge-decision.ts";
import type { RequiredJob } from "../evaluation/pipeline-gate.ts";
import type { TargetRules } from "../policies/change-merge.ts";
import type { ReadRefusal, RepositoryApi, WriteRequest } from "./repository-host.ts";

/** Hold what a provider needs to build a merge. */
export type MergeTerms = {
  /** Identify the change within the target repository. */
  readonly change: string;

  /** Supply the only head that the host may merge. It refuses the merge for any other one. */
  readonly head: string;

  /** Supply the first line of the message of the merge commit. */
  readonly title: string;

  /** Supply the rest of that message. Its last line names the operation. */
  readonly message: string;
};

/** Say how a change entered its target. */
export type MergedChange = {
  /** Receive the commit that the merge created. */
  readonly revision: string;

  /** Identify the account that merged the change. */
  readonly by:
    /** The account has this identifier. */
    | string
    /** The host does not name the account, for example because it was deleted. */
    | null;
};

/** Receive one change as the host shows it now, in the same words for every provider. */
export type MergeState = {
  /** Say whether the change can still enter its target. */
  readonly state:
    /** The change waits for a merge. */
    | "open"
    /** The change ended without a merge. */
    | "closed"
    /** The change is in its target. */
    | "merged";

  /** State whether the author still marks the change as unfinished. */
  readonly draft: boolean;

  /** Say whether the head and the target merge without a conflict. */
  readonly mergeable:
    /** The host computed the answer. */
    | boolean
    /** The host is still computing the answer, so a later read can differ. */
    | null;

  /** Receive the newest commit of the change. */
  readonly head: string;

  /** Identify the repository that contains the head. */
  readonly sourceRepositoryId:
    /** The repository has this identifier. */
    | string
    /** The repository was deleted. */
    | null;

  /** Receive the short name of the branch that would receive the change. */
  readonly targetBranch: string;

  /** Receive the newest commit of that branch, and never the one that the change was opened at. */
  readonly targetTip: string;

  /** Say how the change entered its target. */
  readonly merged:
    /** The change is merged. */
    | MergedChange
    /** The change is not merged. */
    | null;
};

/** Receive one commit with everything that proves how it was created. */
export type MergeCommit = {
  /** Receive the identifier of the commit. */
  readonly revision: string;

  /** List the parents in the order of the host. A merge names the earlier target tip first. */
  readonly parents: readonly string[];

  /** Identify the files of the commit. Two commits with the same tree have the same files. */
  readonly tree: string;

  /** Receive the complete message, including its title. */
  readonly message: string;
};

/**
 * Translate one provider's wire format of a merge. It builds the request and reads the answers, and
 * it never sends a write itself. It has no way to build a squash, a rebase or a queue entry.
 */
export type MergeProvider = {
  /** Name the provider as the adapter of the installation does. */
  readonly provider: string;

  /** Read the active rules of a branch, including whether the account can bypass them. */
  readonly rules: (
    api: RepositoryApi,
    path: readonly string[],
    branch: string,
  ) => Effect.Effect<TargetRules, ReadRefusal>;

  /** Read the present state of a change together with the present tip of its target. */
  readonly state: (
    api: RepositoryApi,
    path: readonly string[],
    change: string,
  ) => Effect.Effect<MergeState, ReadRefusal>;

  /** Read whether the tip is the head itself or one of its ancestors. */
  readonly contains: (
    api: RepositoryApi,
    path: readonly string[],
    head: string,
    tip: string,
  ) => Effect.Effect<boolean, ReadRefusal>;

  /** Build the write that merges exactly one head with a new commit. */
  readonly merge: (path: readonly string[], terms: MergeTerms) => WriteRequest;

  /** Read the identifier of the commit that an accepted merge created. */
  readonly merged: (body: unknown) =>
    /** The answer names this commit. */
    | string
    /** The answer has another form, so it proves no merge. */
    | undefined;

  /** Read one commit, such as the merge or the head whose files it must repeat. */
  readonly commit: (
    api: RepositoryApi,
    path: readonly string[],
    sha: string,
  ) => Effect.Effect<
    /** The repository contains the commit. */
    | MergeCommit
    /** The repository does not contain the commit. */
    | null,
    ReadRefusal
  >;
};

/** Say openly what a merge can cause beside the new commit. An approval covers these notices. */
export type MergeNotice =
  /** The target receives commits that only another write to the branch could undo. */
  | "target-history-changes"
  /** The new commit can start workflows that react to the target. */
  | "workflows-can-start"
  /** The host can close the issues that the change or its commits name. */
  | "issues-can-close";

/** List the notices of a merge. */
export const mergeNotices: readonly MergeNotice[] = [
  "target-history-changes",
  "workflows-can-start",
  "issues-can-close",
];

/** Name the repository of a merge across all hosts, since two hosts can assign the same ID. */
export type MergeRepository = {
  /** Select the host. */
  readonly apiRoot: string;

  /** Select the repository at that host. */
  readonly repositoryId: string;
};

/** Hold everything that the approved bytes of a merge name. */
export type MergePayloadTerms = {
  /** Name the repository that contains the change and its target. */
  readonly repository: MergeRepository;

  /** Name the exact change, head, target, method, rules and reviews. */
  readonly candidate: MergeCandidate;

  /** List the checks that the decision requires for the head. */
  readonly checks: readonly RequiredCheck[];

  /**
   * Supply the title and the text of the merge commit. The line with the operation is missing,
   * because the operation gets its ID only from the approval of these bytes.
   */
  readonly message: Pick<
    MergeTerms,
    /** Supply the first line. */
    | "title"
    /** Supply the rest without the line that names the operation. */
    | "message"
  >;
};

/** Write the repository in the fixed order of its keys. */
function repositoryFields({ apiRoot, repositoryId }: MergeRepository) {
  return {
    apiRoot,
    repositoryId,
  };
}

/** Write the target in the fixed order of its keys. */
function targetFields({ targetBranch, targetTip }: MergeCandidate) {
  return {
    branch: targetBranch,
    tip: targetTip,
  };
}

/** Receive a required check run, because a commit status names no workflow. */
type RequiredCheckRun = Extract<
  RequiredCheck,
  {
    /** Select the kind that can name a workflow. */
    readonly kind: "check";
  }
>;

/** Write the workflow of a check in the fixed order of its keys, or null if none is declared. */
function workflowFields({ workflow }: RequiredCheckRun) {
  if (workflow === undefined) {
    return null;
  }

  return {
    path: workflow.path,
    event: workflow.event,
  };
}

/** Receive one trigger job on the way to a required job. */
type RequiredStep = NonNullable<RequiredJob["through"]>[number];

/** Write one trigger job in the fixed order of its keys, with null for an undeclared project. */
function stepFields({ job, projectId }: RequiredStep) {
  return {
    job,
    projectId: projectId ?? null,
  };
}

/** Write the steps to a required job in their order, or null if none is declared. */
function throughFields(through: RequiredJob["through"]) {
  if (through === undefined) {
    return null;
  }

  return through.map(stepFields);
}

/**
 * Write a required job in the fixed order of its keys. A field that is not declared is null, so the
 * approved bytes say that a default applies.
 */
function jobFields({ kind, name, source, projectId, through, configPath }: RequiredJob) {
  return {
    kind,
    name,
    source,
    projectId: projectId ?? null,
    through: throughFields(through),
    configPath: configPath ?? null,
  };
}

/** Write one required check in the fixed order of its keys. Every kind has different keys. */
function checkFields(check: RequiredCheck) {
  if (check.kind === "status") {
    return {
      kind: check.kind,
      context: check.context,
      creatorId: check.creatorId,
    };
  }

  if (check.kind === "job") {
    return jobFields(check);
  }

  return {
    kind: check.kind,
    appId: check.appId,
    name: check.name,
    workflow: workflowFields(check),
  };
}

/** Write the message in the fixed order of its keys. */
function messageFields({ title, message }: MergePayloadTerms["message"]) {
  return {
    title,
    message,
  };
}

/**
 * Build the exact bytes that an approval covers.
 * @param terms Terms of the merge.
 * @returns UTF-8 text of a JSON object with a fixed order of its keys.
 */
export function mergePayload(terms: MergePayloadTerms): Uint8Array {
  const { repository, candidate, checks, message } = terms;

  // The approval keeps a digest of these bytes, so another order of keys would invalidate it.
  const fields = {
    version: 1,
    action: "change.merge",
    repository: repositoryFields(repository),
    change: candidate.change,
    method: candidate.method,
    head: candidate.head,
    target: targetFields(candidate),
    rulesDigest: candidate.rulesDigest,
    reviews: candidate.reviews,
    checks: checks.map(checkFields),
    message: messageFields(message),
    notices: mergeNotices,
  };

  return new TextEncoder().encode(JSON.stringify(fields));
}
