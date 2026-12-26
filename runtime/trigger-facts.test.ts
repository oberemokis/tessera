import { inspect } from "node:util";
import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { AccessDenied } from "../policies/access.ts";
import { markBody } from "../policies/review-request.ts";
import {
  firstSite,
  repositoryServers,
  routes,
  sampleNumber,
  samplePath,
  secondSite,
  success,
  type Answer,
  type LoopbackServer,
  type ReceivedRequest,
} from "./repository-host-fixture.ts";
import { lookupRepository } from "./repository-host.ts";
import { readFacts } from "./trigger-facts.ts";

/** Supply the fresh servers of one test. */
type Servers = Effect.Success<ReturnType<typeof repositoryServers>>;

/** Describe an issue as a host shows it, before it takes the form of one provider. */
type ShownIssue = {
  /** Supply the present state. */
  readonly state:
    /** The issue is open. */
    | "open"
    /** The issue is closed. */
    | "closed";

  /** Supply the number of the account that wrote it. */
  readonly authorId:
    /** The host names this account. */
    | number
    /** The account was deleted. */
    | null;

  /** Supply the description. */
  readonly body:
    /** The issue has this text. */
    | string
    /** The issue has no description. */
    | null;
};

/** Describe a change as a host shows it. */
type ShownChange = {
  /** Supply the present state. */
  readonly state:
    /** The change is open. */
    | "open"
    /** The change was closed without a merge. */
    | "closed"
    /** The change was merged. */
    | "merged";

  /** Supply the number of the account that opened it. */
  readonly authorId:
    /** The host names this account. */
    | number
    /** The account was deleted. */
    | null;

  /** Supply the repository that contains the commits. */
  readonly sourceId:
    /** The repository still exists. */
    | number
    /** The repository was deleted. */
    | null;
};

/** Describe one workflow run as a host lists it. */
type ShownRun = {
  /** Identify the run. */
  readonly id: number;

  /** Name the workflow by its path or by the source of the pipeline. */
  readonly workflow: string;

  /** Supply the commit that the run checks. */
  readonly sha: string;

  /** Supply the number of the attempt. Only GitHub reports it. */
  readonly attempt: number;

  /** Supply the progress word of the host. */
  readonly status:
    /** The host names this word. */
    | string
    /** The answer lacks the word, since JSON leaves out an undefined field. */
    | undefined;

  /** Supply the conclusion. Only GitHub reports it apart from the progress word. */
  readonly conclusion:
    /** The host names this conclusion. */
    | string
    /** The run is not completed. */
    | null;
};

/** Hold the fields of one answer before it is sent. */
type Body = Readonly<Record<string, unknown>>;

/** Describe the wire format and the identities behind one approved server. */
type ProviderCase = {
  /** Name the provider in test titles. */
  readonly name: string;

  /** Name the configured repository. */
  readonly alias: string;

  /** Supply the account of the session, which the verified lookup reports. */
  readonly account: number;

  /** Identify the configured repository. */
  readonly repositoryId: number;

  /** Identify the fork of the repository. */
  readonly forkId: number;

  /** Name the workflow that a rule asks for. */
  readonly workflow: string;

  /** Name a workflow that no rule asks for. */
  readonly otherWorkflow: string;

  /** Pick the server of this provider. */
  readonly serverOf: (servers: Servers) => LoopbackServer;

  /** Pick the other approved server, which must stay silent. */
  readonly otherOf: (servers: Servers) => LoopbackServer;

  /** Name the route of the sample issue. */
  readonly issueRoute: string;

  /** Name the route of the sample change. */
  readonly changeRoute: string;

  /** Name the route of the runs at one head, including its exact query. */
  readonly runsRoute: (head: string) => string;

  /** Write an issue in this provider's form. */
  readonly issueBody: (server: LoopbackServer, issue: ShownIssue) => Body;

  /** Write a change in this provider's form. */
  readonly changeBody: (change: ShownChange) => Body;

  /** Write a complete list of runs in this provider's form. */
  readonly runsAnswer: (runs: readonly ShownRun[]) => Answer;

  /** Name the field that holds the number of an issue or a change. */
  readonly numberField: string;

  /** List the fields that move an issue into another repository. */
  readonly foreignIssue: (server: LoopbackServer) => Body;

  /** List the fields that move a change into another repository. */
  readonly foreignChange: Body;

  /** Name a state word of a change that the provider's reader must not accept. */
  readonly unknownChangeState: string;

  /** List the fields that remove the head of a change. */
  readonly headless: Body;

  /** Write a list of runs that continues on another page. */
  readonly partialRunsAnswer: (runs: readonly ShownRun[]) => Answer;
};

const stage = "STAGE-review";

const actorId = "ACTOR-owner";

const projectId = "PROJECT-a";

/** Stand in every text of a host, so that a copied text is visible. */
const textMarker = "zqxmarker";

const head = "1".repeat(40);

const olderCommit = "2".repeat(40);

const otherAccount = 44;

const issueObject = `issue/${sampleNumber}`;

const changeObject = `change/${sampleNumber}`;

/** Write the author of a GitHub answer. */
function gitHubUser(authorId: ShownIssue["authorId"]) {
  if (authorId === null) {
    return null;
  }

  return {
    id: authorId,
    login: `login-${textMarker}`,
  };
}

/** Write an issue as GitHub shows it. */
function gitHubIssue(server: LoopbackServer, { state, authorId, body }: ShownIssue): Body {
  return {
    number: sampleNumber,
    state,
    title: `Title ${textMarker}`,
    body,
    user: gitHubUser(authorId),
    repository_url: server.apiRoot + routes.github.repository(samplePath),
  };
}

/** Write the source side of a GitHub pull request. */
function gitHubHead(sourceId: ShownChange["sourceId"]) {
  const repository =
    sourceId === null
      ? null
      : {
          id: sourceId,
        };

  return {
    ref: `branch-${textMarker}`,
    sha: head,
    repo: repository,
  };
}

/** Write a pull request as GitHub shows it. */
function gitHubPull({ state, authorId, sourceId }: ShownChange): Body {
  return {
    number: sampleNumber,
    state: state === "open" ? "open" : "closed",
    merged: state === "merged",
    title: `Title ${textMarker}`,
    body: `Body ${textMarker}`,
    user: gitHubUser(authorId),
    head: gitHubHead(sourceId),
    base: {
      ref: `target-${textMarker}`,
      repo: {
        id: 101,
      },
    },
  };
}

/** Write one workflow run as GitHub lists it. */
function gitHubRun({ id, workflow, sha, attempt, status, conclusion }: ShownRun) {
  return {
    id,
    path: workflow,
    head_sha: sha,
    run_attempt: attempt,
    status,
    conclusion,
    name: `Run ${textMarker}`,
    head_branch: `branch-${textMarker}`,
  };
}

/** Write a complete list of GitHub's workflow runs. */
function gitHubRuns(runs: readonly ShownRun[]): Answer {
  return success({
    total_count: runs.length,
    workflow_runs: runs.map(gitHubRun),
  });
}

/** Write a list that counts more runs than one page holds. */
function partialGitHubRuns(runs: readonly ShownRun[]): Answer {
  return success({
    total_count: 101,
    workflow_runs: runs.map(gitHubRun),
  });
}

/** Write the author of a GitLab answer. */
function gitLabAuthor(authorId: ShownIssue["authorId"]) {
  if (authorId === null) {
    return null;
  }

  return {
    id: authorId,
    username: `login-${textMarker}`,
  };
}

/** Write an issue as GitLab shows it. */
function gitLabIssue(_server: LoopbackServer, { state, authorId, body }: ShownIssue): Body {
  return {
    id: 900_701,
    iid: sampleNumber,
    project_id: 201,
    state: state === "open" ? "opened" : "closed",
    title: `Title ${textMarker}`,
    description: body,
    author: gitLabAuthor(authorId),
  };
}

/** Write a merge request as GitLab shows it. */
function gitLabMergeRequest({ state, authorId, sourceId }: ShownChange): Body {
  return {
    id: 9007,
    iid: sampleNumber,
    state: state === "open" ? "opened" : state,
    title: `Title ${textMarker}`,
    description: `Body ${textMarker}`,
    author: gitLabAuthor(authorId),
    sha: head,
    source_branch: `branch-${textMarker}`,
    target_branch: `target-${textMarker}`,
    source_project_id: sourceId,
    target_project_id: 201,
  };
}

/** Write one pipeline as GitLab lists it. */
function gitLabPipeline({ id, workflow, sha, status }: ShownRun) {
  return {
    id,
    source: workflow,
    sha,
    status,
    ref: `branch-${textMarker}`,
  };
}

/** Write the last page of GitLab's pipelines, whose next page has no number. */
function gitLabPipelines(runs: readonly ShownRun[]): Answer {
  return success(runs.map(gitLabPipeline), {
    "x-next-page": "",
  });
}

/** Write a page of pipelines that names a next page. */
function partialGitLabPipelines(runs: readonly ShownRun[]): Answer {
  return success(runs.map(gitLabPipeline), {
    "x-next-page": "2",
  });
}

/** Pick the first approved server. */
function firstServer({ first }: Servers) {
  return first;
}

/** Pick the second approved server. */
function secondServer({ second }: Servers) {
  return second;
}

/** Name the GitHub route of the runs at one head. */
function gitHubRunsRoute(commit: string) {
  return `${routes.github.repository(samplePath)}/actions/runs?head_sha=${commit}&per_page=100`;
}

/** Name the GitLab route of the pipelines at one head. */
function gitLabRunsRoute(commit: string) {
  return `${routes.gitlab.repository(samplePath)}/pipelines?sha=${commit}&per_page=100`;
}

/** Point a GitHub issue at another repository. */
function foreignGitHubIssue(server: LoopbackServer): Body {
  return {
    repository_url: `${server.apiRoot}/repos/acme/${textMarker}`,
  };
}

/** Point a GitLab issue at another project. */
function foreignGitLabIssue(): Body {
  return {
    project_id: 999,
  };
}

const gitHubCase: ProviderCase = {
  name: "GitHub",
  alias: firstSite.alias,
  account: 11,
  repositoryId: 101,
  forkId: 102,
  workflow: ".github/workflows/ci.yml",
  otherWorkflow: ".github/workflows/lint.yml",
  serverOf: firstServer,
  otherOf: secondServer,
  issueRoute: `${routes.github.repository(samplePath)}/issues/${sampleNumber}`,
  changeRoute: routes.github.change(samplePath, sampleNumber),
  runsRoute: gitHubRunsRoute,
  issueBody: gitHubIssue,
  changeBody: gitHubPull,
  runsAnswer: gitHubRuns,
  numberField: "number",
  foreignIssue: foreignGitHubIssue,
  foreignChange: {
    base: {
      repo: {
        id: 999,
      },
    },
  },
  unknownChangeState: "draft",
  headless: {
    head: undefined,
  },
  partialRunsAnswer: partialGitHubRuns,
};

const gitLabCase: ProviderCase = {
  name: "GitLab",
  alias: secondSite.alias,
  account: 21,
  repositoryId: 201,
  forkId: 202,
  workflow: "push",
  otherWorkflow: "schedule",
  serverOf: secondServer,
  otherOf: firstServer,
  issueRoute: `${routes.gitlab.repository(samplePath)}/issues/${sampleNumber}`,
  changeRoute: routes.gitlab.change(samplePath, sampleNumber),
  runsRoute: gitLabRunsRoute,
  issueBody: gitLabIssue,
  changeBody: gitLabMergeRequest,
  runsAnswer: gitLabPipelines,
  numberField: "iid",
  foreignIssue: foreignGitLabIssue,
  foreignChange: {
    target_project_id: 999,
  },

  // A merge request is locked for a short time during a merge, which proves no result.
  unknownChangeState: "locked",
  headless: {
    sha: undefined,
  },
  partialRunsAnswer: partialGitLabPipelines,
};

const providers: readonly ProviderCase[] = [gitHubCase, gitLabCase];

/** Pair every row of a table with both providers. */
function onBothProviders<Row extends object>(rows: readonly Row[]) {
  /** Give every row the provider that it runs against. */
  function rowsFor(provider: ProviderCase) {
    /** Add the provider to one row. */
    function withProvider(row: Row) {
      return {
        ...row,
        provider,
      };
    }

    return rows.map(withProvider);
  }

  return providers.flatMap(rowsFor);
}

/** Turn a scenario into a test body with fresh servers that close when it ends. */
function onServers<E>(scenario: (servers: Servers) => Effect.Effect<void, E>) {
  /** Open the servers for this run only. */
  return function run() {
    return Effect.scoped(Effect.flatMap(repositoryServers(), scenario));
  };
}

/** Grant one actor of one project the read of one repository. */
function grantedFacts(alias: string) {
  const context = {
    actorId,
    projectId,
    stageId: stage,
    environment: "preview",
  };

  return {
    ...context,
    resource: {
      projectId,
      target: alias,
    },
    action: "repository.read",
    lineage: [
      {
        ...context,
        target: alias,
        role: "reviewer",
      },
    ],
    tools: ["repository.read"],
  };
}

/** Identify the caller who holds a grant for one repository. */
function callerOf(alias: string) {
  return {
    actorId,
    projectId,
    facts: Effect.succeed(grantedFacts(alias)),
  };
}

/** Ask for the facts of one object, naming a workflow only if a rule names one. */
function factsRequest(alias: string, object: string, workflow?: string) {
  const request = {
    caller: callerOf(alias),
    stage,
    alias,
    object,
  };

  return workflow === undefined
    ? request
    : {
        ...request,
        workflow,
      };
}

/** Describe an open issue of another account. */
function openIssue(body: ShownIssue["body"] = `Body ${textMarker}`): ShownIssue {
  return {
    state: "open",
    authorId: otherAccount,
    body,
  };
}

/** Describe an open change whose commits are in the target repository. */
function openChange({ repositoryId }: ProviderCase): ShownChange {
  return {
    state: "open",
    authorId: otherAccount,
    sourceId: repositoryId,
  };
}

/** Describe a successful first attempt of the named workflow at the head. */
function successfulRun({ workflow }: ProviderCase, id = 5001): ShownRun {
  return {
    id,
    workflow,
    sha: head,
    attempt: 1,
    status: completedStatus(workflow),
    conclusion: "success",
  };
}

/** Name the word of a successful run, which only GitHub splits into progress and conclusion. */
function completedStatus(workflow: string) {
  return workflow === gitHubCase.workflow ? "completed" : "success";
}

/** Expect the facts of the successful run. */
function successfulFacts({ workflow }: ProviderCase, runId = "5001") {
  return {
    workflow,
    runId,
    sha: head,
    attempt: 1,
    progress: "completed",
    conclusion: "success",
  };
}

/** Expect the facts of the open change without the listed runs. */
function changeFacts({ repositoryId }: ProviderCase, runs: readonly object[] = []) {
  return {
    _tag: "change",
    repositoryId: String(repositoryId),
    number: sampleNumber,
    authorId: String(otherAccount),
    state: "open",
    head,
    sourceRepositoryId: String(repositoryId),
    runs,
  };
}

/** Serve sound answers for the issue, the change and its runs. */
function serveSound(servers: Servers, provider: ProviderCase) {
  const server = provider.serverOf(servers);

  server.answer(provider.issueRoute, success(provider.issueBody(server, openIssue())));

  server.answer(provider.changeRoute, success(provider.changeBody(openChange(provider))));

  server.answer(provider.runsRoute(head), provider.runsAnswer([successfulRun(provider)]));
}

/** Write the request target that a server receives for a route. */
function targetOf({ apiRoot }: LoopbackServer, route: string) {
  const { pathname, search } = new URL(apiRoot + route);

  return pathname + search;
}

/** Name the method and the target of a received request. */
function lineOf({ method, path }: ReceivedRequest) {
  return `${method} ${path}`;
}

/** Name the author of a row apart from the identities of a provider. */
type Author =
  /** The account of the session wrote the object. */
  | "session"
  /** Another account wrote it. */
  | "other"
  /** The account was deleted. */
  | "deleted";

/** Find the account number of an author. */
function authorNumber({ account }: ProviderCase, author: Author) {
  if (author === "deleted") {
    return null;
  }

  return author === "session" ? account : otherAccount;
}

/** Find the text of an account, as facts report it. */
function authorFact(provider: ProviderCase, author: Author) {
  const number = authorNumber(provider, author);

  return number === null ? null : String(number);
}

const marked = markBody(`Keep the color ${textMarker}`, "OPERATION-1");

const issueRows: readonly {
  /** Name the row. */
  readonly title: string;

  /** Supply the state that the host shows. */
  readonly state: ShownIssue["state"];

  /** Supply the author. */
  readonly author: Author;

  /** Supply the description. */
  readonly body: ShownIssue["body"];

  /** Expect this answer to the question of who wrote the issue. */
  readonly own: boolean;
}[] = [
  {
    title: "open, another account",
    state: "open",
    author: "other",
    body: `Body ${textMarker}`,
    own: false,
  },
  {
    title: "closed, another account",
    state: "closed",
    author: "other",
    body: `Body ${textMarker}`,
    own: false,
  },
  {
    title: "session account with the marker",
    state: "open",
    author: "session",
    body: marked,
    own: true,
  },
  {
    title: "session account without a marker",
    state: "open",
    author: "session",
    body: `Body ${textMarker}`,
    own: false,
  },
  {
    title: "another account with the marker",
    state: "open",
    author: "other",
    body: marked,
    own: false,
  },
  {
    title: "session account with a marker in the middle",
    state: "open",
    author: "session",
    body: `${marked}\n\nMore text`,
    own: false,
  },
  {
    title: "session account without a description",
    state: "open",
    author: "session",
    body: null,
    own: false,
  },
  {
    title: "deleted author with the marker",
    state: "closed",
    author: "deleted",
    body: marked,
    own: false,
  },
];

it.live.each(onBothProviders(issueRows))(
  "$provider.name issue: $title",
  /** Compare the whole facts of one issue. */
  function checkIssue({ provider, state, author, body, own }) {
    return onServers(
      Effect.fn(
        /** Serve the issue and read it once. */
        function* readIssue(servers) {
          const server = provider.serverOf(servers);

          const shown = {
            state,
            authorId: authorNumber(provider, author),
            body,
          };

          server.answer(provider.issueRoute, success(provider.issueBody(server, shown)));

          const facts = yield* readFacts(servers.host(), factsRequest(provider.alias, issueObject));

          expect(facts).toStrictEqual({
            _tag: "issue",
            repositoryId: String(provider.repositoryId),
            number: sampleNumber,
            authorId: authorFact(provider, author),
            state,
            own,
          });
        },
      ),
    )();
  },
);

/** Name where the commits of a change are. */
type Source =
  /** They are in the target repository. */
  | "same"
  /** They are in a fork. */
  | "fork"
  /** Their repository was deleted. */
  | "deleted";

/** Find the repository number of a source. */
function sourceNumber({ repositoryId, forkId }: ProviderCase, source: Source) {
  if (source === "deleted") {
    return null;
  }

  return source === "same" ? repositoryId : forkId;
}

/** Find the text of a source repository, as facts report it. */
function sourceFact(provider: ProviderCase, source: Source) {
  const number = sourceNumber(provider, source);

  return number === null ? null : String(number);
}

/** Detect a request for workflow runs of either provider. */
function asksForRuns({ path }: ReceivedRequest) {
  return path.includes("/actions/runs") || path.includes("/pipelines");
}

const changeRows: readonly {
  /** Name the row. */
  readonly title: string;

  /** Supply the state that the host shows. */
  readonly state: ShownChange["state"];

  /** Supply the author. */
  readonly author: Author;

  /** Supply the place of the commits. */
  readonly source: Source;
}[] = [
  {
    title: "open",
    state: "open",
    author: "other",
    source: "same",
  },
  {
    title: "closed",
    state: "closed",
    author: "other",
    source: "same",
  },
  {
    title: "merged",
    state: "merged",
    author: "session",
    source: "same",
  },
  {
    title: "from a fork",
    state: "open",
    author: "other",
    source: "fork",
  },
  {
    title: "from a deleted source",
    state: "open",
    author: "other",
    source: "deleted",
  },
  {
    title: "of a deleted author",
    state: "open",
    author: "deleted",
    source: "same",
  },
];

it.live.each(onBothProviders(changeRows))(
  "$provider.name change without a workflow: $title",
  /** Compare the whole facts of one change and require that no runs were requested. */
  function checkChange({ provider, state, author, source }) {
    return onServers(
      Effect.fn(
        /** Serve the change and read it once. */
        function* readChange(servers) {
          const server = provider.serverOf(servers);

          const shown = {
            state,
            authorId: authorNumber(provider, author),
            sourceId: sourceNumber(provider, source),
          };

          server.answer(provider.changeRoute, success(provider.changeBody(shown)));

          const facts = yield* readFacts(
            servers.host(),
            factsRequest(provider.alias, changeObject),
          );

          expect(facts).toStrictEqual({
            ...changeFacts(provider),
            state,
            authorId: authorFact(provider, author),
            sourceRepositoryId: sourceFact(provider, source),
          });

          expect(server.requests().filter(asksForRuns)).toEqual([]);
        },
      ),
    )();
  },
);

/** Read the change together with the runs of the named workflow. */
function readWithRuns(servers: Servers, provider: ProviderCase) {
  return readFacts(servers.host(), factsRequest(provider.alias, changeObject, provider.workflow));
}

it.live.each(providers)(
  "$name runs: return only the named workflow at the head",
  /** The list also holds another workflow and another commit, against the filter. */
  function checkRuns(provider) {
    return onServers(
      Effect.fn(
        /** Read the runs and compare the request with the exact route. */
        function* readRuns(servers) {
          serveSound(servers, provider);

          const server = provider.serverOf(servers);

          const listed = [
            {
              ...successfulRun(provider, 5004),
              sha: olderCommit,
            },
            {
              ...successfulRun(provider, 5003),
              workflow: provider.otherWorkflow,
            },
            successfulRun(provider),
          ];

          server.answer(provider.runsRoute(head), provider.runsAnswer(listed));

          const facts = yield* readWithRuns(servers, provider);

          expect(facts).toStrictEqual(changeFacts(provider, [successfulFacts(provider)]));

          expect(server.requests().at(-1)?.path).toBe(targetOf(server, provider.runsRoute(head)));
        },
      ),
    )();
  },
);

it.live(
  "GitHub runs: keep every run of the workflow at the head with its attempt",
  onServers(
    Effect.fn(
      /** Two runs of one workflow are both facts. Their order does not matter. */
      function* readBothRuns(servers) {
        serveSound(servers, gitHubCase);

        const listed = [
          {
            ...successfulRun(gitHubCase),
            attempt: 2,
          },
          successfulRun(gitHubCase, 4000),
        ];

        servers.first.answer(gitHubCase.runsRoute(head), gitHubCase.runsAnswer(listed));

        const facts = yield* readWithRuns(servers, gitHubCase);

        const second = {
          ...successfulFacts(gitHubCase),
          attempt: 2,
        };

        expect(facts).toStrictEqual({
          ...changeFacts(gitHubCase),
          runs: expect.arrayContaining([second, successfulFacts(gitHubCase, "4000")]),
        });

        expect(facts).toHaveProperty("runs.length", 2);
      },
    ),
  ),
);

it.live(
  "GitLab runs: keep only the newest pipeline of the source, whatever its position",
  onServers(
    Effect.fn(
      /** The newest pipeline has the highest ID, and it stands last in the list. */
      function* readNewestPipeline(servers) {
        serveSound(servers, gitLabCase);

        const older = {
          ...successfulRun(gitLabCase, 4000),
          status: "failed",
        };

        const listed = [older, successfulRun(gitLabCase)];

        servers.second.answer(gitLabCase.runsRoute(head), gitLabCase.runsAnswer(listed));

        const facts = yield* readWithRuns(servers, gitLabCase);

        expect(facts).toStrictEqual(changeFacts(gitLabCase, [successfulFacts(gitLabCase)]));
      },
    ),
  ),
);

/** Describe one progress word of a host and what facts report for it. */
type ProgressRow = {
  /** Pick the provider. */
  readonly provider: ProviderCase;

  /** Supply the progress word of the host. */
  readonly status: string;

  /** Supply the conclusion that the host sends beside the word. */
  readonly sent: ShownRun["conclusion"];

  /** Expect this progress. */
  readonly progress:
    /** The attempt waits for its start. */
    | "queued"
    /** The attempt runs. */
    | "running"
    /** The attempt has ended. */
    | "completed";

  /** Expect this conclusion. */
  readonly conclusion: ShownRun["conclusion"];
};

/** Describe a GitHub word of an unfinished run. */
function gitHubWord(status: string, progress: ProgressRow["progress"]): ProgressRow {
  return {
    provider: gitHubCase,
    status,
    sent: null,
    progress,
    conclusion: null,
  };
}

/** Describe a conclusion of a completed GitHub run. */
function gitHubEnd(conclusion: string): ProgressRow {
  return {
    provider: gitHubCase,
    status: "completed",
    sent: conclusion,
    progress: "completed",
    conclusion,
  };
}

/** Describe a GitLab word of an unfinished pipeline. */
function gitLabWord(status: string, progress: ProgressRow["progress"]): ProgressRow {
  return {
    provider: gitLabCase,
    status,
    sent: null,
    progress,
    conclusion: null,
  };
}

/** Describe a GitLab word that ends a pipeline and is its conclusion. */
function gitLabEnd(status: string): ProgressRow {
  return {
    provider: gitLabCase,
    status,
    sent: null,
    progress: "completed",
    conclusion: status,
  };
}

const progressRows: readonly ProgressRow[] = [
  gitHubWord("queued", "queued"),
  gitHubWord("waiting", "queued"),
  gitHubWord("pending", "queued"),
  gitHubWord("requested", "queued"),
  gitHubWord("in_progress", "running"),
  gitHubEnd("success"),
  gitHubEnd("failure"),
  gitLabWord("created", "queued"),
  gitLabWord("waiting_for_resource", "queued"),
  gitLabWord("preparing", "queued"),
  gitLabWord("waiting_for_callback", "queued"),
  gitLabWord("pending", "queued"),
  gitLabWord("scheduled", "queued"),
  gitLabWord("manual", "queued"),
  gitLabWord("running", "running"),
  gitLabWord("canceling", "running"),
  gitLabEnd("success"),
  gitLabEnd("failed"),
  gitLabEnd("canceled"),
  gitLabEnd("skipped"),
];

it.live.each(progressRows)(
  "$provider.name progress: $status gives $progress and $conclusion",
  /** Compare the whole facts of one run. */
  function checkProgress({ provider, status, sent, progress, conclusion }) {
    return onServers(
      Effect.fn(
        /** Serve one run with this word. */
        function* readProgress(servers) {
          serveSound(servers, provider);

          const run = {
            ...successfulRun(provider),
            status,
            conclusion: sent,
          };

          provider.serverOf(servers).answer(provider.runsRoute(head), provider.runsAnswer([run]));

          const facts = yield* readWithRuns(servers, provider);

          const expected = {
            ...successfulFacts(provider),
            progress,
            conclusion,
          };

          expect(facts).toStrictEqual(changeFacts(provider, [expected]));
        },
      ),
    )();
  },
);

/** Name the answer that a row damages. */
type Subject =
  /** The answer of the issue. */
  | "issue"
  /** The answer of the change. */
  | "change"
  /** The list of runs. */
  | "runs";

/** Name the route of one answer. */
function routeOf({ issueRoute, changeRoute, runsRoute }: ProviderCase, subject: Subject) {
  const subjectRoutes = {
    issue: issueRoute,
    change: changeRoute,
    runs: runsRoute(head),
  };

  return subjectRoutes[subject];
}

/** Ask for the facts that need the answer of one subject. */
function subjectRequest(provider: ProviderCase, subject: Subject) {
  if (subject === "issue") {
    return factsRequest(provider.alias, issueObject);
  }

  const workflow = subject === "runs" ? provider.workflow : undefined;

  return factsRequest(provider.alias, changeObject, workflow);
}

/** Describe one damaged answer and the category of its refusal. */
type RefusalRow = {
  /** Name the fault. */
  readonly title: string;

  /** Pick the provider. */
  readonly provider: ProviderCase;

  /** Pick the damaged answer. */
  readonly subject: Subject;

  /** Write the damaged answer. */
  readonly faulty: (server: LoopbackServer) => Answer;

  /** Expect this category. */
  readonly reason:
    /** The answer lacks the documented form. */
    | "InvalidReport"
    /** The host hides the object. */
    | "Refused";
};

/** Answer a route as for an object that does not exist. */
function missingObject(): Answer {
  return {
    status: 404,
    headers: {},
    body: {
      message: "Not Found",
    },
  };
}

/** List the faults of the issue answer that both providers share. */
function issueFaults(provider: ProviderCase): readonly RefusalRow[] {
  /** Replace some fields of the sound issue. */
  function changed(title: string, fields: (server: LoopbackServer) => Body): RefusalRow {
    return {
      title,
      provider,
      subject: "issue",

      /** Write the sound issue with the replaced fields. */
      faulty(server) {
        return success({
          ...provider.issueBody(server, openIssue()),
          ...fields(server),
        });
      },
      reason: "InvalidReport",
    };
  }

  /** Name another number. */
  function otherNumber() {
    return {
      [provider.numberField]: sampleNumber + 1,
    };
  }

  /** Name a state that no reader knows. */
  function unknownState() {
    return {
      state: "reopened",
    };
  }

  /** Remove the state. JSON leaves out an undefined field. */
  function missingState() {
    return {
      state: undefined,
    };
  }

  return [
    changed("another issue number", otherNumber),
    changed("an issue of another repository", provider.foreignIssue),
    changed("an unknown issue state", unknownState),
    changed("an issue without a state", missingState),
    {
      title: "a missing issue",
      provider,
      subject: "issue",
      faulty: missingObject,
      reason: "Refused",
    },
  ];
}

/** List the faults of the change answer that both providers share. */
function changeAnswerFaults(provider: ProviderCase): readonly RefusalRow[] {
  /** Replace some fields of the sound change. */
  function changed(title: string, fields: Body): RefusalRow {
    return {
      title,
      provider,
      subject: "change",

      /** Write the sound change with the replaced fields. */
      faulty() {
        return success({
          ...provider.changeBody(openChange(provider)),
          ...fields,
        });
      },
      reason: "InvalidReport",
    };
  }

  return [
    changed("another change number", {
      [provider.numberField]: sampleNumber + 1,
    }),
    changed("a change of another repository", provider.foreignChange),
    changed("an unknown change state", {
      state: provider.unknownChangeState,
    }),
    changed("a change without a head", provider.headless),
    {
      title: "a missing change",
      provider,
      subject: "change",
      faulty: missingObject,
      reason: "Refused",
    },
  ];
}

/** List the faults of the list of runs that both providers share. */
function runsFaults(provider: ProviderCase): readonly RefusalRow[] {
  /** Damage the list that holds these runs. */
  function listed(title: string, faulty: () => Answer): RefusalRow {
    return {
      title,
      provider,
      subject: "runs",
      faulty,
      reason: "InvalidReport",
    };
  }

  /** List a run with a word that no table knows. */
  function unknownWord() {
    return provider.runsAnswer([
      {
        ...successfulRun(provider),
        status: "paused",
        conclusion: null,
      },
    ]);
  }

  /** List a run whose progress is missing. */
  function missingWord() {
    return provider.runsAnswer([
      {
        ...successfulRun(provider),
        status: undefined,
      },
    ]);
  }

  /** List one more page of runs than one request reads. */
  function secondPage() {
    return provider.partialRunsAnswer([successfulRun(provider)]);
  }

  /** List one attempt twice with different results. */
  function contradiction() {
    const failed = {
      ...successfulRun(provider),
      status: provider === gitHubCase ? "completed" : "failed",
      conclusion: "failure",
    };

    return provider.runsAnswer([successfulRun(provider), failed]);
  }

  return [
    listed("an unknown progress word", unknownWord),
    listed("a run without a progress word", missingWord),
    listed("more runs than one page", secondPage),
    listed("one attempt with two results", contradiction),
    {
      title: "a missing list of runs",
      provider,
      subject: "runs",
      faulty: missingObject,
      reason: "Refused",
    },
  ];
}

/** List every shared fault of one provider. */
function faultsOf(provider: ProviderCase) {
  return [...issueFaults(provider), ...changeAnswerFaults(provider), ...runsFaults(provider)];
}

/** Serve an issue route that answers with a pull request, as GitHub does for its number. */
function pullAsIssue(server: LoopbackServer): Answer {
  return success({
    ...gitHubCase.issueBody(server, openIssue()),
    pull_request: {
      url: server.apiRoot + gitHubCase.changeRoute,
    },
  });
}

const refusalRows: readonly RefusalRow[] = [
  ...providers.flatMap(faultsOf),
  {
    title: "a pull request under the issue number",
    provider: gitHubCase,
    subject: "issue",
    faulty: pullAsIssue,
    reason: "InvalidReport",
  },
];

/** Require a typed refusal with the given fields. */
function refused<A, E>(reading: Effect.Effect<A, E>, expected: object) {
  /** Compare the outcome with the expected refusal. */
  function compare(outcome: unknown) {
    expect(outcome).toMatchObject({
      _tag: "Failure",
      failure: expected,
    });
  }

  return Effect.map(Effect.result(reading), compare);
}

it.live.each(refusalRows)(
  "$provider.name refusal: $title",
  /** The sound answer is accepted, and the damaged one is refused. */
  function checkRefusal({ provider, subject, faulty, reason }) {
    return onServers(
      Effect.fn(
        /** Read before and after the answer is damaged. */
        function* readDamaged(servers) {
          serveSound(servers, provider);

          const server = provider.serverOf(servers);

          const request = subjectRequest(provider, subject);

          yield* readFacts(servers.host(), request);

          server.answer(routeOf(provider, subject), faulty(server));

          yield* refused(readFacts(servers.host(), request), {
            _tag: "RepositoryFailure",
            reason,
          });
        },
      ),
    )();
  },
);

/** Hold a grant that a test can withdraw. */
function revocableGrant(alias: string) {
  let granted = true;

  /** Read the current grant. */
  function currentFacts() {
    return granted
      ? Effect.succeed(grantedFacts(alias))
      : Effect.fail(
          new AccessDenied({
            reason: "grant",
          }),
        );
  }

  /** Withdraw the grant for every later check. */
  function revoke() {
    granted = false;
  }

  return {
    caller: {
      actorId,
      projectId,
      facts: Effect.suspend(currentFacts),
    },
    revoke,
  };
}

const subjects: readonly Subject[] = ["issue", "change", "runs"];

/** Name the row of one subject. */
function subjectRow(subject: Subject) {
  return {
    subject,
  };
}

it.live.each(onBothProviders(subjects.map(subjectRow)))(
  "$provider.name access: send nothing after a revoked grant, reading $subject",
  /** The grant ends before the read. */
  function checkRevoked({ provider, subject }) {
    return onServers(
      Effect.fn(
        /** Revoke first and read once. */
        function* readRevoked(servers) {
          serveSound(servers, provider);

          const grant = revocableGrant(provider.alias);

          grant.revoke();

          const request = {
            ...subjectRequest(provider, subject),
            caller: grant.caller,
          };

          yield* refused(readFacts(servers.host(), request), {
            _tag: "AccessDenied",
          });

          expect(provider.serverOf(servers).requests()).toEqual([]);
        },
      ),
    )();
  },
);

it.live.each(onBothProviders(subjects.map(subjectRow)))(
  "$provider.name access: withhold the facts after a revocation during the $subject answer",
  /** The grant ends while the host answers. */
  function checkWithheld({ provider, subject }) {
    return onServers(
      Effect.fn(
        /** Revoke from inside the answer of the host. */
        function* readWhileRevoking(servers) {
          serveSound(servers, provider);

          const server = provider.serverOf(servers);

          const grant = revocableGrant(provider.alias);

          const sound = {
            issue: success(provider.issueBody(server, openIssue())),
            change: success(provider.changeBody(openChange(provider))),
            runs: provider.runsAnswer([successfulRun(provider)]),
          }[subject];

          /** Withdraw the grant and then answer as usual. */
          function revokeAndAnswer() {
            grant.revoke();

            return sound;
          }

          server.answerWith(routeOf(provider, subject), revokeAndAnswer);

          const request = {
            ...subjectRequest(provider, subject),
            caller: grant.caller,
          };

          yield* refused(readFacts(servers.host(), request), {
            _tag: "AccessDenied",
          });

          expect(server.requests().at(-1)?.path).toBe(targetOf(server, routeOf(provider, subject)));
        },
      ),
    )();
  },
);

it.live(
  "access: refuse an unknown alias before any secret is read",
  onServers(
    Effect.fn(
      /** The alias has a grant, but no directory entry. */
      function* readUnknownAlias(servers) {
        const request = factsRequest("widgets-unknown", issueObject);

        yield* refused(readFacts(servers.host(), request), {
          _tag: "ReferenceRejected",
        });

        expect(servers.secretReads()).toBe(0);

        expect([servers.first.requests(), servers.second.requests()]).toEqual([[], []]);
      },
    ),
  ),
);

/** Ask for the verification alone, to know which requests precede a read. */
function verificationOf({ alias }: ProviderCase) {
  return {
    ...callerOf(alias),
    stage,
    reference: {
      kind: "alias" as const,
      alias,
    },
    required: [],
    optional: [],
  };
}

/** Require that a read costs the verification and then exactly these routes, all of them GET. */
const expectRequests = Effect.fn(
  /** Learn the requests of a bare verification first. */
  function* compareRequests(
    servers: Servers,
    provider: ProviderCase,
    workflow: string | undefined,
    object: string,
    readRoutes: readonly string[],
  ) {
    const server = provider.serverOf(servers);

    yield* lookupRepository(servers.host(), verificationOf(provider));

    const verification = server.requests().map(lineOf);

    yield* readFacts(servers.host(), factsRequest(provider.alias, object, workflow));

    /** Write the line of one read route. */
    function readLine(route: string) {
      return `GET ${targetOf(server, route)}`;
    }

    const later = server.requests().slice(verification.length).map(lineOf);

    expect(later).toEqual([...verification, ...readRoutes.map(readLine)]);

    expect(server.requests().map(methodOf)).toEqual(server.requests().map(readMethod));

    expect([provider.otherOf(servers).requests(), servers.unapproved.requests()]).toEqual([[], []]);
  },
);

/** Name the method of a received request. */
function methodOf({ method }: ReceivedRequest) {
  return method;
}

/** Expect the only method that reads. */
function readMethod() {
  return "GET";
}

it.live.each(providers)(
  "$name requests: an issue costs the verification and one GET",
  /** Count the requests of an issue read. */
  function checkIssueRequests(provider) {
    return onServers(
      Effect.fn(
        /** Serve a sound issue and read it. */
        function* countIssue(servers) {
          serveSound(servers, provider);

          yield* expectRequests(servers, provider, undefined, issueObject, [provider.issueRoute]);
        },
      ),
    )();
  },
);

it.live.each(providers)(
  "$name requests: a change and its runs cost the verification and two GET",
  /** Count the requests of a change read with a workflow. */
  function checkChangeRequests(provider) {
    return onServers(
      Effect.fn(
        /** Serve a sound change and read it with its runs. */
        function* countChange(servers) {
          serveSound(servers, provider);

          yield* expectRequests(servers, provider, provider.workflow, changeObject, [
            provider.changeRoute,
            provider.runsRoute(head),
          ]);
        },
      ),
    )();
  },
);

/** Write everything that a value holds, including hidden fields. */
function everythingIn(value: unknown) {
  return inspect(value, {
    depth: Infinity,
  });
}

it.live.each(providers)(
  "$name text: neither facts nor a refusal repeat a text of the host",
  /** Every title, description, login and branch of the answers holds the marker word. */
  function checkText(provider) {
    return onServers(
      Effect.fn(
        /** Read every subject, then refuse answers that hold the word at the fault. */
        function* readTexts(servers) {
          serveSound(servers, provider);

          const server = provider.serverOf(servers);

          const issue = yield* readFacts(servers.host(), subjectRequest(provider, "issue"));

          const change = yield* readFacts(servers.host(), subjectRequest(provider, "runs"));

          expect(everythingIn([issue, change])).not.toContain(textMarker);

          server.answer(
            provider.issueRoute,
            success({
              ...provider.issueBody(server, openIssue()),
              state: textMarker,
            }),
          );

          const word = {
            ...successfulRun(provider),
            status: textMarker,
          };

          server.answer(provider.runsRoute(head), provider.runsAnswer([word]));

          const refusals = yield* Effect.all([
            Effect.flip(readFacts(servers.host(), subjectRequest(provider, "issue"))),
            Effect.flip(readFacts(servers.host(), subjectRequest(provider, "runs"))),
          ]);

          expect(everythingIn(refusals)).not.toContain(textMarker);
        },
      ),
    )();
  },
);
