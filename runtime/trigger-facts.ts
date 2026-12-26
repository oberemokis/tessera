import { isDeepStrictEqual } from "node:util";
import { Effect, Schema as S } from "effect";
import { ReferenceRejected } from "../core/repository.ts";
import type { ChangeFacts, IssueFacts, WorkflowFacts } from "../core/trigger.ts";
import { Revision } from "../evaluation/change-gate.ts";
import { splitMarker } from "../policies/review-request.ts";
import type { Registration } from "./adapters.ts";
import {
  HostId,
  parseChangeNumber,
  readWithLookup,
  RepositoryFailure,
  type ReadRefusal,
  type RepositoryCaller,
  type RepositoryHost,
  type RepositoryLookup,
  type RepositoryProvider,
  type RepositoryQuery,
  type RepositoryRead,
  type RepositoryRefusal,
  type VerifiedRead,
} from "./repository-host.ts";

/** Ask for the present facts of one object on behalf of a caller. */
export type FactsRequest = {
  /** Identify who reads, for which project and under which limits. */
  readonly caller: RepositoryCaller;

  /** Name the stage that needs the facts. */
  readonly stage: string;

  /** Name the configured repository. */
  readonly alias: string;

  /** Name the object as `issue/N` or `change/N`. Any other text is refused as malformed. */
  readonly object: string;

  /**
   * Optionally name the workflow whose runs are read, by its path at GitHub or by the source of the
   * pipeline at GitLab. It has no effect for an issue.
   */
  readonly workflow?: string;
};

/** Receive the facts of one object. */
export type ObjectFacts =
  /** The object is an issue. */
  | IssueFacts
  /** The object is a pull request or a merge request. */
  | ChangeFacts;

/** Receive the facts of a change before its workflow runs are known. */
type ChangeHeader = Omit<
  ChangeFacts,
  /** Another answer lists the runs. */
  "runs"
>;

/** Receive a word that a host can leave out. */
type HostWord =
  /** The host names this word. */
  | string
  /** The host names none. */
  | null;

/** Receive one workflow run in the words of its host. */
type ListedRun = {
  /** Receive the identifier, which all attempts of the run share. */
  readonly id: number;

  /** Receive the path of the workflow, or the source of the pipeline. */
  readonly workflow: string;

  /** Receive the commit that the run checks. */
  readonly sha: string;

  /** Receive the number of the attempt, counted from 1. */
  readonly attempt: number;

  /** Receive the progress word of the host. */
  readonly status: HostWord;

  /** Receive the word for the end of the run. It has a meaning for a completed run only. */
  readonly conclusion: HostWord;
};

/** Translate one provider's answers. The shared part checks which object an answer names. */
type FactsReader = {
  /** Name the provider whose wire format the reader understands. */
  readonly provider: string;

  /** Read one issue. */
  readonly issue: (source: VerifiedRead, number: number) => Effect.Effect<IssueFacts, ReadRefusal>;

  /** Read one change without its workflow runs. */
  readonly change: (
    source: VerifiedRead,
    number: number,
  ) => Effect.Effect<ChangeHeader, ReadRefusal>;

  /** List all workflow runs at one commit, or refuse a list that one page does not hold. */
  readonly runs: (
    source: VerifiedRead,
    head: string,
  ) => Effect.Effect<readonly ListedRun[], ReadRefusal>;

  /** Keep the runs that still count, out of those of one workflow at one commit. */
  readonly keep: (runs: readonly ListedRun[]) => readonly ListedRun[];

  /** Translate the progress words of the host. A word that is missing here is refused. */
  readonly progress: ReadonlyMap<HostWord, WorkflowFacts["progress"]>;
};

/** Name one object together with the workflow whose runs are wanted. */
type Wanted = {
  /** Say what the number belongs to. */
  readonly kind:
    /** The number belongs to an issue. */
    | "issue"
    /** The number belongs to a pull request or a merge request. */
    | "change";

  /** Supply the number within the repository. */
  readonly number: number;

  /** Name the workflow whose runs are read. */
  readonly workflow:
    /** The runs of this workflow are read. */
    | string
    /** No runs are read. */
    | undefined;
};

/** Ask for the largest page that both hosts permit. */
const pageSize = 100;

/** Supply a whole number that is not negative. */
const count = S.Int.check(S.isGreaterThanOrEqualTo(0));

/** Supply the number of an attempt, which starts at one. */
const position = S.Int.check(S.isGreaterThan(0));

/** Receive an account or a repository, of which only the identifier is used. */
const Identified = S.Struct({
  /** Receive the identifier, which survives a rename. */
  id: HostId,
});

/** Build a failure that names only the installation and the category of the fault. */
function sourceFailure({ binding }: VerifiedRead, reason: RepositoryFailure["reason"]) {
  return new RepositoryFailure({
    instance: binding.binding.adapter,
    reason,
  });
}

/** Refuse an answer that proves nothing, without quoting it. */
function refuseReport(source: VerifiedRead) {
  return Effect.fail(sourceFailure(source, "InvalidReport"));
}

/** Ask for one resource of a provider. */
type Question<A> = {
  /** List the path segments below the API root. */
  readonly segments: readonly string[];

  /** Optionally supply the query. */
  readonly query?: RepositoryQuery;

  /** Decode the used fields of the body. The error can quote the body and is never passed on. */
  readonly decode: (body: unknown) => Effect.Effect<A, unknown>;
};

/** Read one resource and keep only its used fields. A failure of the API stays unchanged. */
const readAnswer = Effect.fn(function* <A>(
  source: VerifiedRead,
  { segments, query, decode }: Question<A>,
) {
  /** Drop the decoding error, which can quote the body. */
  function invalidReport() {
    return sourceFailure(source, "InvalidReport");
  }

  const { body, header } = yield* source.api.get(segments, query);

  const content = yield* decode(body).pipe(Effect.mapError(invalidReport));

  return {
    content,
    header,
  };
});

/** Write an identifier as text, or keep the statement that there is none. */
function idText(
  id:
    /** The host names this identifier. */
    | number
    /** The host names none. */
    | null,
) {
  return id === null ? null : String(id);
}

/** Read the identifier of an account or a repository that the host may no longer know. */
function idOf(
  reference:
    /** The host names the object. */
    | typeof Identified.Type
    /** The object was deleted, or the reader may not see it. */
    | null,
) {
  return idText(reference?.id ?? null);
}

/**
 * Tell whether Tessera wrote an issue. The account of the session can also belong to a person, and
 * anybody can copy a marker, so only both together prove it.
 */
function isOwn(
  { binding }: VerifiedRead,
  authorId: IssueFacts["authorId"],
  body:
    /** The issue has this untrusted text. */
    | string
    /** The issue has no text. */
    | null,
) {
  const endsWithMarker = splitMarker(body ?? "").marker !== null;

  return authorId === binding.principalId && endsWithMarker;
}

/** Receive an issue or a pull request, which GitHub serves under one route. */
const GitHubIssue = S.Struct({
  /** Receive the number within the repository. */
  number: HostId,

  /** Receive the API address of the repository that holds the issue. */
  repository_url: S.String,

  /** Receive the description, or null when the issue has none. It is used for the marker only. */
  body: S.NullOr(S.String),

  /** Receive the author, or null for a deleted account. */
  user: S.NullOr(Identified),

  /** Receive the state, which GitHub spells like the facts. */
  state: S.Literals([
    /** The issue is open. */
    "open",
    /** The issue is closed. */
    "closed",
  ]),

  /** Receive the mark of a pull request. An issue lacks the key. */
  pull_request: S.optionalKey(S.Unknown),
});

/** Receive the used fields of a GitHub issue. */
type GitHubIssue = typeof GitHubIssue.Type;

/** Receive a pull request. */
const GitHubPull = S.Struct({
  /** Receive the number within the target repository. */
  number: HostId,

  /** Receive the state. GitHub reports a merged pull request as closed. */
  state: S.Literals([
    /** The pull request is open. */
    "open",
    /** The pull request was merged or closed without a merge. */
    "closed",
  ]),

  /** Receive whether the pull request was merged. */
  merged: S.Boolean,

  /** Receive the author, or null for a deleted account. */
  user: S.NullOr(Identified),

  /** Receive the side with the proposed commits. */
  head: S.Struct({
    /** Receive the newest commit. */
    sha: Revision,

    /** Receive the source repository, or null for a deleted fork. */
    repo: S.NullOr(Identified),
  }),

  /** Receive the side that would accept the commits. */
  base: S.Struct({
    /** Receive the target repository. */
    repo: Identified,
  }),
});

/** Receive one workflow run of GitHub with its newest attempt. */
const GitHubRun = S.Struct({
  /** Receive the identifier, which all attempts share. */
  id: HostId,

  /** Receive the path of the workflow file. */
  path: S.String,

  /** Receive the commit that GitHub lists the run under. */
  head_sha: Revision,

  /** Receive the number of the newest attempt. */
  run_attempt: position,

  /** Receive the progress in GitHub's spelling. */
  status: S.NullOr(S.String),

  /** Receive the conclusion in GitHub's spelling, or null before the end. */
  conclusion: S.NullOr(S.String),
});

/** Receive one page of workflow runs. */
const GitHubRuns = S.Struct({
  /** Receive the number of runs on all pages. */
  total_count: count,

  /** List the runs of this page. */
  workflow_runs: S.Array(GitHubRun),
});

/** Address a resource below a GitHub repository. */
function gitHubSegments({ path }: VerifiedRead, resource: readonly string[]) {
  return ["repos", ...path, ...resource];
}

/** Compare the end of an API address with the configured path. GitHub ignores the case of names. */
function namesRepository(address: string, path: readonly string[]) {
  const ending = `/repos/${path.join("/")}`;

  return address.toLowerCase().endsWith(ending.toLowerCase());
}

/** Detect an issue of the configured repository. A transferred one names its new repository. */
function isGitHubIssue({ path }: VerifiedRead, entry: GitHubIssue) {
  const isPullRequest = "pull_request" in entry;

  return !isPullRequest && namesRepository(entry.repository_url, path);
}

/** Build the facts of an issue that the configured repository holds. The text ends here. */
function fromGitHubIssue(source: VerifiedRead, entry: GitHubIssue): IssueFacts {
  const authorId = idOf(entry.user);

  return {
    _tag: "issue",

    // GitHub names the repository by its address only, which was compared before.
    repositoryId: source.binding.repositoryId,
    number: entry.number,
    authorId,
    state: entry.state,
    own: isOwn(source, authorId, entry.body),
  };
}

/** Read an issue from GitHub. A pull request under the same number is an `InvalidReport`. */
const readGitHubIssue = Effect.fn(function* (source: VerifiedRead, number: number) {
  const { content } = yield* readAnswer(source, {
    segments: gitHubSegments(source, ["issues", String(number)]),
    decode: S.decodeUnknownEffect(GitHubIssue),
  });

  if (!isGitHubIssue(source, content)) {
    return yield* refuseReport(source);
  }

  return fromGitHubIssue(source, content);
});

/** Build the facts of a pull request. */
function fromGitHubPull(entry: typeof GitHubPull.Type): ChangeHeader {
  return {
    _tag: "change",
    repositoryId: String(entry.base.repo.id),
    number: entry.number,
    authorId: idOf(entry.user),
    state: entry.merged ? "merged" : entry.state,
    head: entry.head.sha,
    sourceRepositoryId: idOf(entry.head.repo),
  };
}

/** Read a pull request from GitHub. */
const readGitHubChange = Effect.fn(function* (source: VerifiedRead, number: number) {
  const { content } = yield* readAnswer(source, {
    segments: gitHubSegments(source, ["pulls", String(number)]),
    decode: S.decodeUnknownEffect(GitHubPull),
  });

  return fromGitHubPull(content);
});

/** Rename the fields of a workflow run. */
function fromGitHubRun(entry: typeof GitHubRun.Type): ListedRun {
  return {
    id: entry.id,
    workflow: entry.path,
    sha: entry.head_sha,
    attempt: entry.run_attempt,
    status: entry.status,
    conclusion: entry.conclusion,
  };
}

/** List the workflow runs at one commit from GitHub, which counts the runs of all pages. */
const readGitHubRuns = Effect.fn(function* (source: VerifiedRead, head: string) {
  const { content } = yield* readAnswer(source, {
    segments: gitHubSegments(source, ["actions", "runs"]),
    query: {
      head_sha: head,
      per_page: String(pageSize),
    },
    decode: S.decodeUnknownEffect(GitHubRuns),
  });

  const { total_count: total, workflow_runs: runs } = content;

  if (total > runs.length) {
    return yield* refuseReport(source);
  }

  return runs.map(fromGitHubRun);
});

/** Keep every run. GitHub lists a repeated run once, with its newest attempt. */
function keepEvery(runs: readonly ListedRun[]) {
  return runs;
}

/** Read the facts from GitHub. */
const gitHubReader: FactsReader = {
  provider: "github",
  issue: readGitHubIssue,
  change: readGitHubChange,
  runs: readGitHubRuns,
  keep: keepEvery,
  progress: new Map<HostWord, WorkflowFacts["progress"]>([
    ["queued", "queued"],
    ["waiting", "queued"],
    ["pending", "queued"],
    ["requested", "queued"],
    ["in_progress", "running"],
    ["completed", "completed"],
  ]),
};

/** Receive an issue of GitLab. */
const GitLabIssue = S.Struct({
  /** Receive the number within the project. */
  iid: HostId,

  /** Receive the identifier of the project that holds the issue. */
  project_id: HostId,

  /** Receive the description, or null when the issue has none. It is used for the marker only. */
  description: S.NullOr(S.String),

  /** Receive the author, or null for a deleted account. */
  author: S.NullOr(Identified),

  /** Receive the state in GitLab's spelling. */
  state: S.Literals([
    /** The issue is open. */
    "opened",
    /** The issue is closed. */
    "closed",
  ]),
});

/** Receive the used fields of a GitLab issue. */
type GitLabIssue = typeof GitLabIssue.Type;

/** Receive a merge request. */
const GitLabMergeRequest = S.Struct({
  /** Receive the number within the target project. */
  iid: HostId,

  /** Receive the state. A locked merge request is refused, because its merge has no result yet. */
  state: S.Literals([
    /** The merge request is open. */
    "opened",
    /** The merge request was closed without a merge. */
    "closed",
    /** The merge request was merged. */
    "merged",
  ]),

  /** Receive the author, or null for a deleted account. */
  author: S.NullOr(Identified),

  /** Receive the newest commit of the source branch. */
  sha: Revision,

  /** Receive the identifier of the source project, or null for a deleted fork. */
  source_project_id: S.NullOr(HostId),

  /** Receive the identifier of the project that would accept the commits. */
  target_project_id: HostId,
});

/** Receive the used fields of a merge request. */
type GitLabMergeRequest = typeof GitLabMergeRequest.Type;

/** Receive one pipeline of GitLab. */
const GitLabPipeline = S.Struct({
  /** Receive the identifier. A newer pipeline has a higher one. */
  id: HostId,

  /** Receive what started the pipeline, such as `push`. */
  source: S.String,

  /** Receive the commit that the pipeline checks. */
  sha: Revision,

  /** Receive the word that stands for both the progress and the conclusion. */
  status: S.String,
});

/** Translate the state of an issue. */
const gitLabIssueStates: Readonly<Record<GitLabIssue["state"], IssueFacts["state"]>> = {
  opened: "open",
  closed: "closed",
};

/** Translate the state of a merge request. */
const gitLabChangeStates: Readonly<Record<GitLabMergeRequest["state"], ChangeFacts["state"]>> = {
  opened: "open",
  closed: "closed",
  merged: "merged",
};

/** Address a resource below a project. GitLab takes the whole project path as one segment. */
function gitLabSegments({ path }: VerifiedRead, resource: readonly string[]) {
  return ["projects", path.join("/"), ...resource];
}

/** Build the facts of an issue. The text ends here. */
function fromGitLabIssue(source: VerifiedRead, entry: GitLabIssue): IssueFacts {
  const authorId = idOf(entry.author);

  return {
    _tag: "issue",
    repositoryId: String(entry.project_id),
    number: entry.iid,
    authorId,
    state: gitLabIssueStates[entry.state],
    own: isOwn(source, authorId, entry.description),
  };
}

/** Read an issue from GitLab. */
const readGitLabIssue = Effect.fn(function* (source: VerifiedRead, number: number) {
  const { content } = yield* readAnswer(source, {
    segments: gitLabSegments(source, ["issues", String(number)]),
    decode: S.decodeUnknownEffect(GitLabIssue),
  });

  return fromGitLabIssue(source, content);
});

/** Build the facts of a merge request. */
function fromGitLabMergeRequest(entry: GitLabMergeRequest): ChangeHeader {
  return {
    _tag: "change",
    repositoryId: String(entry.target_project_id),
    number: entry.iid,
    authorId: idOf(entry.author),
    state: gitLabChangeStates[entry.state],
    head: entry.sha,
    sourceRepositoryId: idText(entry.source_project_id),
  };
}

/** Read a merge request from GitLab. */
const readGitLabChange = Effect.fn(function* (source: VerifiedRead, number: number) {
  const { content } = yield* readAnswer(source, {
    segments: gitLabSegments(source, ["merge_requests", String(number)]),
    decode: S.decodeUnknownEffect(GitLabMergeRequest),
  });

  return fromGitLabMergeRequest(content);
});

/** Rename the fields of a pipeline. A repeated pipeline keeps its ID and reports no attempt. */
function fromGitLabPipeline(entry: typeof GitLabPipeline.Type): ListedRun {
  return {
    id: entry.id,
    workflow: entry.source,
    sha: entry.sha,
    attempt: 1,
    status: entry.status,
    conclusion: entry.status,
  };
}

/** Detect the last page. Without the header only a page with free places proves the end. */
function isLastPage(
  nextPage:
    /** GitLab names the next page, or nothing on the last one. */
    | string
    /** The answer omits the header. */
    | null,
  entryCount: number,
) {
  return nextPage === null ? entryCount < pageSize : nextPage === "";
}

/** List the pipelines at one commit from GitLab, which only announces whether a page follows. */
const readGitLabRuns = Effect.fn(function* (source: VerifiedRead, head: string) {
  const { content, header } = yield* readAnswer(source, {
    segments: gitLabSegments(source, ["pipelines"]),
    query: {
      sha: head,
      per_page: String(pageSize),
    },
    decode: S.decodeUnknownEffect(S.Array(GitLabPipeline)),
  });

  if (!isLastPage(header("x-next-page"), content.length)) {
    return yield* refuseReport(source);
  }

  return content.map(fromGitLabPipeline);
});

/** Order two runs by their identifiers, the newer one first. */
function newestFirst(left: ListedRun, right: ListedRun) {
  return right.id - left.id;
}

/** Keep the newest pipeline, because a later start at GitLab replaces the earlier result. */
function keepNewest(runs: readonly ListedRun[]) {
  return runs.toSorted(newestFirst).slice(0, 1);
}

/** Read the facts from GitLab. The format follows its documentation and was not observed. */
const gitLabReader: FactsReader = {
  provider: "gitlab",
  issue: readGitLabIssue,
  change: readGitLabChange,
  runs: readGitLabRuns,
  keep: keepNewest,
  progress: new Map<HostWord, WorkflowFacts["progress"]>([
    ["created", "queued"],
    ["waiting_for_resource", "queued"],
    ["preparing", "queued"],
    ["waiting_for_callback", "queued"],
    ["pending", "queued"],
    ["scheduled", "queued"],
    ["manual", "queued"],
    ["running", "running"],
    ["canceling", "running"],
    ["success", "completed"],
    ["failed", "completed"],
    ["canceled", "completed"],
    ["skipped", "completed"],
  ]),
};

/** Look up the reader of a provider by the name that its adapter reports. */
const readers = new Map<string, FactsReader>([
  ["github", gitHubReader],
  ["gitlab", gitLabReader],
]);

/** Receive which object an answer is about. */
type AnsweredObject = Pick<
  ChangeHeader,
  /** The answer names this repository. */
  | "repositoryId"
  /** The answer names this number. */
  | "number"
>;

/** Require the requested object of the verified repository. */
function requireRequested(
  source: VerifiedRead,
  requested: number,
  { repositoryId, number }: AnsweredObject,
): Effect.Effect<void, RepositoryFailure> {
  const isRequested = number === requested && repositoryId === source.binding.repositoryId;

  return isRequested ? Effect.void : refuseReport(source);
}

/** Read one issue and check which one the answer names. */
const readIssue = Effect.fn(function* (reader: FactsReader, source: VerifiedRead, number: number) {
  const facts = yield* reader.issue(source, number);

  yield* requireRequested(source, number, facts);

  return facts;
});

/** Detect two entries for one attempt that do not agree. */
function contradicts(left: ListedRun, right: ListedRun) {
  const isSameAttempt = left.id === right.id && left.attempt === right.attempt;

  return isSameAttempt && !isDeepStrictEqual(left, right);
}

/** Detect a list that describes one attempt in two ways, so that neither can be believed. */
function isContradictory(runs: readonly ListedRun[]) {
  /** Compare one run with the whole list. */
  function isContradicted(run: ListedRun) {
    /** Compare the run with another entry. */
    function contradictsRun(other: ListedRun) {
      return contradicts(run, other);
    }

    return runs.some(contradictsRun);
  }

  return runs.some(isContradicted);
}

/** Translate the words of one run, or return nothing if they do not tell how far it is. */
function toWorkflowFacts(
  { progress: words }: FactsReader,
  { id, workflow, sha, attempt, status, conclusion }: ListedRun,
):
  /** The host names a known progress. */
  | WorkflowFacts
  /** The progress is unknown, or a completed run has no conclusion. */
  | undefined {
  const progress = words.get(status);

  const isCompleted = progress === "completed";

  const lacksConclusion = isCompleted && conclusion === null;

  const isUnproven = progress === undefined || lacksConclusion;

  if (isUnproven) {
    return undefined;
  }

  return {
    workflow,
    runId: String(id),
    sha,
    attempt,
    progress,
    conclusion: isCompleted ? conclusion : null,
  };
}

/** Name the workflow and the commit whose runs are wanted. */
type RunFilter = {
  /** Name the workflow. */
  readonly workflow: string;

  /** Supply the present head of the change. */
  readonly head: string;
};

/** Read the runs of one workflow at one commit, whatever else the host lists. */
const readRuns = Effect.fn(function* (
  reader: FactsReader,
  source: VerifiedRead,
  { workflow, head }: RunFilter,
) {
  /** Match a run of the wanted workflow. */
  function isOfWorkflow(run: ListedRun) {
    return run.workflow === workflow;
  }

  /** Match a run at the wanted commit. */
  function isAtHead({ sha }: ListedRun) {
    return sha === head;
  }

  /** Translate one run, or refuse the list because of it. */
  function translate(run: ListedRun): Effect.Effect<WorkflowFacts, RepositoryFailure> {
    const facts = toWorkflowFacts(reader, run);

    return facts ? Effect.succeed(facts) : refuseReport(source);
  }

  const listed = yield* reader.runs(source, head);

  const ofWorkflow = listed.filter(isOfWorkflow);

  // An older pipeline is dropped below, so a contradiction must be found before.
  if (isContradictory(ofWorkflow)) {
    return yield* refuseReport(source);
  }

  return yield* Effect.forEach(reader.keep(ofWorkflow.filter(isAtHead)), translate);
});

/** Read one change, and its runs only if a workflow is named. */
const readChange = Effect.fn(function* (
  reader: FactsReader,
  source: VerifiedRead,
  { number, workflow }: Wanted,
) {
  const change = yield* reader.change(source, number);

  yield* requireRequested(source, number, change);

  // The head comes from the answer above, so the runs never belong to an older one.
  const runs =
    workflow === undefined
      ? []
      : yield* readRuns(reader, source, {
          workflow,
          head: change.head,
        });

  const facts: ChangeFacts = {
    ...change,
    runs,
  };

  return facts;
});

/** Offer the read to the repository host, or work that it refuses if the reader is missing. */
function workWith(
  reader:
    /** The provider has this reader. */
    | FactsReader
    /** No reader understands the provider, or the alias is unknown. */
    | undefined,
  wanted: Wanted,
): RepositoryRead<ObjectFacts> {
  /** Read the object from the verified repository. */
  function read(source: VerifiedRead): Effect.Effect<ObjectFacts, ReadRefusal> {
    if (!reader) {
      return Effect.fail(sourceFailure(source, "Misconfigured"));
    }

    return wanted.kind === "issue"
      ? readIssue(reader, source, wanted.number)
      : readChange(reader, source, wanted);
  }

  return {
    // No provider has an empty name. The host therefore refuses a missing reader itself, before it
    // reads a secret or sends a request.
    provider: reader?.provider ?? "",
    downloadHosts: [],
    read,
  };
}

/** Find the reader for an alias. The repository host itself refuses an unknown alias. */
function readerOfAlias({ directory, registry }: RepositoryHost, alias: string) {
  const instance = directory.mappings.get(alias)?.instance;

  /** Match the adapter of the installation. */
  function servesInstance({ adapter }: Registration<RepositoryProvider>) {
    return adapter === instance;
  }

  const registration = [...registry.entries.values()].find(servesInstance);

  return registration && readers.get(registration.implementation.name);
}

/** Split the name of an object, or return nothing for a text of another form. */
function readObjectName({ object, workflow }: FactsRequest):
  /** The text names this object. */
  | Wanted
  /** The text has another form. */
  | undefined {
  const [kind, digits, ...rest] = object.split("/");

  const isKnownKind = kind === "issue" || kind === "change";

  const number = rest.length === 0 ? parseChangeNumber(digits) : undefined;

  const isMalformed = !isKnownKind || number === undefined;

  if (isMalformed) {
    return undefined;
  }

  return {
    kind,
    number,
    workflow,
  };
}

/** Ask for the repository alone. A reference to the change would read the change twice. */
function lookupOf({ caller, stage, alias }: FactsRequest): RepositoryLookup {
  return {
    ...caller,
    stage,
    reference: {
      kind: "alias",
      alias,
    },
    required: [],
    optional: [],
  };
}

/**
 * Read the present facts of one issue or change with GET requests only. The repository and the
 * access are verified first, as `readWithLookup` does. No fact and no refusal contains a title, a
 * description, a login name or a branch name.
 *
 * An object that the host hides or does not know is `Refused`, never closed. An answer about another
 * object, an unknown state or progress word, two different entries for one attempt and a list of
 * runs that exceeds one page are an `InvalidReport`.
 * @param host Trusted configuration of the installations.
 * @param request Object to read, with the caller and an optional workflow.
 * @returns The facts. A change lists the runs of the named workflow at its present head, and no runs
 * without a workflow. At GitLab only the newest pipeline counts.
 */
export function readFacts(
  host: RepositoryHost,
  request: FactsRequest,
): Effect.Effect<ObjectFacts, RepositoryRefusal> {
  return Effect.gen(
    /** Settle the name of the object first, then verify the repository and read from it. */
    function* readObject() {
      const wanted = readObjectName(request);

      if (wanted === undefined) {
        return yield* Effect.fail(
          new ReferenceRejected({
            reason: "Malformed",
          }),
        );
      }

      const work = workWith(readerOfAlias(host, request.alias), wanted);

      const { value } = yield* readWithLookup(host, lookupOf(request), work);

      return value;
    },
  );
}
