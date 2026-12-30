import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Effect, Exit, Result, Scope } from "effect";
import { SqlClient } from "effect/sql";
import { beforeEach, expect, onTestFinished, test } from "vitest";
import { HostDenied, type HostUnknown } from "./core/host-operation.ts";
import type {
  Directory,
  RepositoryBinding,
  RepositoryInstance,
  RepositoryMapping,
} from "./core/repository.ts";
import {
  changeThenCheck,
  checkThenChange,
  countingStore,
  denyThenChange,
  failingStatement,
  lastCheckMoments,
  revokingStore,
  storeAfterMark,
  storeAfterReadChecks,
  storeCheckedBy,
  type LastCheckMoment,
} from "./last-check-fixture.ts";
import {
  approvalFacts,
  approveWrite,
  callerSteppingBeforeFacts,
  owner,
  type OwnerAuthority,
  type OwnerFacts,
  ownerServices,
  projectId,
  replaceDecisions,
  savedBinding,
  withdrawDecision,
} from "./owner-fixture.ts";
import { keepNothing } from "./orchestration/host-operation-fixture.ts";
import { AccessDenied } from "./policies/access.ts";
import type {
  PublicationReason,
  PublicationRoute,
  RefUpdate,
} from "./policies/branch-publication.ts";
import { createRegistry } from "./runtime/adapters.ts";
import { github } from "./runtime/github.ts";
import { gitlab } from "./runtime/gitlab.ts";
import type { RepositoryCaller, RepositoryHost } from "./runtime/repository-host.ts";
import {
  firstSite,
  repositoryServers,
  routes,
  samplePath,
  secondSite,
  success,
} from "./runtime/repository-host-fixture.ts";
import { migrate } from "./state/migrations.ts";
import { type DatabaseFixture, deniedEntries, postgresSuite } from "./state/postgres-fixture.ts";
import { start } from "./workflows/engineering-fixture.ts";
import { evidence } from "./workspace/delivery-fixture.ts";
import {
  gitServer,
  publicationProject,
  type ServerRequest,
} from "./workspace/publication-fixture.ts";
import type { HostFailure, HostReply } from "./orchestration/host-operation.ts";
import {
  previewPublication,
  publicationPlan,
  publishRevision,
  pushDelivery,
  type PublicationReceipt,
  type PublicationRequest,
  type PublicationServices,
} from "./orchestration/publication.ts";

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

/** Name a path that no repository of the configuration had at the plan. */
const movedPath = ["acme", "moved"] as const;

/** Select the wire format of the host that receives the push. */
type Form =
  /** The host answers like GitHub. */
  | "github"
  /** The host answers like GitLab. */
  | "gitlab";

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

/** Describe a repository as both wire formats report it. */
function identityReport(segments: readonly string[], repositoryId: string) {
  return success({
    id: Number(repositoryId),
    full_name: segments.join("/"),
    path_with_namespace: segments.join("/"),
  });
}

/** Answer one repository route of the first API server with an ID, in both wire formats. */
function serveRepository(
  { first }: ApiServers,
  form: Form,
  segments: readonly string[],
  repositoryId: string,
) {
  first.answer(routes[form].repository(segments), identityReport(segments, repositoryId));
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

  const facts: OwnerFacts = {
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
    source: await savedBinding(host, facts, {
      alias: upstream.alias,
    }),
    destination: await savedBinding(host, facts, {
      alias: firstSite.alias,
    }),
  };
}

/** Receive the servers, the project and the facts of one test. */
type World = Awaited<ReturnType<typeof openWorld>>;

/** Ask for the accepted commit on a new branch of the fork, with some fields replaced. */
function requestFor(
  { project, source, destination }: World,
  changes: Partial<PublicationRequest> = {},
): PublicationRequest {
  const engineering = evidence(project.base, project.revision);

  return {
    projectId,
    actorId: owner,
    requestId: "REQUEST-publish",
    runId: engineering.plan.runId,
    project: project.project,
    remote,
    source,
    destination,
    update: {
      ref: feature,
      expected: null,
      revision: project.revision,
    },
    engineering,
    ...changes,
  };
}

/** Describe the decision that enables exactly the saved destination of the world. */
function routeTo({ destination, git }: World): PublicationRoute {
  return {
    projectId,
    adapter: destination.binding.adapter,
    apiRoot: destination.apiRoot,
    repositoryId: destination.repositoryId,
    principalId: destination.principalId,
    webOrigin: git.origin,
  };
}

/** Supply the real store and the facts of the world, with some services replaced. */
function servicesFor(
  world: World,
  authority: OwnerAuthority,
  changes: Partial<PublicationServices> = {},
): PublicationServices {
  const { host, facts } = world;

  return {
    ...ownerServices(facts, authority),
    host,
    routes: [routeTo(world)],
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

/** Require a refusal for this reason, with no push at the Git server and an absent operation. */
function expectRefusedPush(pushes: number, receipt: unknown, rows: unknown, reason: string) {
  expectEqual(pushes, 0);

  expectFields(receipt, {
    result: "refused",
    reason,
    attribution: "none",
  });

  expectFields(rows, [
    {
      state: "absent",
    },
  ]);
}

/** Require a refused push whose receipt says that the operation is stored. */
function expectRefusedStoredPush(pushes: number, receipt: unknown, rows: unknown, reason: string) {
  expectRefusedPush(pushes, receipt, rows, reason);

  expectFields(receipt, {
    stored: true,
  });
}

/** Require that the fork still has only the branch `main` at the base of the change. */
function expectUntouchedRemote(refs: unknown, { project }: World) {
  expectEqual(refs, new Map([[main, project.base]]));
}

/** Require that the step that the case counts happened exactly once. */
function expectHappenedOnce(count: number) {
  expectEqual(count, 1);
}

/** Require one push at the Git server and this whole receipt. */
function expectOnePublishedPush(pushes: number, answer: unknown, published: object) {
  expectEqual(answer, published);

  expectEqual(pushes, 1);
}

/** Require that no Git request arrived after the earlier count. */
function expectNoLaterRequest(requests: number, requestsBefore: number | undefined) {
  expectEqual(requests, requestsBefore);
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

/** Remove the destination alias from the configuration of the running call. */
function dropDestination({ host }: World) {
  const { directory } = host;

  const mappings = new Map(directory.mappings);

  mappings.delete(firstSite.alias);

  Object.assign(host, {
    directory: {
      ...directory,
      mappings,
    },
  });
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
      path: movedPath,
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
  { scope }: OwnerAuthority,
  laterWrite: PublicationServices["write"],
) {
  let askedAfterProbe = 0;

  /** Answer with the role that may write until the push was opened. */
  function resolve(): PublicationServices["write"] {
    if (!hasOpenedPush(git)) {
      return Effect.succeed(approvalFacts(scope, "operator"));
    }

    askedAfterProbe += 1;

    return laterWrite;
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
  readonly laterWrite: (authority: OwnerAuthority) => PublicationServices["write"];
};

const endedGrants: readonly EndedGrant[] = [
  {
    cause: "the facts can no longer be resolved",
    /** Deny the facts. */
    laterWrite: () =>
      Effect.fail(
        new AccessDenied({
          reason: "grant",
        }),
      ),
  },
  {
    cause: "the role may only read",
    /** Resolve the facts with the reading role. */
    laterWrite: ({ scope }) => Effect.succeed(approvalFacts(scope, "operator", "reviewer")),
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

/** Describe one request that the record of the change does not accept. */
type Unaccepted = {
  /** Name the request in the title. */
  readonly cause: string;

  /** Replace the fields of the accepted request that hold the cause. */
  readonly changes: (world: World) => Partial<PublicationRequest>;
};

const unacceptedRequests: readonly Unaccepted[] = [
  {
    cause: "a commit that nobody accepted",
    /** Supply a record without any output. */
    changes: ({ project }) => ({
      engineering: start({
        base: project.base,
      }),
    }),
  },
  {
    cause: "the run of another plan",
    /** Keep the accepting record and name another run. */
    changes: () => ({
      runId: "RUN-other",
    }),
  },
];

/** Describe the recorded decisions that do not enable the destination of a publication. */
type UnenabledRoute = {
  /** Name the decisions in the title. */
  readonly cause: string;

  /** Supply the decisions of the call. */
  readonly routes: (world: World) => readonly PublicationRoute[];
};

const unenabledRoutes: readonly UnenabledRoute[] = [
  {
    cause: "no recorded decision",
    /** Record nothing. */
    routes: () => [],
  },
  {
    cause: "a decision for another project",
    /** Enable the same repository and account for another project. */
    routes: (world) => [
      {
        ...routeTo(world),
        projectId: "PROJECT-other",
      },
    ],
  },
  {
    cause: "a decision for another repository",
    /** Enable another repository of the same installation. */
    routes: (world) => [
      {
        ...routeTo(world),
        repositoryId: upstream.repositoryId,
      },
    ],
  },
  {
    cause: "a decision for another account",
    /** Enable another account at the same repository. */
    routes: (world) => [
      {
        ...routeTo(world),
        principalId: "12",
      },
    ],
  },
  {
    cause: "a decision for another web origin",
    /** Keep every identifier and name the origin of another installation. */
    routes: (world) => [
      {
        ...routeTo(world),
        webOrigin: "https://git.other.invalid",
      },
    ],
  },
];

/** Describe the receipt of a push that was refused for its destination before any request. */
function misdirectedReceipt(world: World, update: RefUpdate) {
  return {
    result: "refused",
    reason: "destination",
    ...factsOf(world, update),
    observed: "unread",
    attribution: "none",
  };
}

/** Describe the path that the configuration and the Git remote name after the plan. */
type PathAfterPlan = {
  /** Name the effect of the call in the title. */
  readonly effect: string;

  /** Name what the path does in the title. */
  readonly change: string;

  /** Supply the path that the configuration and the Git remote name. */
  readonly path: RepositoryMapping["path"];

  /** Describe the receipt of the call. */
  readonly receipt: PushDelivery["receipt"];

  /** Count the pushes that reach the Git server. */
  readonly pushes: number;

  /** Say whether the Git server receives any request. */
  readonly isContacted: boolean;
};

const pathsAfterPlan: readonly PathAfterPlan[] = [
  {
    effect: "sends nothing",
    change: "moves",
    path: movedPath,
    receipt: misdirectedReceipt,
    pushes: 0,
    isContacted: false,
  },
  {
    effect: "publishes once",
    change: "stays",
    path: samplePath,
    receipt: publishedReceipt,
    pushes: 1,
    isContacted: true,
  },
];

/** Name what no preview of a publication can check. */
const unchecked = ["approval", "source-at-host"];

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

/** Locate the file of a loose object of a project. */
function looseObject(root: string, id: string) {
  return join(root, ".git/objects", id.slice(0, 2), id.slice(2));
}

/**
 * Store the bytes of another object below the name of an object. Git keeps the name.
 * @returns A step that stores the original bytes again.
 */
function replaceBytes(root: string, id: string, decoy: string) {
  const path = looseObject(root, id);

  const original = readFileSync(path);

  // Git writes its object files without the right to change them.
  chmodSync(path, 0o644);

  writeFileSync(path, readFileSync(looseObject(root, decoy)));

  /** Store the original bytes again. */
  function restore() {
    writeFileSync(path, original);
  }

  return restore;
}

/** Commit three steps on the base. The middle one adds a file, and the tip removes it. */
function addThenRemove({ project }: World, path: string) {
  const first = project.commitOn(project.base, {
    first: "Synthetic first step\n",
  });

  const middle = project.commitOn(first, {
    [path]: "synthetic-content\n",
  });

  const tip = project.commitOn(middle, {
    [path]: null,
  });

  return {
    first,
    middle,
    tip,
  };
}

/** Ask for another accepted commit on the absent branch. */
function newBranchChanges(base: string, revision: string) {
  return {
    update: {
      ref: feature,
      expected: null,
      revision,
    },
    engineering: evidence(base, revision),
  };
}

/** Accept a change on a commit that the fork lacks, and put another commit on a second branch. */
function acceptOnUnpublishedBase({ project }: World) {
  const child = project.commitOn(project.revision, {
    added: "Synthetic addition\n",
  });

  const descendant = project.commitOn(project.revision, {
    descendant: "Synthetic descendant\n",
  });

  return {
    changes: newBranchChanges(project.revision, child),
    child,
    descendant,
  };
}

/** Run a step each time the host is asked for the destination after the push arrived. */
function duringLaterLook({ servers, git }: World, step: () => void) {
  let looks = 0;

  /** Run the step once a push arrived, then report the destination as configured. */
  function report() {
    if (git.pushes() > 0) {
      looks += 1;

      step();
    }

    return identityReport(samplePath, servers.first.repositoryId);
  }

  servers.first.answerWith(routes.github.repository(samplePath), report);

  /** Count the lookups after the push. */
  function count() {
    return looks;
  }

  return count;
}

/** Receive the database and test publications against it. */
function testPublications({ database, reconnect }: DatabaseFixture) {
  /** Create the tables of the test. */
  async function prepare() {
    await database().runPromise(migrate);
  }

  beforeEach(prepare);

  /** Ask for an approval of a planned push and consume it. */
  function approve(world: World, request: PublicationRequest) {
    const { intent } = Result.getOrThrow(publicationPlan(world.host.directory, request));

    return approveWrite(database, intent);
  }

  /** Publish under a consumed approval and receive the end of the call as a value. */
  function publish(
    world: World,
    request: PublicationRequest,
    authority: OwnerAuthority,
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

  test.each(unacceptedRequests)(
    "refuses $cause without a record and without a request",
    /** Use the authority of the accepted request, which then still publishes. */
    async function refuseUnaccepted({ changes }) {
      const world = await openWorld();

      const accepted = requestFor(world);

      const authority = await approve(world, accepted);

      const unaccepted = requestFor(world, changes(world));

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

  // `createThenForward` is the control of this table.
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

      const answer = await publish(world, request, authority, services);

      const rows = await storedRows();

      expectRefusedPush(world.git.pushes(), answer, rows, reason);

      expectEqual(world.git.refs(world.path), before);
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

      expectUntouchedRemote(world.git.refs(world.path), world);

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

      const { servers, git, path } = world;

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

      expectUntouchedRemote(git.refs(path), world);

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

  /** Supply the read check of the owner, and replace the configuration when it is asked. */
  function readReconfiguring(
    { host, facts }: World,
    authority: OwnerAuthority,
    directory: Directory,
  ): PublicationServices["read"] {
    const { read } = ownerServices(facts, authority);

    /** The first check follows the plan and comes before any work with the destination. */
    function readThenReplace(saved: RepositoryBinding) {
      Object.assign(host, {
        directory,
      });

      return read(saved);
    }

    return readThenReplace;
  }

  /** Describe what one push left behind, as far as the path of its row decides it. */
  type PlannedPush = {
    /** Supply the end of the call. */
    readonly answer: unknown;

    /** Say whether the Git server received any request. */
    readonly isContacted: boolean;

    /** Count the pushes that reached the Git server. */
    readonly pushes: number;
  };

  /** Require the receipt of the row, and the requests and pushes that it names. */
  function expectPushAsPlanned(observed: PlannedPush, expected: PlannedPush) {
    expectEqual(observed.answer, expected.answer);

    expectEqual(observed.isContacted, expected.isContacted);

    expectEqual(observed.pushes, expected.pushes);
  }

  test.each(pathsAfterPlan)(
    "$effect when the configured path $change after the plan",
    /** The Git remote names the same path as the configuration that the push meets. */
    async function pushAfterPlan({ path, receipt, pushes, isContacted }) {
      const world = await openWorld();

      const { servers, git } = world;

      serveRepository(servers, "github", path, servers.first.repositoryId);

      const { changes } = throughRemote(world, [`${git.origin}/${path.join("/")}.git`]);

      const request = requestFor(world, changes);

      const authority = await approve(world, request);

      const { host } = remapped(world, {
        path,
      });

      const answer = await publish(world, request, authority, {
        read: readReconfiguring(world, authority, host.directory),
      });

      const observed = {
        answer,
        isContacted: git.requests().length > 0,
        pushes: git.pushes(),
      };

      expectPushAsPlanned(observed, {
        answer: receipt(world, request.update, authority.grant),
        isContacted,
        pushes,
      });
    },
  );

  /** Put a repository with the branch `main` at the moved path, and let the host identify it. */
  function serveMovedRepository({ servers, git, project }: World) {
    const moved = movedPath.join("/");

    git.create(moved);

    git.seed(moved, project.project.root, project.base, main);

    serveRepository(servers, "github", movedPath, servers.first.repositoryId);
  }

  /** Keep the default request, which creates the branch. */
  function keepRequest(): Partial<PublicationRequest> {
    return {};
  }

  /**
   * Prepare a push during which the configured path can be replaced. Both the approved path and the
   * moved one hold a repository with the branch `main`, and the host identifies both. `arrange`
   * sets up the fork and replaces fields of the request before it is approved.
   */
  async function movablePush(
    laterPath: RepositoryMapping["path"],
    arrange: (world: World) => Partial<PublicationRequest> = keepRequest,
  ) {
    const world = await openWorld();

    const { git } = world;

    serveMovedRepository(world);

    const request = requestFor(world, arrange(world));

    const authority = await approve(world, request);

    const { directory } = remapped(world, {
      path: laterPath,
    }).host;

    let requestsAtMove: number | undefined;

    /** Name the later path from now on and count the Git requests until now. */
    function move() {
      requestsAtMove = git.requests().length;

      Object.assign(world.host, {
        directory,
      });
    }

    /** Read how many Git requests had arrived when the path was replaced. */
    function countAtMove() {
      return requestsAtMove;
    }

    return {
      world,
      request,
      authority,
      move,
      countAtMove,
    };
  }

  /** Receive one push whose configured path can be replaced. */
  type MovablePush = Awaited<ReturnType<typeof movablePush>>;

  /** Replace the path while the host answers the identity request that follows the mark. */
  function movingAtIdentity({ world, move }: MovablePush): Partial<PublicationServices> {
    let isArmed = false;

    /** Replace the path once, then report the destination as approved. */
    function report() {
      if (isArmed) {
        isArmed = false;

        move();
      }

      return identityReport(samplePath, world.servers.first.repositoryId);
    }

    world.servers.first.answerWith(routes.github.repository(samplePath), report);

    /** Let the next identity request replace the path. */
    function arm() {
      isArmed = true;
    }

    return {
      store: storeAfterReadChecks(Effect.sync(arm)),
    };
  }

  /** Replace the path right before the store checks the marked request again. */
  function movingAtLastCheck({ move, authority }: MovablePush): Partial<PublicationServices> {
    return {
      store: storeCheckedBy(changeThenCheck(move), authority),
    };
  }

  /** Describe a moment of a push at which the configuration can name another path. */
  type MoveMoment = {
    /** Name the moment in the title. */
    readonly moment: string;

    /** Build the services that replace the path during this step of the push. */
    readonly moving: (push: MovablePush) => Partial<PublicationServices>;
  };

  const moveMoments: readonly MoveMoment[] = [
    {
      moment: "the host identifies the destination",
      moving: movingAtIdentity,
    },
    {
      moment: "the last check runs",
      moving: movingAtLastCheck,
    },
  ];

  /** Publish while the configured path is replaced at one moment, and receive what remains. */
  async function publishAcrossMove(
    moving: MoveMoment["moving"],
    laterPath: RepositoryMapping["path"],
  ) {
    const push = await movablePush(laterPath);

    const { world, request, authority, countAtMove } = push;

    const answer = await publish(world, request, authority, moving(push));

    return {
      world,
      request,
      authority,
      answer,
      countAtMove,
    };
  }

  /** Receive what remains of a push across a replaced path. */
  type MovedPush = Awaited<ReturnType<typeof publishAcrossMove>>;

  /** Require a refusal for the destination, no later Git request and two unchanged repositories. */
  function expectStoppedByMove({ world, answer, countAtMove }: MovedPush, rows: unknown) {
    const { git, path, project } = world;

    const untouched = new Map([[main, project.base]]);

    expectFields(answer, {
      result: "refused",
      reason: "destination",
      attribution: "none",
    });

    expectEqual(git.pushes(), 0);

    expectEqual(git.requests().length, countAtMove());

    expectEqual(git.refs(path), untouched);

    expectEqual(git.refs(movedPath.join("/")), untouched);

    expectFields(rows, [
      {
        state: "absent",
      },
    ]);
  }

  /** Require the receipt of one push to the approved path, after the step ran. */
  function expectPublishedAcrossEqualPath({
    world,
    request,
    authority,
    answer,
    countAtMove,
  }: MovedPush) {
    expect(countAtMove()).toBeDefined();

    expectEqual(answer, publishedReceipt(world, request.update, authority.grant));

    expectEqual(world.git.pushes(), 1);
  }

  // `publishAcrossEqualPath`, with an equal path at the same moments, is the control of this table.
  test.each(moveMoments)(
    "sends nothing when the configured path moves while $moment",
    /** The approved address is compared again after the step. */
    async function refuseMovedDuringPush({ moving }) {
      const pushed = await publishAcrossMove(moving, movedPath);

      const rows = await storedRows();

      expectStoppedByMove(pushed, rows);
    },
  );

  test.each(moveMoments)(
    "publishes once when an equal path is set again while $moment",
    /** The replacement happens at the same moment as a move. */
    async function publishAcrossEqualPath({ moving }) {
      const pushed = await publishAcrossMove(moving, samplePath);

      expectPublishedAcrossEqualPath(pushed);
    },
  );

  /** Publish while the path is named again during the look at the branch after the push. */
  async function publishAcrossLaterLook(laterPath: RepositoryMapping["path"]) {
    const { world, request, authority, move, countAtMove } = await movablePush(laterPath);

    let isMoved = false;

    /** Replace the path at the first lookup after the push only. */
    function moveOnce() {
      if (isMoved) {
        return;
      }

      isMoved = true;

      move();
    }

    duringLaterLook(world, moveOnce);

    const answer = await publish(world, request, authority);

    return {
      world,
      request,
      authority,
      answer,
      countAtMove,
    };
  }

  /** Describe what one push left behind when the path moved during the look after it. */
  type UnreadPush = {
    /** Supply the end of the call. */
    readonly answer: unknown;

    /** Count the pushes that reached the Git server. */
    readonly pushes: number;

    /** Count the Git requests of the whole call. */
    readonly requests: number;

    /** Count the Git requests that had arrived when the path was replaced. */
    readonly requestsAtMove: number | undefined;
  };

  /** Require one published push with an unread branch and no Git request after the move. */
  function expectUnreadBranch(
    { answer, pushes, requests, requestsAtMove }: UnreadPush,
    published: object,
  ) {
    expectOnePublishedPush(pushes, answer, {
      ...published,
      observed: "unread",
    });

    expectNoLaterRequest(requests, requestsAtMove);
  }

  test(
    "leaves the branch unread when the path moves during the look after the push",
    /** The push is done, but the token must not follow to the address that was left. */
    async function leaveBranchUnread() {
      const { world, request, authority, answer, countAtMove } =
        await publishAcrossLaterLook(movedPath);

      const observed = {
        answer,
        pushes: world.git.pushes(),
        requests: world.git.requests().length,
        requestsAtMove: countAtMove(),
      };

      expectUnreadBranch(observed, publishedReceipt(world, request.update, authority.grant));
    },
  );

  test(
    "reads the branch when an equal path is set during the look after the push",
    /** The control of a move during the same look. */
    async function readBranchAcrossEqualPath() {
      const pushed = await publishAcrossLaterLook(samplePath);

      expectPublishedAcrossEqualPath(pushed);
    },
  );

  /** Put the branch at the base of the change and ask to move it forward. */
  function forwardExisting(world: World) {
    const { git, path, project } = world;

    git.seed(path, project.project.root, project.base, feature);

    return forwardChanges(world, project.base, project.revision);
  }

  /** Replace the path while the host handles a push that moves an existing branch. */
  async function moveDuringPush({ isProtected }: Protection) {
    const { world, request, authority, move } = await movablePush(movedPath, forwardExisting);

    const { git, path } = world;

    if (isProtected) {
      git.protect(path, feature);
    }

    git.beforePush(move);

    const answer = await publish(world, request, authority);

    return {
      world,
      answer,
      pushes: git.pushes(),
      tip: git.tip(path, feature),
    };
  }

  /** Require the answer of one push, without a look at the branch after the move. */
  function expectAnsweredAcrossMove(
    { world, answer, pushes, tip }: Awaited<ReturnType<typeof moveDuringPush>>,
    protection: Protection,
  ) {
    expectFields(answer, {
      ...protection.outcome,
      observed: "unread",
    });

    expectEqual(pushes, 1);

    expectEqual(tip, protection.tip(world));
  }

  // `publishAcrossEqualPath`, which publishes across an equal path, is the control.
  test.each(protections)(
    "reports the answer for $state branch when the path moves while the host handles the push",
    /** A refusal is confirmed at the address of the push, which the configuration has left. */
    async function answerMovedDuringPush(protection) {
      const observed = await moveDuringPush(protection);

      expectAnsweredAcrossMove(observed, protection);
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

  test.each(unenabledRoutes)(
    "uses nothing up when the route has $cause",
    /** Publish on the disabled route, then publish the same command on the enabled one. */
    async function publishAfterDisabledRoute({ routes: recorded }) {
      const world = await openWorld();

      const { servers, git } = world;

      const request = requestFor(world);

      const authority = await approve(world, request);

      const firstReceived = servers.first.requests().length;

      const secondReceived = servers.second.requests().length;

      expectEqual(
        await publish(world, request, authority, {
          routes: recorded(world),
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

  /** Publish while the decision ends after the reservation, then again once it is back. */
  async function withdrawThenRestore() {
    const world = await openWorld();

    const request = requestFor(world);

    const authority = await approve(world, request);

    const recorded = [routeTo(world)];

    const { caller: readerOf } = ownerServices(world.facts, authority);

    /** Withdraw before the facts resolve, which a push first asks for after its reservation. */
    function withdraw() {
      return withdrawDecision(recorded);
    }

    const withdrawn = await publish(world, request, authority, {
      caller: callerSteppingBeforeFacts(readerOf, withdraw),
      routes: recorded,
    });

    const rows = await storedRows();

    const pushesWhileWithdrawn = world.git.pushes();

    const restored = await publish(world, request, authority);

    const pushes = world.git.pushes();

    return {
      world,
      request,
      authority,
      withdrawn,
      rows,
      pushesWhileWithdrawn,
      restored,
      pushes,
    };
  }

  /** Require a stored operation that publishes once under the same approval. */
  function expectStoredUntilRestored({
    world,
    request,
    authority,
    withdrawn,
    rows,
    pushesWhileWithdrawn,
    restored,
    pushes,
  }: Awaited<ReturnType<typeof withdrawThenRestore>>) {
    expectEqual(withdrawn, {
      result: "refused",
      reason: "disabled",
      stored: true,
      ...factsOf(world, request.update),
      observed: "unread",
      attribution: "none",
    });

    expectFields(rows, [
      {
        state: "recorded",
      },
    ]);

    expectEqual(pushesWhileWithdrawn, 0);

    expectEqual(restored, publishedReceipt(world, request.update, authority.grant));

    expectEqual(pushes, 1);
  }

  // `publishAfterDisabledRoute` is the control: its exact comparison of a decision that is missing
  // from the start refuses a `stored` field of any value.
  test(
    "names a decision of a push withdrawn after the reservation and says the operation is stored",
    /** The same command under the same approval publishes once the decision is back. */
    async function nameDecisionWithdrawnAfterReservation() {
      const observed = await withdrawThenRestore();

      expectStoredUntilRestored(observed);
    },
  );

  /** Describe something that is taken away while the commit is copied. */
  type Absence = {
    /** Take it away. */
    readonly remove: () => void;

    /** Bring it back. */
    readonly restore: () => void;
  };

  /** Run a step as soon as the store has reserved an operation. */
  function storeAfterReservation(
    store: PublicationServices["store"],
    step: () => void,
  ): PublicationServices["store"] {
    /** Run the step behind the reservation. */
    function reserveOperation(...reservation: Parameters<typeof store.reserveOperation>) {
      return Effect.tap(store.reserveOperation(...reservation), Effect.sync(step));
    }

    return {
      ...store,
      reserveOperation,
    };
  }

  /**
   * Take something away as soon as the operation is reserved, and bring it back at the next read of
   * the access facts. The commit is copied between these two moments.
   */
  function missingDuringCopy(world: World, authority: OwnerAuthority, absence: Absence) {
    const { store, caller: readerOf } = ownerServices(world.facts, authority);

    let isAbsent = false;

    let restorations = 0;

    /** Start the absence. */
    function remove() {
      isAbsent = true;

      absence.remove();
    }

    /** End the absence once. */
    function restore() {
      if (isAbsent) {
        isAbsent = false;

        restorations += 1;

        absence.restore();
      }
    }

    /** Restore before the facts resolve. */
    function beforeFacts() {
      return Effect.sync(restore);
    }

    /** Count how often the absence ended. */
    function countRestorations() {
      return restorations;
    }

    const services: Partial<PublicationServices> = {
      caller: callerSteppingBeforeFacts(readerOf, beforeFacts),
      store: storeAfterReservation(store, remove),
    };

    return {
      services,
      countRestorations,
    };
  }

  test(
    "publishes once when the decision is missing only while the commit is copied",
    /** The decision is back before anything is asked or sent. */
    async function publishAfterShortAbsence() {
      const world = await openWorld();

      const request = requestFor(world);

      const authority = await approve(world, request);

      const recorded = [routeTo(world)];

      /** Take the decision away. */
      function remove() {
        recorded.length = 0;
      }

      /** Record the decision again. */
      function restore() {
        recorded.push(routeTo(world));
      }

      const { services, countRestorations } = missingDuringCopy(world, authority, {
        remove,
        restore,
      });

      const answer = await publish(world, request, authority, {
        ...services,
        routes: recorded,
      });

      const restorations = countRestorations();

      const published = publishedReceipt(world, request.update, authority.grant);

      expectHappenedOnce(restorations);

      expectOnePublishedPush(world.git.pushes(), answer, published);
    },
  );

  test(
    "sends nothing when the alias is missing as the copy would start",
    /** Only a missing decision is excused. Without its destination the push gets no copy. */
    async function refuseWithoutCopy() {
      const world = await openWorld();

      const request = requestFor(world);

      const authority = await approve(world, request);

      const { directory } = world.host;

      /** Remove the alias of the destination. */
      function remove() {
        dropDestination(world);
      }

      /** Configure the destination again. */
      function restore() {
        Object.assign(world.host, {
          directory,
        });
      }

      const { services, countRestorations } = missingDuringCopy(world, authority, {
        remove,
        restore,
      });

      const answer = await publish(world, request, authority, services);

      const rows = await storedRows();

      const restorations = countRestorations();

      expectHappenedOnce(restorations);

      expectRefusedPush(world.git.pushes(), answer, rows, "destination");
    },
  );

  /** Remove the destination alias right after the reservation, and keep it removed. */
  async function loseAliasAfterReservation() {
    const world = await openWorld();

    const request = requestFor(world);

    const authority = await approve(world, request);

    const { store } = ownerServices(world.facts, authority);

    /** Remove the alias of the destination. */
    function drop() {
      dropDestination(world);
    }

    const requestsBefore = world.git.requests().length;

    const answer = await publish(world, request, authority, {
      store: storeAfterReservation(store, drop),
    });

    const rows = await storedRows();

    return {
      answer,
      rows,
      pushes: world.git.pushes(),
      requests: world.git.requests().length - requestsBefore,
    };
  }

  /** Require the failed confirmation of the alias, nothing sent and an unmarked operation. */
  function expectFailedBeforeMark({
    answer,
    rows,
    pushes,
    requests,
  }: Awaited<ReturnType<typeof loseAliasAfterReservation>>) {
    expectFields(answer, {
      failed: {
        _tag: "ReferenceRejected",
        reason: "Unregistered",
      },
    });

    expectEqual(pushes, 0);

    expectEqual(requests, 0);

    expectFields(rows, [
      {
        state: "recorded",
      },
    ]);
  }

  test(
    "fails before the mark when the alias leaves after the reservation and stays away",
    /** `refuseWithoutCopy` is the neighbour in which the alias returns. */
    async function failWithoutAlias() {
      const observed = await loseAliasAfterReservation();

      expectFailedBeforeMark(observed);
    },
  );

  test(
    "contacts no Git server when the decision is withdrawn right after the mark",
    /** The destination is judged again before the sender asks the Git server anything. */
    async function stopBeforeContact() {
      const world = await openWorld();

      const request = requestFor(world);

      const authority = await approve(world, request);

      const recorded = [routeTo(world)];

      let requestsAtMark: number | undefined;

      /** Withdraw the decision and count the Git requests until now. */
      function withdraw() {
        requestsAtMark = world.git.requests().length;

        recorded.length = 0;
      }

      const answer = await publish(world, request, authority, {
        routes: recorded,
        store: storeAfterMark(Effect.sync(withdraw)),
      });

      const rows = await storedRows();

      const requests = world.git.requests().length;

      expectRefusedStoredPush(world.git.pushes(), answer, rows, "disabled");

      expectNoLaterRequest(requests, requestsAtMark);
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
          routes: [],
        }),
        {
          ...earlier,
          observed: "unread",
        },
      );

      expectEqual(world.git.pushes(), 1);
    },
  );

  test(
    "names the approved branch and commit after the caller changes the request",
    /** Change the request in place while the Git server handles the push. */
    async function keepApprovedNames() {
      const world = await openWorld();

      const { git, path, project } = world;

      const request = requestFor(world);

      const approved = {
        ...request.update,
      };

      const authority = await approve(world, request);

      /** Name another branch and another commit in the object of the caller. */
      function rewriteRequest() {
        Object.assign(request.update, {
          ref: "refs/heads/rewritten",
          revision: project.other,
        });
      }

      git.beforePush(rewriteRequest);

      const answer = await publish(world, request, authority);

      expectEqual(request.update.ref, "refs/heads/rewritten");

      expectEqual(answer, publishedReceipt(world, approved, authority.grant));

      expectEqual(git.tip(path, approved.ref), project.revision);

      // The stored intent still answers the command with the approved values.
      expectEqual(
        await publish(world, requestFor(world), authority),
        publishedReceipt(world, approved, authority.grant),
      );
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
  function preview(world: World, request: PublicationRequest, authority: OwnerAuthority) {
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
    async function refuseEndedGrant({ laterWrite }) {
      const world = await openWorld();

      const request = requestFor(world);

      const authority = await approve(world, request);

      const { write } = writeAfterProbe(world, authority, laterWrite(authority));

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

      expectUntouchedRemote(world.git.refs(world.path), world);
    },
  );

  test(
    "sends nothing when the approval is revoked after the probe of the push",
    /** `keepGrant` is the control. */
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

      expectUntouchedRemote(world.git.refs(world.path), world);
    },
  );

  /** Replace the recorded routes at one moment of the last check of a marked request. */
  function reroutingStore(
    authority: OwnerAuthority,
    recorded: PublicationRoute[],
    laterRoutes: readonly PublicationRoute[],
    joinWithCheck: LastCheckMoment["joinWithCheck"],
  ) {
    /** Put the later routes in place of the recorded ones. */
    function reroute() {
      replaceDecisions(recorded, laterRoutes);
    }

    return countingStore(joinWithCheck, reroute, authority);
  }

  test.each(lastCheckMoments)(
    "names a decision withdrawn $moment as disabled and says the operation is stored",
    /** The route is withdrawn after the probe of the push. */
    async function nameWithdrawnRoute({ joinWithCheck }) {
      const world = await openWorld();

      const request = requestFor(world);

      const authority = await approve(world, request);

      const recorded = [routeTo(world)];

      const { store, countChecks } = reroutingStore(authority, recorded, [], joinWithCheck);

      const answer = await publish(world, request, authority, {
        routes: recorded,
        store,
      });

      const rows = await storedRows();

      const checks = countChecks();

      expectHappenedOnce(checks);

      expectRefusedStoredPush(world.git.pushes(), answer, rows, "disabled");

      expectUntouchedRemote(world.git.refs(world.path), world);
    },
  );

  test(
    "names a denied last check and not a decision that is withdrawn right after it",
    /** The check already gave the reason, so the decisions are not read again. */
    async function nameDenialBeforeRoute() {
      const world = await openWorld();

      const request = requestFor(world);

      const authority = await approve(world, request);

      const recorded = [routeTo(world)];

      const { store, countChecks } = reroutingStore(authority, recorded, [], denyThenChange);

      const answer = await publish(world, request, authority, {
        routes: recorded,
        store,
      });

      const rows = await storedRows();

      const checks = countChecks();

      expectHappenedOnce(checks);

      expectRefusedPush(world.git.pushes(), answer, rows, "forbidden");
    },
  );

  test(
    "names the decision when it ends together with a move of the path after the last check passed",
    /** A missing decision is named, although the moved path stops the same push. */
    async function nameDecisionBeforeMove() {
      const { world, request, authority, move } = await movablePush(movedPath);

      const recorded = [routeTo(world)];

      /** Withdraw the decision and move the path in one step. */
      function withdrawAndMove() {
        recorded.length = 0;

        move();
      }

      const answer = await publish(world, request, authority, {
        routes: recorded,
        store: storeCheckedBy(checkThenChange(withdrawAndMove), authority),
      });

      const rows = await storedRows();

      expectRefusedStoredPush(world.git.pushes(), answer, rows, "disabled");
    },
  );

  /** Require a receipt that does not say whether the operation is stored. */
  function expectNoStoredFlag(receipt: unknown) {
    expect(receipt).not.toHaveProperty("stored");
  }

  test(
    "names the destination when the alias leaves the configuration after the last check passed",
    /** The decision stays recorded, so only the destination can be the reason. */
    async function nameDroppedAlias() {
      const world = await openWorld();

      const request = requestFor(world);

      const authority = await approve(world, request);

      /** Remove the alias of the destination. */
      function drop() {
        dropDestination(world);
      }

      const answer = await publish(world, request, authority, {
        store: storeCheckedBy(checkThenChange(drop), authority),
      });

      const rows = await storedRows();

      expectRefusedPush(world.git.pushes(), answer, rows, "destination");

      expectNoStoredFlag(answer);
    },
  );

  test(
    "names a last check that the database fails as unconfirmed and sends nothing",
    /** The revoked approval is the control, because only a denied authority says "forbidden". */
    async function nameFailedCheck() {
      const world = await openWorld();

      const request = requestFor(world);

      const authority = await approve(world, request);

      const answer = await publish(world, request, authority, {
        store: storeCheckedBy(failingStatement, authority),
      });

      const rows = await storedRows();

      expectRefusedPush(world.git.pushes(), answer, rows, "unconfirmed");

      expectUntouchedRemote(world.git.refs(world.path), world);
    },
  );

  test.each(lastCheckMoments)(
    "publishes once when an equal decision is recorded again $moment",
    /** The replacement happens at the same moment as a withdrawal. */
    async function publishAcrossEqualRoute({ joinWithCheck }) {
      const world = await openWorld();

      const request = requestFor(world);

      const authority = await approve(world, request);

      const recorded = [routeTo(world)];

      const { store, countChecks } = reroutingStore(
        authority,
        recorded,
        [routeTo(world)],
        joinWithCheck,
      );

      const answer = await publish(world, request, authority, {
        routes: recorded,
        store,
      });

      const checks = countChecks();

      const published = publishedReceipt(world, request.update, authority.grant);

      expectHappenedOnce(checks);

      expectOnePublishedPush(world.git.pushes(), answer, published);
    },
  );

  /** Publish without a decision and receive what the audit gained. */
  async function publishWithoutDecision() {
    const world = await openWorld();

    const request = requestFor(world);

    const authority = await approve(world, request);

    const sql = await database().runPromise(SqlClient.SqlClient);

    const auditIds = sql`select id from tessera_audit`;

    const before = await database().runPromise(auditIds);

    await publish(world, request, authority, {
      routes: [],
    });

    const after = await database().runPromise(auditIds);

    const entries = await deniedEntries(database);

    const { intent } = Result.getOrThrow(publicationPlan(world.host.directory, request));

    return {
      intent,
      added: after.length - before.length,
      entries,
    };
  }

  /** Require one new audit entry, which denies the approval of the planned push. */
  function expectAuditedOnce({
    intent,
    added,
    entries,
  }: Awaited<ReturnType<typeof publishWithoutDecision>>) {
    expectEqual(added, 1);

    expectEqual(entries, [
      {
        actor_id: intent.actorId,
        action: intent.action,
        target: intent.destination.alias,
        event: "write",
        result: "denied",
        reason: "approval",
      },
    ]);
  }

  test(
    "audits a push without a decision once, with its actor, action and repository",
    /** `publishAfterDisabledRoute` shows that the approval stays usable. */
    async function auditMissingRoute() {
      const observed = await publishWithoutDecision();

      expectAuditedOnce(observed);
    },
  );

  /** Build and prepare the push adapter of one publication, outside of any host operation. */
  async function preparedDelivery() {
    const world = await openWorld();

    const request = requestFor(world);

    const authority = await approve(world, request);

    const plan = Result.getOrThrow(publicationPlan(world.host.directory, request));

    const lifetime = Effect.runSync(Scope.make());

    /** Remove the private repository of the push. */
    function close() {
      return Effect.runPromise(Scope.close(lifetime, Exit.void));
    }

    onTestFinished(close);

    const adapter = pushDelivery(
      {
        request,
        plan,
        services: servicesFor(world, authority),
      },
      lifetime,
    );

    await Effect.runPromise(adapter.prepare ?? Effect.void);

    const attempt = {
      intent: plan.intent,
      operationId: authority.grant,
      attempt: 1,
    };

    /** Send the one attempt with this answer of the last check. */
    function send(mayStillSend: Effect.Effect<boolean>) {
      const call = adapter.dispatch(attempt, plan.payload, mayStillSend, keepNothing);

      return Effect.runPromise(Effect.result(call));
    }

    return {
      world,
      send,
    };
  }

  /** Name a reply of the adapter by its refusal, its effect or its failure. */
  function replyName(result: Result.Result<HostReply, HostUnknown>) {
    if (Result.isFailure(result)) {
      return result.failure._tag;
    }

    const reply = result.success;

    return reply === "refused" ? reply : reply.effectId;
  }

  /** Describe one lone call of the push adapter. */
  type LoneDispatch = {
    /** Name the answer of the last check in the title. */
    readonly check: string;

    /** Give the answer of the last check. */
    readonly allowed: boolean;

    /** Name the expected reply for the accepted commit. */
    readonly reply: (world: World) => string;

    /** Count the pushes that reach the server. */
    readonly pushes: number;
  };

  /** Name the effect of the push of the accepted commit. */
  function pushEffect({ project }: World) {
    return `push:${project.revision}`;
  }

  /** Name the reply of a refusal, because nothing else sends. */
  function refusedReply() {
    return "refused";
  }

  const loneDispatches: readonly LoneDispatch[] = [
    {
      check: "allows",
      allowed: true,
      reply: pushEffect,
      pushes: 1,
    },
    {
      check: "denies",
      allowed: false,
      reply: refusedReply,
      pushes: 0,
    },
  ];

  /** Describe the reply of one call and the pushes that reached the server. */
  type LoneAnswer = {
    /** Name the reply. */
    readonly reply: string;

    /** Count the pushes. */
    readonly pushes: number;
  };

  /** Require the reply and the number of pushes of the row. */
  function expectLoneAnswer(observed: LoneAnswer, expected: LoneAnswer) {
    expectEqual(observed.reply, expected.reply);

    expectEqual(observed.pushes, expected.pushes);
  }

  test.each(loneDispatches)(
    "answers a lone dispatch by its own push when the last check $check",
    /** The control of two calls that overlap. */
    async function answerLoneDispatch({ allowed, reply, pushes }) {
      const { world, send } = await preparedDelivery();

      const answered = replyName(await send(Effect.succeed(allowed)));

      const observed = {
        reply: answered,
        pushes: world.git.pushes(),
      };

      expectLoneAnswer(observed, {
        reply: reply(world),
        pushes,
      });
    },
  );

  /**
   * Prepare a push, move the configuration and the Git remote together to another repository, and
   * send the one attempt that the check allows.
   */
  async function sendAfterMove() {
    const { world, send } = await preparedDelivery();

    serveMovedRepository(world);

    // Only the comparison with the approved address can then refuse the push.
    world.project.movePushUrl(remote, `${world.git.origin}/${movedPath.join("/")}.git`);

    const requestsBefore = world.git.requests().length;

    Object.assign(world.host, {
      directory: remapped(world, {
        path: movedPath,
      }).host.directory,
    });

    const reply = replyName(await send(Effect.succeed(true)));

    return {
      world,
      requestsBefore,
      reply,
    };
  }

  /** Describe what one attempt left behind after the path had moved. */
  type AttemptAfterMove = {
    /** Name the reply. */
    readonly reply: string;

    /** Count the pushes that reached the Git server. */
    readonly pushes: number;

    /** Count the Git requests until the end of the call. */
    readonly requests: number;

    /** Count the Git requests before the path was replaced. */
    readonly requestsBefore: number;
  };

  /** Require a refusing reply, no push and no Git request since the move. */
  function expectRefusedBeforeContact({
    reply,
    pushes,
    requests,
    requestsBefore,
  }: AttemptAfterMove) {
    expectEqual(reply, "refused");

    expectEqual(pushes, 0);

    expectNoLaterRequest(requests, requestsBefore);
  }

  // The row "allows" of the lone dispatches is the control: without a move, the same call pushes.
  test(
    "sends nothing when the configured path moves between preparation and dispatch",
    /** The destination is compared again before anything is contacted. */
    async function refuseMovedBeforeDispatch() {
      const { world, requestsBefore, reply } = await sendAfterMove();

      const observed = {
        reply,
        pushes: world.git.pushes(),
        requests: world.git.requests().length,
        requestsBefore,
      };

      expectRefusedBeforeContact(observed);
    },
  );

  /** Overlap a dispatch with a second one in its last check, and receive what both calls left. */
  async function overlapDispatches() {
    const { world, send } = await preparedDelivery();

    const asked = Promise.withResolvers<void>();

    const released = Promise.withResolvers<void>();

    /** Report that the first call asks, and hold its answer back. */
    async function holdAnswer() {
      asked.resolve();

      await released.promise;

      return true;
    }

    const first = send(Effect.promise(holdAnswer));

    // A call that ends without asking would otherwise leave the test waiting.
    await Promise.race([asked.promise, first]);

    let secondQuestions = 0;

    /** Count a question of the second call, and allow its push. */
    function allowCounted() {
      secondQuestions += 1;

      return true;
    }

    const second = send(Effect.sync(allowCounted));

    // Nothing reports a second call that waits for the first, so only a time limit can end the test.
    // It measures nothing, so it is far above the time of a push on a loaded machine.
    const secondBeforeRelease = await Promise.race([second, sleep(20_000, null)]);

    released.resolve();

    const firstReply = replyName(await first);

    const secondReply = replyName(await second);

    return {
      world,
      secondBeforeRelease,
      firstReply,
      secondReply,
      secondQuestions,
    };
  }

  /** Require one push by the first dispatch and the still open answer for the second one. */
  function expectFirstPushKept({
    world,
    secondBeforeRelease,
    firstReply,
    secondReply,
    secondQuestions,
  }: Awaited<ReturnType<typeof overlapDispatches>>) {
    expect(secondBeforeRelease).not.toBeNull();

    expectEqual(firstReply, pushEffect(world));

    // The second call finds the push started before it would ask for the authority, so it reports
    // the shared answer, which is still open.
    expectEqual(secondReply, "HostUnknown");

    expectEqual(secondQuestions, 0);

    // The second call would have been allowed, so one push proves that it sent nothing.
    expectEqual(world.git.pushes(), 1);

    expectEqual(world.git.tip(world.path, feature), world.project.revision);
  }

  test(
    "keeps the push of a dispatch that a second one overlaps in its last check",
    /** A "refused" of the second call would mark the operation absent before the first push. */
    async function keepOverlappedPush() {
      const observed = await overlapDispatches();

      expectFirstPushKept(observed);
    },
    60_000,
  );

  /** Let two dispatches of one delivery inspect at the same time, and allow every question. */
  async function inspectTogether() {
    const { world, send } = await preparedDelivery();

    let questions = 0;

    /** Count a question of either call, and allow its push. */
    function allowCounted() {
      questions += 1;

      return true;
    }

    // Neither call reads the branches until the other one asks for them too.
    world.git.holdListings(2);

    const results = await Promise.all([
      send(Effect.sync(allowCounted)),
      send(Effect.sync(allowCounted)),
    ]);

    return {
      world,
      replies: results.map(replyName),
      questions,
      pushes: world.git.pushes(),
      tip: world.git.tip(world.path, feature),
    };
  }

  /** Require one question and one push, and no call that reports the push as refused. */
  function expectOnePushOfTwo({
    world,
    replies,
    questions,
    pushes,
    tip,
  }: Awaited<ReturnType<typeof inspectTogether>>) {
    expectEqual(pushes, 1);

    expectEqual(questions, 1);

    expect(replies).not.toContain("refused");

    expectEqual(tip, world.project.revision);
  }

  test(
    "pushes once when two dispatches inspect at the same time",
    /** `keepOverlappedPush` starts the second call only while the first one asks. */
    async function keepSimultaneousPush() {
      const observed = await inspectTogether();

      expectOnePushOfTwo(observed);
    },
    60_000,
  );

  /** Deny the read of one alias between the probe of the push and the push. */
  function readEndingAfterProbe({ git, facts }: World, authority: OwnerAuthority, alias: string) {
    const { read } = ownerServices(facts, authority);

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
          read: readEndingAfterProbe(world, authority, alias),
        }),
        {
          denied: "forbidden",
        },
      );

      expectEqual(world.git.pushes(), 0);

      expectUntouchedRemote(world.git.refs(world.path), world);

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

  // `createThenForward` publishes a fast-forward of two commits without a forgery.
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
          unchecked,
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
        read: readEndingAfterProbe(world, authority, upstream.alias),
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

      const services = ownerServices(facts, authority);

      /** Identify the owner, and deny the facts once a push arrived. */
      function caller(saved: RepositoryBinding): RepositoryCaller {
        const present = services.caller(saved);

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
          unchecked,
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
          unchecked,
        }),
      );
    },
  );

  test(
    "publishes three steps whose middle one adds a file that the tip removes",
    /** The same shape without a private path and without other bytes is the control. */
    async function publishCleanSteps() {
      const world = await openWorld();

      const { tip } = addThenRemove(world, "scratch");

      const request = requestFor(world, newBranchChanges(world.project.base, tip));

      const authority = await approve(world, request);

      expectEqual(
        await publish(world, request, authority),
        publishedReceipt(world, request.update, authority.grant),
      );

      expectEqual(world.git.tip(world.path, feature), tip);
    },
  );

  test(
    "sends nothing when other bytes hide a private file until the push",
    /** Show clean bytes for the middle commit while it is checked, and the real ones to Git. */
    async function refuseHiddenPrivateFile() {
      const world = await openWorld();

      const { first, middle, tip } = addThenRemove(world, ".tessera/local/token.txt");

      const clean = world.project.commitOn(first, {
        second: "Synthetic second step\n",
      });

      const request = requestFor(world, newBranchChanges(world.project.base, tip));

      const authority = await approve(world, request);

      const restore = replaceBytes(world.project.project.root, middle, clean);

      /** Store the real bytes again and keep the approval. */
      function restoreAndApprove() {
        restore();

        return approvalFacts(authority.scope, "operator");
      }

      const { write } = writeAfterProbe(world, authority, Effect.sync(restoreAndApprove));

      expectFields(
        await publish(world, request, authority, {
          write,
        }),
        {
          result: "refused",
          reason: "missing",
          attribution: "none",
        },
      );

      expectEqual(world.git.pushes(), 0);

      expectEqual(world.git.tip(world.path, feature), null);
    },
  );

  test(
    "publishes a change whose base another branch of the fork contains",
    /** The branch has a real descendant of the base. */
    async function publishOnContainedBase() {
      const world = await openWorld();

      const { git, path, project } = world;

      const { changes, child, descendant } = acceptOnUnpublishedBase(world);

      git.seed(path, project.project.root, descendant, "refs/heads/other");

      const request = requestFor(world, changes);

      const authority = await approve(world, request);

      expectEqual(
        await publish(world, request, authority),
        publishedReceipt(world, request.update, authority.grant),
      );

      expectEqual(git.tip(path, feature), child);
    },
  );

  test(
    "sends nothing when a replaced branch tip makes the base seem published",
    /** The project shows a descendant of the base where the fork has an unrelated commit. */
    async function refuseReplacedTip() {
      const world = await openWorld();

      const { git, path, project } = world;

      const { root } = project.project;

      const { changes, descendant } = acceptOnUnpublishedBase(world);

      git.seed(path, root, project.other, "refs/heads/other");

      const request = requestFor(world, changes);

      const authority = await approve(world, request);

      replaceBytes(root, project.other, descendant);

      expectFields(await publish(world, request, authority), {
        result: "refused",
        reason: "base",
        attribution: "none",
      });

      expectEqual(git.pushes(), 0);

      expectEqual(git.tip(path, feature), null);
    },
  );

  test(
    "sends the approved commit although the project replaces it after the copy",
    /** The first lookup of the destination comes after the copy and before the branches. */
    async function publishCopiedCommit() {
      const world = await openWorld();

      const { servers, git, path, project } = world;

      const { root } = project.project;

      const request = requestFor(world);

      const authority = await approve(world, request);

      /** Replace the commit in the project, then report the destination as configured. */
      function replaceThenReport() {
        replaceBytes(root, project.revision, project.other);

        return identityReport(samplePath, servers.first.repositoryId);
      }

      servers.first.answerWith(routes.github.repository(samplePath), replaceThenReport);

      expectEqual(
        await publish(world, request, authority),
        publishedReceipt(world, request.update, authority.grant),
      );

      expectEqual(git.tip(path, feature), project.revision);

      expectEqual(
        readFileSync(looseObject(root, project.revision)),
        readFileSync(looseObject(root, project.other)),
      );
    },
  );

  /** Read the refused writes and outcomes of one request. */
  async function hostRefusals({ requestId }: PublicationRequest) {
    const sql = await database().runPromise(SqlClient.SqlClient);

    return database().runPromise(
      sql`select actor_id,event,result,reason from tessera_audit
        where request_id=${requestId} and event in ('write','result') order by id`,
    );
  }

  test.each(sides)(
    "denies the outcome when the $side grant ends in the look after the push",
    /** Return the grant and receive the stored outcome without another push. */
    async function denyEndedLook({ alias }) {
      const world = await openWorld();

      const { servers, git, facts } = world;

      const request = requestFor(world);

      const authority = await approve(world, request);

      /** End the read grant of one side. */
      function revoke() {
        facts.readable.delete(alias);
      }

      const countLooks = duringLaterLook(world, revoke);

      const denied = await publish(world, request, authority);

      const refusals = await hostRefusals(request);

      const rows = await storedRows();

      expectEqual(denied, {
        denied: "forbidden",
      });

      expectEqual(countLooks() > 0, true);

      expectEqual(refusals, [
        {
          actor_id: owner,
          event: "result",
          result: "denied",
          reason: "forbidden",
        },
      ]);

      expectFields(rows, [
        {
          state: "observed",
        },
      ]);

      // The later lookups keep the returned grant.
      serveRepository(servers, "github", samplePath, servers.first.repositoryId);

      facts.readable.add(alias);

      const restored = await publish(world, request, authority);

      expectEqual(restored, publishedReceipt(world, request.update, authority.grant));

      expectEqual(git.pushes(), 1);
    },
  );

  test(
    "returns the receipt when the grants hold in the look after the push",
    /** Notice the same lookup as the ended grants and change nothing. */
    async function keepGrantsInLook() {
      const world = await openWorld();

      const request = requestFor(world);

      const authority = await approve(world, request);

      /** Leave the grants as they are. */
      function keepGrants() {}

      const countLooks = duringLaterLook(world, keepGrants);

      const answer = await publish(world, request, authority);

      const refusals = await hostRefusals(request);

      expectEqual(answer, publishedReceipt(world, request.update, authority.grant));

      expectEqual(countLooks() > 0, true);

      expectEqual(refusals, []);
    },
  );
}

postgresSuite("branch publication", testPublications);
