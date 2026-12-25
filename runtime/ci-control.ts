import type { Effect } from "effect";
import type {
  CiLimits,
  CiRun,
  CiStart,
  CiTarget,
  HostRun,
  RetryScope,
} from "../policies/ci-control.ts";
import type { ReadRefusal, RepositoryApi, WriteRequest } from "./repository-host.ts";

/** Receive one workflow as the host shows it. */
export type CiWorkflow = {
  /** Receive the identifier that the host assigned to the workflow. */
  readonly id: string;

  /** Receive the path of the definition within the repository. */
  readonly path: string;

  /** Receive whether the host would start the workflow. */
  readonly active: boolean;
};

/** Hold what a provider needs to build the start of a workflow. */
export type LaunchTerms = {
  /** Supply the identifier that the host assigned to the workflow. */
  readonly workflowId: string;

  /** Supply the short name of the branch. */
  readonly ref: string;

  /** Supply the value of each input. */
  readonly inputs: CiStart["inputs"];
};

/**
 * Translate one provider's wire format of CI. It builds the requests and reads the answers, and it
 * never sends a write itself. It has no way to build a retry or a cancellation.
 */
export type CiProvider = {
  /** Name the provider as the adapter of the installation does. */
  readonly provider: string;

  /** Say which actions the provider cannot limit to what was approved. */
  readonly limits: CiLimits;

  /** Read one workflow by its identifier. */
  readonly workflow: (
    api: RepositoryApi,
    path: readonly string[],
    id: string,
  ) => Effect.Effect<CiWorkflow, ReadRefusal>;

  /** Read the present commit of a branch. A tag with the same name never answers. */
  readonly tip: (
    api: RepositoryApi,
    path: readonly string[],
    ref: string,
  ) => Effect.Effect<
    /** The branch has this commit. */
    | string
    /** The repository has no such branch. */
    | null,
    ReadRefusal
  >;

  /** Read the exact bytes of a file at a commit. */
  readonly definition: (
    api: RepositoryApi,
    path: readonly string[],
    file: string,
    revision: string,
  ) => Effect.Effect<
    /** The commit contains the file with these bytes. */
    | Uint8Array
    /** The commit does not contain the file. */
    | null,
    ReadRefusal
  >;

  /** Build the write that starts a workflow at a branch, never at a tag with the same name. */
  readonly launch: (path: readonly string[], start: LaunchTerms) => WriteRequest;

  /** Read the identifier of the run that an accepted launch started. */
  readonly launched: (body: unknown) =>
    /** The answer names this run. */
    | string
    /** The answer has another form, so it proves no run. */
    | undefined;

  /** Read one attempt of a run. */
  readonly run: (
    api: RepositoryApi,
    path: readonly string[],
    id: string,
    attempt: number,
  ) => Effect.Effect<CiRun, ReadRefusal>;
};

/** Say openly what no host can prevent. An approval covers these notices. */
export type CiNotice =
  /** The branch can move between the last check and the start, which then runs another commit. */
  "branch-can-move";

/** List the notices of a start. */
export const startNotices: readonly CiNotice[] = ["branch-can-move"];

/** Name the repository of an action across all hosts, since two hosts can assign the same ID. */
export type CiRepository = {
  /** Select the host. */
  readonly apiRoot: string;

  /** Select the repository at that host. */
  readonly repositoryId: string;
};

/** Name the wanted workflow together with what a decision recorded about it. */
export type WantedWorkflow = {
  /** Supply the wanted identifier. */
  readonly id: string;

  /** Supply the path of the definition. */
  readonly path:
    /** The decision recorded this path. */
    | string
    /** No decision names the workflow. */
    | null;

  /** Supply the SHA-256 digest of the definition. */
  readonly digest:
    /** The decision recorded this digest. */
    | string
    /** No decision names the workflow. */
    | null;
};

/** Hold everything that the approved bytes of a start name. */
export type StartTerms = {
  /** Select a start. */
  readonly action: "ci.run";

  /** Name the repository that contains the workflow. */
  readonly repository: CiRepository;

  /** Name the workflow. */
  readonly workflow: WantedWorkflow;

  /** Say what the workflow would run. */
  readonly target: CiTarget;

  /** Supply the value of each input. */
  readonly inputs: CiStart["inputs"];
};

/** Hold everything that the bytes of a retry name. Nothing can send it. */
export type RetryTerms = {
  /** Select a retry. */
  readonly action: "ci.retry";

  /** Name the repository that contains the run. */
  readonly repository: CiRepository;

  /** Name the attempt to repeat. */
  readonly hostRun: HostRun;

  /** Say which jobs to repeat. */
  readonly scope: RetryScope;
};

/** Hold everything that the bytes of a cancellation name. Nothing can send it. */
export type CancelTerms = {
  /** Select a cancellation. */
  readonly action: "ci.cancel";

  /** Name the repository that contains the run. */
  readonly repository: CiRepository;

  /** Name the attempt to stop. */
  readonly hostRun: HostRun;
};

/** Hold everything that the approved bytes of one action name. */
export type CiTerms =
  /** Start a workflow. */
  | StartTerms
  /** Repeat a run. */
  | RetryTerms
  /** Stop a run. */
  | CancelTerms;

/** Write the repository in the fixed order of its keys. */
function repositoryFields({ apiRoot, repositoryId }: CiRepository) {
  return {
    apiRoot,
    repositoryId,
  };
}

/** Write the workflow in the fixed order of its keys. */
function workflowFields({ id, path, digest }: WantedWorkflow) {
  return {
    id,
    path,
    digest,
  };
}

/** Write the target in the fixed order of its keys. An exact commit has no branch. */
function targetFields(target: CiTarget) {
  return {
    kind: target.kind,
    ref: target.kind === "branch" ? target.ref : null,
    revision: target.revision,
  };
}

/** Order two inputs by the code units of their names, because a locale could change the bytes. */
function compareNames([left]: [string, string], [right]: [string, string]) {
  return left < right ? -1 : 1;
}

/** List the inputs by name, so that the order in which a client sent them changes nothing. */
function inputFields(inputs: StartTerms["inputs"]) {
  return Object.entries(inputs).toSorted(compareNames);
}

/** Write the attempt in the fixed order of its keys. */
function hostRunFields({ id, attempt }: HostRun) {
  return {
    id,
    attempt,
  };
}

/** Write the scope of a retry in the fixed order of its keys. Only one job has an identifier. */
function scopeFields(scope: RetryScope) {
  return {
    kind: scope.kind,
    jobId: scope.kind === "job" ? scope.jobId : null,
  };
}

/** Write a start in the fixed order of its keys. */
function startFields({ action, repository, workflow, target, inputs }: StartTerms) {
  return {
    version: 1,
    action,
    repository: repositoryFields(repository),
    workflow: workflowFields(workflow),
    target: targetFields(target),
    inputs: inputFields(inputs),
    notices: startNotices,
  };
}

/** Write a retry or a cancellation in the fixed order of its keys, for the audit trail only. */
function hostRunActionFields(
  terms:
    /** Describe a retry. */
    | RetryTerms
    /** Describe a cancellation, which has no scope. */
    | CancelTerms,
) {
  return {
    version: 1,
    action: terms.action,
    repository: repositoryFields(terms.repository),
    workflow: null,
    target: null,
    inputs: null,
    hostRun: hostRunFields(terms.hostRun),
    scope: terms.action === "ci.retry" ? scopeFields(terms.scope) : null,
    notices: [],
  };
}

/**
 * Build the exact bytes that an approval covers.
 * @param terms Terms of the action.
 * @returns UTF-8 text of a JSON object with a fixed order of its keys.
 */
export function ciPayload(terms: CiTerms): Uint8Array {
  // The approval keeps a digest of these bytes, so another order of keys would invalidate it.
  const fields = terms.action === "ci.run" ? startFields(terms) : hostRunActionFields(terms);

  return new TextEncoder().encode(JSON.stringify(fields));
}
