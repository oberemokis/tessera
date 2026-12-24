import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit, Result, Scope } from "effect";
import { SqlClient } from "effect/sql";
import { beforeEach, expect, onTestFinished, test } from "vitest";
import { HostDenied, type HostIntent } from "./core/host-operation.ts";
import type {
  Directory,
  RepositoryBinding,
  RepositoryInstance,
  RepositoryMapping,
} from "./core/repository.ts";
import { AccessDenied } from "./policies/access.ts";
import type { PublicationReason, RefUpdate } from "./policies/branch-publication.ts";
import { decodeApproval, type Approval } from "./policies/approval.ts";
import { hostInputDigest } from "./policies/host-write.ts";
import { createRegistry } from "./runtime/adapters.ts";
import { github } from "./runtime/github.ts";
import { gitlab } from "./runtime/gitlab.ts";
import {
  lookupRepository,
  type RepositoryCaller,
  type RepositoryHost,
} from "./runtime/repository-host.ts";
import {
  firstSite,
  repositoryServers,
  routes,
  samplePath,
  secondSite,
  success,
} from "./runtime/repository-host-fixture.ts";
import { migrate } from "./state/migrations.ts";
import { decideApproval } from "./state/postgres-approvals.ts";
import { type DatabaseFixture, postgresSuite } from "./state/postgres-fixture.ts";
import { hostOperationStore } from "./state/postgres-host-operations.ts";
import { start } from "./workflows/engineering-fixture.ts";
import { evidence } from "./workspace/delivery-fixture.ts";
import {
  gitServer,
  publicationProject,
  type ServerRequest,
} from "./workspace/publication-fixture.ts";
import type { HostCommand, HostFailure, HostServices } from "./orchestration/host-operation.ts";
import {
  previewPublication,
  publicationPlan,
  publishRevision,
  type PublicationReceipt,
  type PublicationRequest,
  type PublicationServices,
} from "./orchestration/publication.ts";

/** Identify the project of the accepted change. */
const projectId = "PROJECT-journal";

/** Identify the actor who owns every push. */
const owner = "ACTOR-owner";

/** Identify the stage that publishes. */
const stage = "STAGE-publish";

/** Name the Git remote of the project that points at the fork. */
const remote = "fork";

const main = "refs/heads/main";

const feature = "refs/heads/feature";

/** Name the repository that the commit comes from. The fork is the sample repository. */
const upstream = {
  alias: "upstream-a",
  path: ["acme", "upstream"] as const,
  repositoryId: "103",
};

/** Select the wire format of the host that receives the push. */
type Form =
  /** The host answers like GitHub. */
  | "github"
  /** The host answers like GitLab. */
  | "gitlab";

/** Hold the trusted facts that a test changes between and during calls. */
type Facts = {
  /** Name the owner's role for writes. */
  role:
    /** The role may write. */
    | "implementer"
    /** The role may only read. */
    | "reviewer";

  /** List the aliases that the owner may read. */
  readonly readable: Set<string>;
};

/** Create a temporary directory that is removed when the test ends. */
function ownedDirectory() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "publication-host-")));

  /** Remove the directory with everything in it. */
  function remove() {
    rmSync(path, {
      recursive: true,
      force: true,
    });
  }

  onTestFinished(remove);

  return path;
}

/** Start the servers that answer API requests. They close when the test ends. */
function openApiServers() {
  const scope = Effect.runSync(Scope.make());

  /** Close the servers. */
  function close() {
    return Effect.runPromise(Scope.close(scope, Exit.void));
  }

  onTestFinished(close);

  return Effect.runPromise(Scope.provide(repositoryServers(), scope));
}

/** Receive the API servers of one test. */
type ApiServers = Awaited<ReturnType<typeof openApiServers>>;

/** Start a Git server with the fork. It closes when the test ends. */
async function openGitServer() {
  const server = await gitServer();

  onTestFinished(server.close);

  server.create(samplePath.join("/"));

  return server;
}

/** Receive the Git server of one test. */
type GitServer = Awaited<ReturnType<typeof openGitServer>>;

/** Read a configured installation. */
function instanceOf({ instances }: Directory, name: string): RepositoryInstance {
  const instance = instances.get(name);

  if (!instance) {
    throw Error("The directory has no such installation");
  }

  return instance;
}

/** Serve the identity of the upstream repository in both wire formats. */
function serveUpstream({ first }: ApiServers) {
  const { path, repositoryId } = upstream;

  const report = success({
    id: Number(repositoryId),
    full_name: path.join("/"),
    path_with_namespace: path.join("/"),
  });

  first.answer(routes.github.repository(path), report);

  first.answer(routes.gitlab.repository(path), report);
}

/** Answer one repository route of the first API server with an ID, in both wire formats. */
function serveRepository(
  { first }: ApiServers,
  form: Form,
  segments: readonly string[],
  repositoryId: string,
) {
  const report = success({
    id: Number(repositoryId),
    full_name: segments.join("/"),
    path_with_namespace: segments.join("/"),
  });

  first.answer(routes[form].repository(segments), report);
}

/**
 * Build a host whose first installation has its API at one server and its repositories at the Git
 * server. Both accept the same token. The second installation stays as the fixture supplies it.
 */
function hostOn(servers: ApiServers, git: GitServer, form: Form): RepositoryHost {
  const isGithub = form === "github";

  const host = servers.host({
    first: form,
    second: isGithub ? "gitlab" : "github",
  });

  const first = {
    ...instanceOf(host.directory, firstSite.instance),
    webOrigin: git.origin,
  };

  const second = instanceOf(host.directory, secondSite.instance);

  const registry = createRegistry(
    isGithub ? [github(first), gitlab(second)] : [gitlab(first), github(second)],
  );

  servers.rotate(firstSite.instance, git.token);

  serveUpstream(servers);

  return {
    ...host,
    directory: {
      instances: new Map([
        [first.id, first],
        [second.id, second],
      ]),
      mappings: new Map([
        ...host.directory.mappings,
        [
          upstream.alias,
          {
            ...upstream,
            instance: first.id,
            principalId: servers.first.principalId,
          },
        ],
      ]),
    },
    registry: Result.getOrThrow(registry),
  };
}

/** Resolve the owner's read grant for one alias, or deny it once the test removes it. */
function readFacts({ readable }: Facts, alias: string): Effect.Effect<unknown, AccessDenied> {
  if (!readable.has(alias)) {
    return Effect.fail(
      new AccessDenied({
        reason: "grant",
      }),
    );
  }

  const context = {
    actorId: owner,
    projectId,
    stageId: stage,
    environment: "preview",
  };

  return Effect.succeed({
    ...context,
    action: "repository.read",
    resource: {
      projectId,
      target: alias,
    },
    lineage: [
      {
        ...context,
        target: alias,
        role: "reviewer",
      },
    ],
    tools: ["repository.read"],
  });
}

/** Identify the owner as the reader of one alias. The facts are read again at each check. */
function callerOf(facts: Facts, alias: string): RepositoryCaller {
  /** Read the facts of this moment. */
  function resolve() {
    return readFacts(facts, alias);
  }

  return {
    actorId: owner,
    projectId,
    facts: Effect.suspend(resolve),
  };
}

/** Build the read check of the owner from the facts and the present directory. */
function readAccess(facts: Facts): HostServices["read"] {
  /** Report the repository behind the alias, or deny the read. */
  function read({ alias, apiRoot, repositoryId }: RepositoryBinding) {
    return Effect.as(callerOf(facts, alias).facts, {
      actorId: owner,
      projectId,
      repository: {
        apiRoot,
        repositoryId,
      },
    });
  }

  return read;
}

/** Resolve approval facts that match the terms. */
function approvalFacts(
  scope: Approval["scope"],
  callerRole:
    /** The actor of the approval asks. */
    | "operator"
    /** The assigned approver answers. */
    | "approver",
  role: Facts["role"] = "implementer",
) {
  const context = {
    actorId: scope.actorId,
    projectId: scope.projectId,
    stageId: scope.stageId,
    environment: scope.environment,
  };

  return {
    caller: {
      actorId: callerRole === "operator" ? scope.actorId : scope.approverId,
      projectId: scope.projectId,
      role: callerRole,
    },
    live: scope,
    access: {
      ...context,
      action: scope.action,
      resource: {
        projectId: scope.projectId,
        target: scope.target,
      },
      lineage: [
        {
          ...context,
          target: scope.target,
          role,
        },
      ],
      tools: [scope.action],
    },
  };
}

/** Decode the terms that cover one planned push. */
function scopeFor(intent: HostIntent): Approval["scope"] {
  const { scope } = Effect.runSync(
    decodeApproval({
      event: "request",
      scope: {
        projectId: intent.projectId,
        requestId: intent.requestId,
        approvalId: intent.requestId.replace("REQUEST", "APPROVAL"),
        actorId: intent.actorId,
        approverId: "ACTOR-lead",
        action: "repository.write",
        stageId: stage,
        environment: "preview",
        target: intent.destination.alias,
        candidate: intent.candidate,
        policy: "policy-1",
        inputDigest: hostInputDigest(intent),
        expiresAt: Date.UTC(2099, 0, 1),
      },
    }),
  );

  return scope;
}

/** Verify one alias at its host and receive the record that a caller saves. */
function savedBinding(host: RepositoryHost, facts: Facts, alias: string) {
  return Effect.runPromise(
    lookupRepository(host, {
      ...callerOf(facts, alias),
      stage,
      reference: {
        kind: "alias",
        alias,
      },
      required: [],
      optional: [],
    }),
  );
}

/**
 * Prepare a project with an accepted commit, an upstream repository and its fork. The branch
 * `main` of the fork is at the base of the change, and the Git remote pushes to the fork.
 */
async function openWorld(form: Form = "github") {
  const [servers, git, project] = await Promise.all([
    openApiServers(),
    openGitServer(),
    publicationProject(ownedDirectory()),
  ]);

  const path = samplePath.join("/");

  const address = `${git.origin}/${path}.git`;

  git.seed(path, project.project.root, project.base, main);

  project.addRemote(remote, address, []);

  const host = hostOn(servers, git, form);

  const facts: Facts = {
    role: "implementer",
    readable: new Set([firstSite.alias, upstream.alias]),
  };

  return {
    servers,
    git,
    project,
    path,
    address,
    host,
    facts,
    source: await savedBinding(host, facts, upstream.alias),
    destination: await savedBinding(host, facts, firstSite.alias),
  };
}

/** Receive the servers, the project and the facts of one test. */
type World = Awaited<ReturnType<typeof openWorld>>;

/** Ask for the accepted commit on a new branch of the fork, with some fields replaced. */
function requestFor(
  { project, source, destination }: World,
  changes: Partial<PublicationRequest> = {},
): PublicationRequest {
  return {
    projectId,
    actorId: owner,
    requestId: "REQUEST-publish",
    runId: "RUN-a",
    project: project.project,
    remote,
    source,
    destination,
    update: {
      ref: feature,
      expected: null,
      revision: project.revision,
    },
    engineering: evidence(project.base, project.revision),
    ...changes,
  };
}

/** Identify a consumed approval. */
type Authority = Pick<
  HostCommand,
  /** Supply the terms. */
  | "scope"
  /** Supply the operation ID that the approval created. */
  | "grant"
>;

/** Supply the real store and the facts of the world, with some services replaced. */
function servicesFor(
  { host, facts }: World,
  { scope }: Authority,
  changes: Partial<PublicationServices> = {},
): PublicationServices {
  /** Read the owner's present role. */
  function resolveWrite() {
    return approvalFacts(scope, "operator", facts.role);
  }

  /** Identify the owner as the reader of a saved repository. */
  function caller({ alias }: RepositoryBinding) {
    return callerOf(facts, alias);
  }

  return {
    store: hostOperationStore,
    write: Effect.sync(resolveWrite),
    read: readAccess(facts),
    host,
    caller,
    routes: new Set([firstSite.instance]),
    ...changes,
  };
}

/** Receive the end of one call as a comparable value. */
type Answer =
  /** The call returns a receipt. */
  | PublicationReceipt
  /** The call is denied. */
  | {
      /** Name the reason of the denial. */
      readonly denied: HostDenied["reason"];
    }
  /** The call fails for another expected reason. */
  | {
      /** Supply the failure as the caller receives it. */
      readonly failed: Exclude<HostFailure, HostDenied>;
    };

/** Turn the result of a call into an answer. */
function answerOf(result: Result.Result<PublicationReceipt, HostFailure>): Answer {
  if (Result.isSuccess(result)) {
    return result.success;
  }

  if (result.failure instanceof HostDenied) {
    return {
      denied: result.failure.reason,
    };
  }

  return {
    failed: result.failure,
  };
}

/** Require an exact value. */
function expectEqual(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Require the listed fields of a value. */
function expectFields(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** Describe what every receipt of one update reports, whatever its result is. */
function factsOf({ source, destination }: World, { ref, expected, revision }: RefUpdate) {
  return {
    source: {
      apiRoot: source.apiRoot,
      repositoryId: upstream.repositoryId,
    },
    destination: {
      apiRoot: destination.apiRoot,
      repositoryId: "101",
    },
    ref,
    expected,
    revision,
  };
}

/** Describe the complete receipt of a push that moved the branch. */
function publishedReceipt(world: World, update: RefUpdate, operationId: string) {
  return {
    result: "published",
    operationId,
    ...factsOf(world, update),
    observed: {
      tip: update.revision,
      state: "matches",
    },
    attribution: "operation",
  };
}

/** Name the wire formats that receive a push. */
const forms: readonly {
  /** Select the wire format. */
  readonly form: Form;
}[] = [
  {
    form: "github",
  },
  {
    form: "gitlab",
  },
];

/** Describe how one refused publication differs from the accepted one. */
type Arrangement = {
  /** Replace fields of the request before it is approved. */
  readonly changes?: Partial<PublicationRequest>;

  /** Replace services of the call. */
  readonly services?: Partial<PublicationServices>;

  /** Change the fork between the approval and the call. */
  readonly afterApproval?: () => void;
};

/** Describe one cause that stops a publication before anything is sent. */
type RefusalCase = {
  /** Name the cause in the title. */
  readonly cause: string;

  /** Name the reported reason. */
  readonly reason: PublicationReason;

  /** Introduce the cause. */
  readonly arrange: (world: World) => Arrangement;
};

/** Add a Git remote with these push addresses and ask for a publication through it. */
function throughRemote({ project, address }: World, pushed: readonly string[]): Arrangement {
  project.addRemote("other-remote", address, pushed);

  return {
    changes: {
      remote: "other-remote",
    },
  };
}

/** Ask for a fast-forward of the branch from one commit to another. */
function forwardChanges(world: World, expected: string, revision: string) {
  return {
    update: {
      ref: feature,
      expected,
      revision,
    },
    engineering: evidence(world.project.base, revision),
  };
}

/** Name the address of the upstream repository at the Git server. */
function upstreamAddress({ git }: World) {
  return `${git.origin}/${upstream.path.join("/")}.git`;
}

const refusalCases: readonly RefusalCase[] = [
  {
    cause: "a Git remote that does not exist",
    reason: "remote",
    /** Name an unknown remote. */
    arrange: () => ({
      changes: {
        remote: "nowhere",
      },
    }),
  },
  {
    cause: "a Git remote with two push addresses",
    reason: "multiple",
    /** Push to the fork and to the upstream repository. */
    arrange: (world) => throughRemote(world, [world.address, upstreamAddress(world)]),
  },
  {
    cause: "a Git remote that pushes to the upstream repository",
    reason: "destination",
    /** Push to the upstream repository alone. */
    arrange: (world) => throughRemote(world, [upstreamAddress(world)]),
  },
  {
    cause: "a Git remote that pushes to an unknown SSH host",
    reason: "destination",
    /** Keep the path of the fork and name another host. */
    arrange: (world) => throughRemote(world, [`git@unknown.ssh.test:${world.path}.git`]),
  },
  {
    cause: "an existing branch where none is expected",
    reason: "stale",
    /** Create the branch before the call. */
    arrange({ git, path, project }) {
      git.seed(path, project.project.root, project.base, feature);

      return {};
    },
  },
  {
    cause: "a branch that moved after the approval",
    reason: "stale",
    /** Approve against the base, then move the branch. */
    arrange(world) {
      const { git, path, project } = world;

      git.seed(path, project.project.root, project.base, feature);

      return {
        changes: forwardChanges(world, project.base, project.revision),
        /** Move the branch to the competing commit. */
        afterApproval() {
          git.seed(path, project.project.root, project.other, feature);
        },
      };
    },
  },
  {
    cause: "an accepted commit that the project lacks",
    reason: "missing",
    /** Accept an ID without an object. */
    arrange({ project }) {
      const revision = "1".repeat(40);

      return {
        changes: {
          update: {
            ref: feature,
            expected: null,
            revision,
          },
          engineering: evidence(project.base, revision),
        },
      };
    },
  },
  {
    cause: "a tip that is no ancestor of the commit",
    reason: "divergent",
    /** Put the competing commit on the branch and expect it. */
    arrange(world) {
      const { git, path, project } = world;

      git.seed(path, project.project.root, project.other, feature);

      return {
        changes: forwardChanges(world, project.other, project.revision),
      };
    },
  },
  {
    cause: "a private file that one commit adds and the next one removes",
    reason: "private",
    /** Publish a history that contains the file, although the last tree does not. */
    arrange({ project }) {
      const added = project.commitOn(project.revision, {
        ".env": "SYNTHETIC=1\n",
      });

      const removed = project.commitOn(added, {
        ".env": null,
      });

      return {
        changes: {
          update: {
            ref: feature,
            expected: null,
            revision: removed,
          },
          engineering: evidence(project.base, removed),
        },
      };
    },
  },
  {
    cause: "a base that no branch of the fork contains",
    reason: "base",
    /** Accept a change on top of a commit that the fork never received. */
    arrange({ project }) {
      const child = project.commitOn(project.revision, {
        added: "Synthetic addition\n",
      });

      return {
        changes: {
          update: {
            ref: feature,
            expected: null,
            revision: child,
          },
          engineering: evidence(project.revision, child),
        },
      };
    },
  },
  {
    cause: "a Git server that redirects",
    reason: "unreachable",
    /** Redirect every request. */
    arrange: ({ git }) => ({
      /** Start to redirect after the approval. */
      afterApproval() {
        git.control("redirect");
      },
    }),
  },
];

/** Leave the fork as it is. */
function keepFork() {}

/** Change what the configuration says about the destination, after its record was saved. */
function remapped(world: World, changes: Partial<RepositoryMapping>): World {
  const { directory } = world.host;

  const mapping = directory.mappings.get(firstSite.alias);

  if (!mapping) {
    throw Error("The directory has no such repository");
  }

  const mappings = new Map(directory.mappings).set(firstSite.alias, {
    ...mapping,
    ...changes,
  });

  return {
    ...world,
    host: {
      ...world.host,
      directory: {
        ...directory,
        mappings,
      },
    },
  };
}

/** Describe one change of the configuration between the approval and the call. */
type Reconfiguration = {
  /** Name the change in the title. */
  readonly cause: string;

  /** Replace fields of the configured destination. */
  readonly changes: Partial<RepositoryMapping>;

  /** Receive the end of the call. */
  readonly answer: object;
};

const reconfigurations: readonly Reconfiguration[] = [
  {
    cause: "another path",
    changes: {
      path: ["acme", "moved"],
    },
    answer: {
      denied: "approval",
    },
  },
  {
    cause: "another repository ID",
    changes: {
      repositoryId: "999",
    },
    answer: {
      failed: {
        _tag: "RepositoryFailure",
        reason: "Changed",
      },
    },
  },
];

/** Describe a competing writer that pushes after the refs were read. */
type Competition = {
  /** Name what the competitor does. */
  readonly deed: string;

  /** Say whether the branch exists before the competitor acts. */
  readonly existing: boolean;
};

const competitions: readonly Competition[] = [
  {
    deed: "moves the branch",
    existing: true,
  },
  {
    deed: "creates the branch",
    existing: false,
  },
];

/** Describe the branch that a repeated push meets. */
type Repetition = {
  /** Name the branch before the push in the title. */
  readonly branch: string;

  /** Say whether the branch exists at the base before the push. */
  readonly existing: boolean;
};

const repetitions: readonly Repetition[] = [
  {
    branch: "an existing branch",
    existing: true,
  },
  {
    branch: "an absent branch",
    existing: false,
  },
];

/** Describe what the host says about a push that it applied. */
type HostWords = {
  /** Supply the status line that replaces the one from Git. */
  readonly report: string;
};

const hostWords: readonly HostWords[] = [
  {
    report: `ng ${feature} stale info`,
  },
  {
    report: `ng ${feature} already exists`,
  },
  {
    report: `ok ${feature} up to date`,
  },
];

/** Combine every branch before the push with every status line of the host. */
function reportedPushes() {
  const combined: (Repetition & HostWords)[] = [];

  for (const repetition of repetitions) {
    for (const words of hostWords) {
      combined.push({
        ...repetition,
        ...words,
      });
    }
  }

  return combined;
}

/** Describe a fast-forward of a branch that is protected or open. */
type Protection = {
  /** Name the state of the branch in the title. */
  readonly state: string;

  /** Say whether the host refuses updates of the branch. */
  readonly isProtected: boolean;

  /** Receive the result and, for a refusal, its reason. */
  readonly outcome: object;

  /** Select the commit that the branch has afterwards. */
  readonly tip: (world: World) => string;
};

const protections: readonly Protection[] = [
  {
    state: "a protected",
    isProtected: true,
    outcome: {
      result: "refused",
      reason: "rejected",
      attribution: "none",
    },
    /** Keep the base. */
    tip: ({ project }) => project.base,
  },
  {
    state: "an unprotected",
    isProtected: false,
    outcome: {
      result: "published",
      attribution: "operation",
    },
    /** Receive the accepted commit. */
    tip: ({ project }) => project.revision,
  },
];

/** Detect that the push was opened at the Git server, which the probe of the push does first. */
function hasOpenedPush({ requests }: GitServer) {
  /** Compare the path of one request. */
  function opensPush({ path }: ServerRequest) {
    return path.includes("git-receive-pack");
  }

  return requests().some(opensPush);
}

/** Watch the push grant of the owner and replace its facts once the push was opened. */
function writeAfterProbe(
  { git }: World,
  { scope }: Authority,
  later: PublicationServices["write"],
) {
  let askedAfterProbe = 0;

  /** Answer with the role that may write until the push was opened. */
  function resolve(): PublicationServices["write"] {
    if (!hasOpenedPush(git)) {
      return Effect.succeed(approvalFacts(scope, "operator"));
    }

    askedAfterProbe += 1;

    return later;
  }

  /** Count the checks that ran after the push was opened. */
  function count() {
    return askedAfterProbe;
  }

  return {
    write: Effect.suspend(resolve),
    count,
  };
}

/** Describe one way in which the push grant ends after the probe. */
type EndedGrant = {
  /** Name the change in the title. */
  readonly cause: string;

  /** Supply the answer of the write check after the probe. */
  readonly later: (authority: Authority) => PublicationServices["write"];
};

const endedGrants: readonly EndedGrant[] = [
  {
    cause: "the facts can no longer be resolved",
    /** Deny the facts. */
    later: () =>
      Effect.fail(
        new AccessDenied({
          reason: "grant",
        }),
      ),
  },
  {
    cause: "the role may only read",
    /** Resolve the facts with the reading role. */
    later: ({ scope }) => Effect.succeed(approvalFacts(scope, "operator", "reviewer")),
  },
];

/** Describe the answer of the server to the first push. */
type PushDelivery = {
  /** Name the answer in the title. */
  readonly delivery: string;

  /** Select the mode of the server. */
  readonly mode:
    /** The answer arrives. */
    | "answer"
    /** The answer is lost. */
    | "lose";

  /** Describe the receipt that every call returns. */
  readonly receipt: (world: World, update: RefUpdate, operationId: string) => object;
};

/** Describe the complete receipt of a push whose answer is missing, while the tip matches. */
function unansweredReceipt(world: World, update: RefUpdate) {
  return {
    result: "uncertain",
    ...factsOf(world, update),
    observed: {
      tip: update.revision,
      state: "matches",
    },
    attribution: "none",
  };
}

const deliveries: readonly PushDelivery[] = [
  {
    delivery: "a lost answer",
    mode: "lose",
    receipt: unansweredReceipt,
  },
  {
    delivery: "a complete answer",
    mode: "answer",
    receipt: publishedReceipt,
  },
];

/** Describe what somebody does with the branch after an unanswered push. */
type LaterChange = {
  /** Name the change in the title. */
  readonly change: string;

  /** Change the existing branch, whose old value was the base. */
  readonly apply: (world: World) => void;

  /** Select the tip that the next call observes. */
  readonly tip: (world: World) => string;

  /** Name the comparison of that tip with the update. */
  readonly state:
    /** The branch is back at its old value. */
    | "unchanged"
    /** The branch is somewhere else. */
    | "moved";
};

const laterChanges: readonly LaterChange[] = [
  {
    change: "moves the branch",
    /** Put the competing commit on the branch. */
    apply({ git, path, project }) {
      git.seed(path, project.project.root, project.other, feature);
    },
    /** Observe the competing commit. */
    tip: ({ project }) => project.other,
    state: "moved",
  },
  {
    change: "sets the branch back",
    /** Put the old value on the branch. */
    apply({ git, path, project }) {
      git.move(path, feature, project.base);
    },
    /** Observe the old value. */
    tip: ({ project }) => project.base,
    state: "unchanged",
  },
];

/** Describe an outcome of a push after which the storage is searched for the token. */
type SecretCase = {
  /** Name the outcome in the title. */
  readonly outcome: string;

  /** Introduce the cause of the outcome after the approval. */
  readonly arrange: (world: World) => void;

  /** Name the expected result. */
  readonly result: PublicationReceipt["result"];
};

const secretCases: readonly SecretCase[] = [
  {
    outcome: "a published commit",
    /** Leave the server as it is. */
    arrange: keepFork,
    result: "published",
  },
  {
    outcome: "a lost answer",
    /** Lose the answer to the push. */
    arrange({ git }) {
      git.control("lose");
    },
    result: "uncertain",
  },
  {
    outcome: "a refusal by the host",
    /** Protect the branch. */
    arrange({ git, path }) {
      git.protect(path, feature);
    },
    result: "refused",
  },
];

/** Describe what a preview meets and what it reports. */
type PreviewCase = {
  /** Name the situation in the title. */
  readonly situation: string;

  /** Introduce the situation and replace fields of the request. */
  readonly arrange: (world: World) => Partial<PublicationRequest>;

  /** Select the reported tip. */
  readonly tip: (world: World) =>
    /** The branch is at this commit. */
    | string
    /** The branch does not exist, or it was not read. */
    | null;

  /** Name the reported reason. */
  readonly refusal:
    /** A push would be refused for this reason. */
    | PublicationReason
    /** Every check passes. */
    | null;
};

/** Report no tip. */
function noTip() {
  return null;
}

/** Report the base of the change as the tip. */
function baseTip({ project }: World) {
  return project.base;
}

const previewCases: readonly PreviewCase[] = [
  {
    situation: "an absent branch",
    /** Ask for the branch as it is. */
    arrange: () => ({}),
    tip: noTip,
    refusal: null,
  },
  {
    situation: "an existing branch where none is expected",
    /** Create the branch. */
    arrange({ git, path, project }) {
      git.seed(path, project.project.root, project.base, feature);

      return {};
    },
    tip: baseTip,
    refusal: "stale",
  },
  {
    situation: "an existing branch at the expected commit",
    /** Create the branch and expect its commit. */
    arrange(world) {
      const { git, path, project } = world;

      git.seed(path, project.project.root, project.base, feature);

      return forwardChanges(world, project.base, project.revision);
    },
    tip: baseTip,
    refusal: null,
  },
  {
    situation: "a Git remote that pushes to the upstream repository",
    /** Push to the upstream repository alone. */
    arrange: (world) => throughRemote(world, [upstreamAddress(world)]).changes ?? {},
    tip: noTip,
    refusal: "destination",
  },
  {
    situation: "a Git server that redirects",
    /** Redirect every request. */
    arrange({ git }) {
      git.control("redirect");

      return {};
    },
    tip: noTip,
    refusal: "unreachable",
  },
];

/** Describe a preview that meets another repository at the destination. */
type StrangerPreview = {
  /** Say in the title what happens to the read grant of the source. */
  readonly grant: string;

  /** Say whether that grant ends while the host answers the lookup. */
  readonly isEnding: boolean;

  /** Name the expected failure. */
  readonly failure:
    /** The caller lost the read access. */
    | "AccessDenied"
    /** The host has another repository at the configured path. */
    | "RepositoryDenied";
};

const strangerPreviews: readonly StrangerPreview[] = [
  {
    grant: "ends",
    isEnding: true,
    failure: "AccessDenied",
  },
  {
    grant: "stays",
    isEnding: false,
    failure: "RepositoryDenied",
  },
];

/** Require that a text contains no part of a secret. */
function expectWithout(text: string, secrets: readonly string[]) {
  for (const secret of secrets) {
    expect(text).not.toContain(secret);
  }
}

/** Require a value among the listed ones. */
function expectContaining(observed: readonly unknown[], expected: unknown) {
  expect(observed).toContainEqual(expected);
}

/** Require a failed result. */
function expectFailure(observed: Result.Result<unknown, unknown>) {
  expect(Result.isFailure(observed)).toBe(true);
}

/** Receive the database and test publications against it. */
function testPublications({ database, reconnect }: DatabaseFixture) {
  /** Create the tables of the test. */
  async function prepare() {
    await database().runPromise(migrate);
  }

  beforeEach(prepare);

  /** Ask for an approval of a planned push and consume it. */
  async function approve(world: World, request: PublicationRequest): Promise<Authority> {
    const plan = Result.getOrThrow(publicationPlan(world.host.directory, request));

    const scope = scopeFor(plan.intent);

    /** Decide one event of the approval in its own transaction. */
    function decide(
      event:
        /** Ask for the approval. */
        | "request"
        /** Accept the request. */
        | "approve",
    ) {
      const callerRole = event === "approve" ? "approver" : "operator";

      return database().runPromise(
        decideApproval(
          {
            event,
            scope,
          },
          Effect.succeed(approvalFacts(scope, callerRole)),
        ),
      );
    }

    await decide("request");

    const { operationId } = await decide("approve");

    if (operationId === undefined) {
      throw Error("The approval was not consumed");
    }

    return {
      scope,
      grant: operationId,
    };
  }

  /** Publish under a consumed approval and receive the end of the call as a value. */
  function publish(
    world: World,
    request: PublicationRequest,
    authority: Authority,
    changes: Partial<PublicationServices> = {},
  ) {
    const call = publishRevision(request, authority, servicesFor(world, authority, changes));

    return database().runPromise(Effect.map(Effect.result(call), answerOf));
  }

  /** Read every column of every stored operation. */
  async function storedRows() {
    const sql = await database().runPromise(SqlClient.SqlClient);

    return database().runPromise(sql`select * from tessera_host_operations order by request_id`);
  }

  test.each(forms)(
    "creates an absent branch and fast-forwards it on $form",
    /** Publish twice under two approvals and compare the fork and the project. */
    async function createThenForward({ form }) {
      const world = await openWorld(form);

      const { git, path, project } = world;

      const child = project.commitOn(project.revision, {
        added: "Synthetic addition\n",
      });

      const before = project.snapshot();

      const creation = requestFor(world);

      const created = await approve(world, creation);

      expectEqual(
        await publish(world, creation, created),
        publishedReceipt(world, creation.update, created.grant),
      );

      expectEqual(
        git.refs(path),
        new Map([
          [main, project.base],
          [feature, project.revision],
        ]),
      );

      expectEqual(git.pushes(), 1);

      const forwarding = requestFor(world, {
        requestId: "REQUEST-forward",
        ...forwardChanges(world, project.revision, child),
      });

      const forwarded = await approve(world, forwarding);

      expectEqual(
        await publish(world, forwarding, forwarded),
        publishedReceipt(world, forwarding.update, forwarded.grant),
      );

      expectEqual(
        git.refs(path),
        new Map([
          [main, project.base],
          [feature, child],
        ]),
      );

      expectEqual(git.pushes(), 2);

      expectEqual(project.snapshot(), before);
    },
  );

  test(
    "refuses a commit that nobody accepted without a record and without a request",
    /** Use the authority of the accepted request, which then still publishes. */
    async function refuseUnaccepted() {
      const world = await openWorld();

      const accepted = requestFor(world);

      const authority = await approve(world, accepted);

      const unaccepted = requestFor(world, {
        engineering: start({
          base: world.project.base,
        }),
      });

      expectEqual(await publish(world, unaccepted, authority), {
        result: "refused",
        reason: "unaccepted",
        ...factsOf(world, unaccepted.update),
        observed: "unread",
        attribution: "none",
      });

      expectEqual(await storedRows(), []);

      expectEqual(world.git.requests(), []);

      expectEqual(
        await publish(world, accepted, authority),
        publishedReceipt(world, accepted.update, authority.grant),
      );
    },
  );

  // The creation test above is the control of this table.
  test.each(refusalCases)(
    "sends nothing for $cause",
    /** Approve, introduce the cause and require an untouched fork. */
    async function refuseBeforePush({ arrange, reason }) {
      const world = await openWorld();

      const { changes, services, afterApproval = keepFork } = arrange(world);

      const request = requestFor(world, changes);

      const authority = await approve(world, request);

      afterApproval();

      const before = world.git.refs(world.path);

      expectFields(await publish(world, request, authority, services), {
        result: "refused",
        reason,
        attribution: "none",
      });

      expectEqual(world.git.pushes(), 0);

      expectEqual(world.git.refs(world.path), before);

      expectFields(await storedRows(), [
        {
          state: "absent",
        },
      ]);
    },
  );

  test.each(reconfigurations)(
    "sends nothing when the alias has $cause after the approval",
    /** The changed configuration ends the call, and the approved one publishes. */
    async function refuseReconfigured({ changes, answer }) {
      const world = await openWorld();

      const request = requestFor(world);

      const authority = await approve(world, request);

      expectFields(await publish(remapped(world, changes), request, authority), answer);

      expectEqual(world.git.pushes(), 0);

      expectEqual(world.git.refs(world.path), new Map([[main, world.project.base]]));

      expectEqual(
        await publish(world, request, authority),
        publishedReceipt(world, request.update, authority.grant),
      );
    },
  );

  test.each(forms)(
    "sends nothing while another repository holds the configured path on $form",
    /** Rename the approved repository after the approval, then give it the path back. */
    async function refuseStrangerAtPath({ form }) {
      const world = await openWorld(form);

      const { servers, git, path, project } = world;

      const request = requestFor(world);

      const authority = await approve(world, request);

      serveRepository(servers, form, samplePath, "999");

      serveRepository(servers, form, ["acme", "renamed"], servers.first.repositoryId);

      expectFields(await publish(world, request, authority), {
        failed: {
          _tag: "RepositoryDenied",
          reason: "repository",
        },
      });

      expectEqual(git.pushes(), 0);

      expectEqual(git.requests(), []);

      expectEqual(git.refs(path), new Map([[main, project.base]]));

      serveRepository(servers, form, samplePath, servers.first.repositoryId);

      const again = requestFor(world, {
        requestId: "REQUEST-again",
      });

      const renewed = await approve(world, again);

      expectEqual(
        await publish(world, again, renewed),
        publishedReceipt(world, again.update, renewed.grant),
      );
    },
  );

  // The table of competitions is the control: with another commit on the branch, the same refusal
  // by the host stays "refused".
  test.each(repetitions)(
    "stays uncertain when the host refuses a push to $branch that already has the commit",
    /** Apply a first copy of the push, so that the host refuses the one that Git hears about. */
    async function refuseRepeatedPush({ existing }) {
      const world = await openWorld();

      const { git, path, project } = world;

      if (existing) {
        git.seed(path, project.project.root, project.base, feature);
      }

      const request = requestFor(
        world,
        existing ? forwardChanges(world, project.base, project.revision) : {},
      );

      const authority = await approve(world, request);

      /** Put the published commit on the branch, as the first copy of the push does. */
      function applyFirstCopy() {
        git.seed(path, project.project.root, project.revision, feature);
      }

      git.beforePush(applyFirstCopy);

      const uncertain = unansweredReceipt(world, request.update);

      expectEqual(await publish(world, request, authority), uncertain);

      expectEqual(git.pushes(), 1);

      expectEqual(git.tip(path, feature), project.revision);

      expectFields(await storedRows(), [
        {
          state: "dispatched",
        },
      ]);

      expectEqual(await publish(world, request, authority), uncertain);

      expectEqual(git.pushes(), 1);
    },
  );

  // The row "a protected" of the protections is the control: with a readable branch, the same
  // refusal is "refused" with "rejected".
  test(
    "stays uncertain when the branch cannot be read after the host refused the push",
    /** Refuse the push at a protected branch and redirect every request after it. */
    async function refuseThenHideBranch() {
      const world = await openWorld();

      const { git, path, project } = world;

      git.seed(path, project.project.root, project.base, feature);

      git.protect(path, feature);

      const request = requestFor(world, forwardChanges(world, project.base, project.revision));

      const authority = await approve(world, request);

      /** Redirect every later request. */
      function redirectRequests() {
        git.control("redirect");
      }

      /** Wait until the server has read the mode of the present push, which stays unchanged. */
      function redirectAfterPush() {
        setImmediate(redirectRequests);
      }

      git.beforePush(redirectAfterPush);

      expectEqual(await publish(world, request, authority), {
        result: "uncertain",
        ...factsOf(world, request.update),
        observed: "unread",
        attribution: "none",
      });

      expectEqual(git.pushes(), 1);

      expectEqual(git.tip(path, feature), project.base);
    },
  );

  test.each(reportedPushes())(
    "stays uncertain when the host applies a push to $branch and reports $report",
    /** Replace the words of Git, so that only the branch tells what happened. */
    async function doubtHostWords({ existing, report }) {
      const world = await openWorld();

      const { git, path, project } = world;

      if (existing) {
        git.seed(path, project.project.root, project.base, feature);
      }

      const request = requestFor(
        world,
        existing ? forwardChanges(world, project.base, project.revision) : {},
      );

      const authority = await approve(world, request);

      git.control("report", report);

      const uncertain = unansweredReceipt(world, request.update);

      expectEqual(await publish(world, request, authority), uncertain);

      expectEqual(git.pushes(), 1);

      expectEqual(git.tip(path, feature), project.revision);

      expectFields(await storedRows(), [
        {
          state: "dispatched",
        },
      ]);

      expectEqual(await publish(world, request, authority), uncertain);

      expectEqual(git.pushes(), 1);
    },
  );

  test(
    "stays refused when the host reports stale info and the branch has another commit",
    /** The server refuses the update, so the branch confirms the words of the host. */
    async function confirmHostRefusal() {
      const world = await openWorld();

      const { git, path, project } = world;

      git.seed(path, project.project.root, project.base, feature);

      const request = requestFor(world, forwardChanges(world, project.base, project.revision));

      const authority = await approve(world, request);

      /** Put the competing commit on the branch. */
      function compete() {
        git.seed(path, project.project.root, project.other, feature);
      }

      git.beforePush(compete);

      git.control("report", `ng ${feature} stale info`);

      expectEqual(await publish(world, request, authority), {
        result: "refused",
        reason: "stale",
        ...factsOf(world, request.update),
        observed: {
          tip: project.other,
          state: "moved",
        },
        attribution: "none",
      });

      expectEqual(git.tip(path, feature), project.other);

      expectEqual(git.pushes(), 1);
    },
  );

  test(
    "uses nothing up when the route has no recorded decision",
    /** Publish on the disabled route, then publish the same command on the enabled one. */
    async function publishAfterDisabledRoute() {
      const world = await openWorld();

      const { servers, git } = world;

      const request = requestFor(world);

      const authority = await approve(world, request);

      const firstReceived = servers.first.requests().length;

      const secondReceived = servers.second.requests().length;

      expectEqual(
        await publish(world, request, authority, {
          routes: new Set<string>(),
        }),
        {
          result: "refused",
          reason: "disabled",
          ...factsOf(world, request.update),
          observed: "unread",
          attribution: "none",
        },
      );

      expectEqual(await storedRows(), []);

      expectEqual(git.requests(), []);

      expectEqual(servers.first.requests().length, firstReceived);

      expectEqual(servers.second.requests().length, secondReceived);

      expectEqual(
        await publish(world, request, authority),
        publishedReceipt(world, request.update, authority.grant),
      );
    },
  );

  test.each(deliveries)(
    "keeps the outcome of a push with $delivery when its route is disabled later",
    /** Publish, then repeat the command without the recorded decision. */
    async function keepEarlierOutcome({ mode, receipt }) {
      const world = await openWorld();

      const request = requestFor(world);

      const authority = await approve(world, request);

      world.git.control(mode);

      const earlier = receipt(world, request.update, authority.grant);

      expectEqual(await publish(world, request, authority), earlier);

      world.git.control("answer");

      expectEqual(
        await publish(world, request, authority, {
          routes: new Set<string>(),
        }),
        {
          ...earlier,
          observed: "unread",
        },
      );

      expectEqual(world.git.pushes(), 1);
    },
  );

  test.each(competitions)(
    "keeps the commit of a competitor that $deed after the refs were read",
    /** Let the competitor push right before the push of the operation arrives. */
    async function loseToCompetitor({ existing }) {
      const world = await openWorld();

      const { git, path, project } = world;

      if (existing) {
        git.seed(path, project.project.root, project.base, feature);
      }

      const request = requestFor(
        world,
        existing ? forwardChanges(world, project.base, project.revision) : {},
      );

      const authority = await approve(world, request);

      /** Put the competing commit on the branch. */
      function compete() {
        git.seed(path, project.project.root, project.other, feature);
      }

      git.beforePush(compete);

      expectEqual(await publish(world, request, authority), {
        result: "refused",
        reason: "rejected",
        ...factsOf(world, request.update),
        observed: {
          tip: project.other,
          state: "moved",
        },
        attribution: "none",
      });

      expectEqual(git.tip(path, feature), project.other);

      expectEqual(git.pushes(), 1);
    },
  );

  test.each(protections)(
    "leaves the decision about $state branch to the host",
    /** Ask for the same fast-forward with and without the protection. */
    async function pushToBranch({ isProtected, outcome, tip }) {
      const world = await openWorld();

      const { git, path, project } = world;

      git.seed(path, project.project.root, project.base, feature);

      if (isProtected) {
        git.protect(path, feature);
      }

      const request = requestFor(world, forwardChanges(world, project.base, project.revision));

      const authority = await approve(world, request);

      expectFields(await publish(world, request, authority), outcome);

      expectEqual(git.tip(path, feature), tip(world));

      expectEqual(git.pushes(), 1);
    },
  );

  /** Turn the row counters of PostgreSQL into text that JSON accepts. */
  function jsonValue(_key: string, value: unknown) {
    return typeof value === "bigint" ? String(value) : value;
  }

  /** Read every row of the three tables that a publication can write. */
  async function storedText() {
    const sql = await database().runPromise(SqlClient.SqlClient);

    const audit = await database().runPromise(sql`select * from tessera_audit`);

    const approvals = await database().runPromise(sql`select * from tessera_approvals`);

    return JSON.stringify([await storedRows(), audit, approvals], jsonValue);
  }

  /** Preview a publication and receive the preview or the refusal as a value. */
  function preview(world: World, request: PublicationRequest, authority: Authority) {
    const call = previewPublication(request, servicesFor(world, authority));

    return database().runPromise(Effect.result(call));
  }

  test(
    "denies a role that may only read before it contacts the Git server",
    /** Restore the role afterwards, so that a newly approved command publishes. */
    async function denyReader() {
      const world = await openWorld();

      const request = requestFor(world);

      const authority = await approve(world, request);

      world.facts.role = "reviewer";

      expectEqual(await publish(world, request, authority), {
        denied: "approval",
      });

      expectEqual(world.git.requests(), []);

      world.facts.role = "implementer";

      // A failed grant check can close the first approval.
      const again = requestFor(world, {
        requestId: "REQUEST-again",
      });

      const renewed = await approve(world, again);

      expectEqual(
        await publish(world, again, renewed),
        publishedReceipt(world, again.update, renewed.grant),
      );
    },
  );

  test.each(endedGrants)(
    "sends nothing when $cause after the probe of the push",
    /** End the push grant between the probe and the push. */
    async function refuseEndedGrant({ later }) {
      const world = await openWorld();

      const request = requestFor(world);

      const authority = await approve(world, request);

      const { write } = writeAfterProbe(world, authority, later(authority));

      expectFields(
        await publish(world, request, authority, {
          write,
        }),
        {
          result: "refused",
          reason: "forbidden",
          attribution: "none",
        },
      );

      expectEqual(world.git.pushes(), 0);

      expectEqual(world.git.refs(world.path), new Map([[main, world.project.base]]));
    },
  );

  /** Revoke the approval right before the store checks the marked request again. */
  function revokingStore({ scope }: Authority): PublicationServices["store"] {
    /** Revoke, then confirm in the real store. */
    function confirmDispatched(
      ...marked: Parameters<PublicationServices["store"]["confirmDispatched"]>
    ) {
      /** Run both steps one after the other. */
      function* revokeThenConfirm() {
        const sql = yield* SqlClient.SqlClient;

        yield* sql`update tessera_approvals set status='revoked'
          where approval_id=${scope.approvalId}`;

        return yield* hostOperationStore.confirmDispatched(...marked);
      }

      return Effect.gen(revokeThenConfirm);
    }

    return {
      ...hostOperationStore,
      confirmDispatched,
    };
  }

  test(
    "sends nothing when the approval is revoked after the probe of the push",
    /** The test of the unchanged grant is the control. */
    async function refuseRevokedApproval() {
      const world = await openWorld();

      const request = requestFor(world);

      const authority = await approve(world, request);

      expectFields(
        await publish(world, request, authority, {
          store: revokingStore(authority),
        }),
        {
          result: "refused",
          reason: "forbidden",
          attribution: "none",
        },
      );

      expectEqual(world.git.pushes(), 0);

      expectEqual(world.git.refs(world.path), new Map([[main, world.project.base]]));
    },
  );

  /** Deny the read of one alias between the probe of the push and the push. */
  function readEndingAfterProbe({ git, facts }: World, alias: string) {
    const read = readAccess(facts);

    /** Detect the time between the probe and the push. */
    function isBeforePush() {
      return hasOpenedPush(git) && git.pushes() === 0;
    }

    /** Select the denied alias in that time. */
    function isDenied(saved: RepositoryBinding) {
      return saved.alias === alias && isBeforePush();
    }

    /** Deny the alias in that time, and check it otherwise. */
    function readUntilProbe(saved: RepositoryBinding) {
      if (isDenied(saved)) {
        return Effect.fail(
          new AccessDenied({
            reason: "grant",
          }),
        );
      }

      return read(saved);
    }

    return readUntilProbe;
  }

  /** Select one side of a publication. */
  type Side = {
    /** Name the side in the title. */
    readonly side: string;

    /** Name the alias of that side. */
    readonly alias: string;
  };

  const sides: readonly Side[] = [
    {
      side: "source",
      alias: upstream.alias,
    },
    {
      side: "destination",
      alias: firstSite.alias,
    },
  ];

  test.each(sides)(
    "sends nothing when the $side can no longer be read after the probe of the push",
    /** The outcome is not released without read access. */
    async function refuseEndedRead({ alias }) {
      const world = await openWorld();

      const request = requestFor(world);

      const authority = await approve(world, request);

      expectEqual(
        await publish(world, request, authority, {
          read: readEndingAfterProbe(world, alias),
        }),
        {
          denied: "forbidden",
        },
      );

      expectEqual(world.git.pushes(), 0);

      expectEqual(world.git.refs(world.path), new Map([[main, world.project.base]]));

      expectFields(await storedRows(), [
        {
          state: "absent",
        },
      ]);
    },
  );

  /** Run Git in a project without the settings of this machine. A failed command throws. */
  function projectGit(root: string, args: readonly string[]) {
    return execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
      stdio: "pipe",
    });
  }

  /** Name the commits of one forgery. */
  type Forgery = {
    /** Identify the commit whose recorded parent is replaced. */
    readonly child: string;

    /** Identify the parent that the graph claims. */
    readonly parent: string;

    /** Identify the descendant of the child that makes it reachable. */
    readonly tip: string;
  };

  /** Write a commit-graph that claims another first parent for one commit. */
  function forgeGraph(root: string, { child, parent, tip }: Forgery) {
    projectGit(root, ["branch", "forged-tip", tip]);

    projectGit(root, ["branch", "forged-parent", parent]);

    projectGit(root, [
      "-c",
      "commitGraph.generationVersion=1",
      "commit-graph",
      "write",
      "--reachable",
    ]);

    projectGit(root, ["branch", "-D", "forged-tip", "forged-parent"]);

    const file = join(root, ".git/objects/info/commit-graph");

    const graph = readFileSync(file);

    /** Find the start of one chunk in the table of chunks. */
    function chunk(name: string) {
      for (let entry = 8; entry < 8 + graph.readUInt8(6) * 12; entry += 12) {
        if (graph.toString("latin1", entry, entry + 4) === name) {
          return Number(graph.readBigUInt64BE(entry + 4));
        }
      }

      throw Error("The commit-graph lacks a chunk");
    }

    const count = graph.readUInt32BE(chunk("OIDF") + 255 * 4);

    const ids = chunk("OIDL");

    /** Find the position of one commit in the sorted IDs. */
    function position(id: string) {
      for (let index = 0; index < count; index += 1) {
        if (graph.toString("hex", ids + index * 20, ids + index * 20 + 20) === id) {
          return index;
        }
      }

      throw Error("The commit-graph lacks a commit");
    }

    graph.writeUInt32BE(position(parent), chunk("CDAT") + position(child) * 36 + 20);

    chmodSync(file, 0o644);

    writeFileSync(file, graph);
  }

  /** Git exits with 0 for an ancestor and throws for any other commit. */
  function expectForged(root: string, ancestor: string, commit: string) {
    const question = ["merge-base", "--is-ancestor", ancestor, commit];

    /** Ask Git while it trusts the forged file. */
    function askWithGraph() {
      projectGit(root, question);
    }

    /** Ask Git about the parents that the commits themselves name. */
    function askWithoutGraph() {
      projectGit(root, ["-c", "core.commitGraph=false", ...question]);
    }

    expect(askWithGraph).not.toThrow();

    expect(askWithoutGraph).toThrow(Error);
  }

  // The creation test above publishes a fast-forward of two commits without a forgery.
  test(
    "sends nothing when only a forged commit-graph makes the tip an ancestor",
    /** The competing commit descends from the base, and the accepted history does not hold it. */
    async function refuseForgedAncestry() {
      const world = await openWorld();

      const { git, path, project } = world;

      const { root } = project.project;

      const competing = project.commitOn(project.base, {
        competing: "Synthetic competition\n",
      });

      const middle = project.commitOn(project.base, {
        middle: "Synthetic step\n",
      });

      const revision = project.commitOn(middle, {
        added: "Synthetic addition\n",
      });

      git.seed(path, root, competing, feature);

      forgeGraph(root, {
        child: middle,
        parent: competing,
        tip: revision,
      });

      expectForged(root, competing, revision);

      const request = requestFor(world, forwardChanges(world, competing, revision));

      const authority = await approve(world, request);

      expectFields(await publish(world, request, authority), {
        result: "refused",
        reason: "divergent",
        attribution: "none",
      });

      expectEqual(git.pushes(), 0);

      expectEqual(git.tip(path, feature), competing);
    },
  );

  test(
    "keeps a competitor that moves the branch to an ancestor of the commit",
    /** A fast-forward would still be possible, but the expected value no longer holds. */
    async function loseToAncestor() {
      const world = await openWorld();

      const { git, path, project } = world;

      const revision = project.commitOn(project.revision, {
        added: "Synthetic addition\n",
      });

      git.seed(path, project.project.root, project.base, feature);

      const request = requestFor(world, forwardChanges(world, project.base, revision));

      const authority = await approve(world, request);

      /** Put the commit in between on the branch. */
      function compete() {
        git.seed(path, project.project.root, project.revision, feature);
      }

      git.beforePush(compete);

      expectEqual(await publish(world, request, authority), {
        result: "refused",
        reason: "rejected",
        ...factsOf(world, request.update),
        observed: {
          tip: project.revision,
          state: "moved",
        },
        attribution: "none",
      });

      expectEqual(git.tip(path, feature), project.revision);

      expectEqual(git.pushes(), 1);
    },
  );

  test(
    "publishes through the SSH address of the fork over HTTP",
    /** The unknown SSH host among the refusal cases is the counterpart. */
    async function publishThroughSsh() {
      const world = await openWorld();

      const address = `git@${firstSite.instance}.ssh.test:${world.path}.git`;

      const { changes } = throughRemote(world, [address]);

      const request = requestFor(world, changes);

      const authority = await approve(world, request);

      expectEqual(
        await publish(world, request, authority),
        publishedReceipt(world, request.update, authority.grant),
      );

      expectEqual(world.git.pushes(), 1);
    },
  );

  test.each(sides)(
    "denies a preview without the read grant of the $side before any other answer",
    /** With the grant the same remote reports its two push addresses. */
    async function denyPreview({ alias }) {
      const world = await openWorld();

      const arrangement = throughRemote(world, [world.address, upstreamAddress(world)]);

      const request = requestFor(world, arrangement.changes);

      const authority = await approve(world, request);

      world.facts.readable.delete(alias);

      expectFields(await preview(world, request, authority), {
        failure: {
          _tag: "AccessDenied",
        },
      });

      expectEqual(world.git.requests(), []);

      world.facts.readable.add(alias);

      expectEqual(
        await preview(world, request, authority),
        Result.succeed({
          tip: null,
          refusal: "multiple",
        }),
      );
    },
  );

  test(
    "denies a preview whose read grant of the source ends while it runs",
    /** The previews of the table of situations are the control. */
    async function denyEndedPreview() {
      const world = await openWorld();

      const request = requestFor(world);

      const authority = await approve(world, request);

      const services = servicesFor(world, authority, {
        read: readEndingAfterProbe(world, upstream.alias),
      });

      const call = previewPublication(request, services);

      expectFields(await database().runPromise(Effect.result(call)), {
        failure: {
          _tag: "AccessDenied",
        },
      });
    },
  );

  test.each(strangerPreviews)(
    "fails a preview of another repository with $failure while the source grant $grant",
    /** Answer the lookup of the destination with another repository ID. */
    async function failStrangerPreview({ isEnding, failure }) {
      const world = await openWorld();

      const { servers, facts } = world;

      const request = requestFor(world);

      const authority = await approve(world, request);

      /** End the source grant if the row asks for it, then report the other repository. */
      function answerAsStranger() {
        if (isEnding) {
          facts.readable.delete(upstream.alias);
        }

        return success({
          id: 999,
          full_name: samplePath.join("/"),
          path_with_namespace: samplePath.join("/"),
        });
      }

      servers.first.answerWith(routes.github.repository(samplePath), answerAsStranger);

      expectFields(await preview(world, request, authority), {
        failure: {
          _tag: failure,
        },
      });
    },
  );

  test(
    "asks for the push grant again after the probe and publishes while it holds",
    /** Notice the same moment as the ended grants and change nothing. */
    async function keepGrant() {
      const world = await openWorld();

      const request = requestFor(world);

      const authority = await approve(world, request);

      const unchanged = Effect.succeed(approvalFacts(authority.scope, "operator"));

      const { write, count } = writeAfterProbe(world, authority, unchanged);

      expectEqual(
        await publish(world, request, authority, {
          write,
        }),
        publishedReceipt(world, request.update, authority.grant),
      );

      expectEqual(count() > 0, true);
    },
  );

  test.each(deliveries)(
    "repeats the receipt of a push with $delivery and sends it only once",
    /** Call again, then after a reconnect with a server that answers. */
    async function repeatReceipt({ mode, receipt }) {
      const world = await openWorld();

      const request = requestFor(world);

      const authority = await approve(world, request);

      world.git.control(mode);

      const expected = receipt(world, request.update, authority.grant);

      expectEqual(await publish(world, request, authority), expected);

      expectEqual(await publish(world, request, authority), expected);

      await reconnect();

      world.git.control("answer");

      expectEqual(await publish(world, request, authority), expected);

      expectEqual(world.git.pushes(), 1);
    },
  );

  test.each(laterChanges)(
    "stays uncertain when somebody $change after an unanswered push",
    /** Lose the answer, change the branch and ask again. */
    async function observeLaterChange({ apply, tip, state }) {
      const world = await openWorld();

      const { git, path, project } = world;

      git.seed(path, project.project.root, project.base, feature);

      const request = requestFor(world, forwardChanges(world, project.base, project.revision));

      const authority = await approve(world, request);

      git.control("lose");

      expectFields(await publish(world, request, authority), {
        result: "uncertain",
      });

      git.control("answer");

      apply(world);

      expectEqual(await publish(world, request, authority), {
        result: "uncertain",
        ...factsOf(world, request.update),
        observed: {
          tip: tip(world),
          state,
        },
        attribution: "none",
      });

      expectEqual(git.pushes(), 1);

      expectEqual(git.tip(path, feature), tip(world));
    },
  );

  test(
    "keeps a refusal without a reason although its cause is gone",
    /** A new command then publishes the same update. */
    async function repeatRefusal() {
      const world = await openWorld();

      const { git, path, project } = world;

      const request = requestFor(world);

      const authority = await approve(world, request);

      git.seed(path, project.project.root, project.base, feature);

      expectFields(await publish(world, request, authority), {
        result: "refused",
        reason: "stale",
      });

      git.move(path, feature, null);

      expectEqual(await publish(world, request, authority), {
        result: "refused",
        ...factsOf(world, request.update),
        observed: {
          tip: null,
          state: "unchanged",
        },
        attribution: "none",
      });

      expectEqual(git.pushes(), 0);

      const again = requestFor(world, {
        requestId: "REQUEST-again",
      });

      const renewed = await approve(world, again);

      expectEqual(
        await publish(world, again, renewed),
        publishedReceipt(world, again.update, renewed.grant),
      );
    },
  );

  test(
    "attributes a published commit to its operation after the branch moved on",
    /** Move the branch after the push and ask again. */
    async function repeatPublished() {
      const world = await openWorld();

      const { git, path, project } = world;

      const request = requestFor(world);

      const authority = await approve(world, request);

      expectEqual(
        await publish(world, request, authority),
        publishedReceipt(world, request.update, authority.grant),
      );

      git.move(path, feature, project.base);

      expectEqual(await publish(world, request, authority), {
        ...publishedReceipt(world, request.update, authority.grant),
        observed: {
          tip: project.base,
          state: "moved",
        },
      });

      expectEqual(git.pushes(), 1);

      expectEqual(git.tip(path, feature), project.base);
    },
  );

  test(
    "denies a request ID that is reused for another commit",
    /** The same update under a new request ID publishes. */
    async function denyReusedRequest() {
      const world = await openWorld();

      const { git, path, project } = world;

      const child = project.commitOn(project.revision, {
        added: "Synthetic addition\n",
      });

      const first = requestFor(world);

      const authority = await approve(world, first);

      await publish(world, first, authority);

      const reused = requestFor(world, forwardChanges(world, project.revision, child));

      expectEqual(await publish(world, reused, authority), {
        denied: "conflict",
      });

      expectEqual(git.pushes(), 1);

      expectEqual(git.tip(path, feature), project.revision);

      const renamed = requestFor(world, {
        requestId: "REQUEST-forward",
        ...forwardChanges(world, project.revision, child),
      });

      const renewed = await approve(world, renamed);

      expectEqual(
        await publish(world, renamed, renewed),
        publishedReceipt(world, renamed.update, renewed.grant),
      );
    },
  );

  test(
    "stores the outcome and denies it when the read grant ends during the push",
    /** Return the grant and receive the stored outcome without another push. */
    async function denyLostRead() {
      const world = await openWorld();

      const { git, facts } = world;

      const request = requestFor(world);

      const authority = await approve(world, request);

      /** End the read grant of the destination. */
      function revoke() {
        facts.readable.delete(firstSite.alias);
      }

      git.beforePush(revoke);

      expectEqual(await publish(world, request, authority), {
        denied: "forbidden",
      });

      expectFields(await storedRows(), [
        {
          state: "observed",
        },
      ]);

      facts.readable.add(firstSite.alias);

      expectEqual(
        await publish(world, request, authority),
        publishedReceipt(world, request.update, authority.grant),
      );

      expectEqual(git.pushes(), 1);
    },
  );

  test(
    "reports a published commit as unread when the credential facts end during the push",
    /** Keep the read check of the owner, and deny only the facts of the credential. */
    async function reportUnreadTip() {
      const world = await openWorld();

      const { git, facts } = world;

      const request = requestFor(world);

      const authority = await approve(world, request);

      /** Identify the owner, and deny the facts once a push arrived. */
      function caller({ alias }: RepositoryBinding): RepositoryCaller {
        const present = callerOf(facts, alias);

        /** Read the facts of this moment. */
        function resolve(): RepositoryCaller["facts"] {
          if (git.pushes() > 0) {
            return Effect.fail(
              new AccessDenied({
                reason: "grant",
              }),
            );
          }

          return present.facts;
        }

        return {
          ...present,
          facts: Effect.suspend(resolve),
        };
      }

      expectEqual(
        await publish(world, request, authority, {
          caller,
        }),
        {
          ...publishedReceipt(world, request.update, authority.grant),
          observed: "unread",
        },
      );
    },
  );

  test(
    "sends one push for two calls of one command at the same time",
    /** Start both calls together, then ask once more. */
    async function sendOneConcurrentPush() {
      const world = await openWorld();

      const { git, path, project } = world;

      const request = requestFor(world);

      const authority = await approve(world, request);

      const published = publishedReceipt(world, request.update, authority.grant);

      const answers = await Promise.all([
        publish(world, request, authority),
        publish(world, request, authority),
      ]);

      expectContaining(answers, published);

      expectEqual(await publish(world, request, authority), published);

      expectEqual(git.pushes(), 1);

      expectEqual(git.tip(path, feature), project.revision);
    },
  );

  test.each(secretCases)(
    "keeps the token out of receipts and storage after $outcome",
    /** Publish twice and search everything that was returned or stored. */
    async function keepTokenSecret({ arrange, result }) {
      const world = await openWorld();

      const { token } = world.git;

      const encoded = Buffer.from(`x-access-token:${token}`).toString("base64");

      const request = requestFor(world);

      const authority = await approve(world, request);

      arrange(world);

      const first = await publish(world, request, authority);

      const repeated = await publish(world, request, authority);

      expectFields(first, {
        result,
      });

      expectWithout(JSON.stringify([first, repeated]), [token, encoded]);

      expectWithout(await storedText(), [token, encoded]);
    },
  );

  test.each(previewCases)(
    "previews $situation without a record and without an update",
    /** Compare the preview with the fork before and after. */
    async function previewSituation({ arrange, tip, refusal }) {
      const world = await openWorld();

      const request = requestFor(world, arrange(world));

      const authority = await approve(world, request);

      const before = world.git.refs(world.path);

      expectEqual(
        await preview(world, request, authority),
        Result.succeed({
          tip: tip(world),
          refusal,
        }),
      );

      expectEqual(world.git.pushes(), 0);

      expectEqual(world.git.refs(world.path), before);

      expectEqual(await storedRows(), []);
    },
  );

  test(
    "fails a preview without the read grant of the destination",
    /** Return the grant and receive the preview. */
    async function failUnreadablePreview() {
      const world = await openWorld();

      const request = requestFor(world);

      const authority = await approve(world, request);

      world.facts.readable.delete(firstSite.alias);

      expectFailure(await preview(world, request, authority));

      expectEqual(world.git.requests(), []);

      world.facts.readable.add(firstSite.alias);

      expectEqual(
        await preview(world, request, authority),
        Result.succeed({
          tip: null,
          refusal: null,
        }),
      );
    },
  );
}

postgresSuite("branch publication", testPublications);
