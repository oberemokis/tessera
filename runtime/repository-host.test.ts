import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { inspect } from "node:util";
import { expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Redacted, Result, SchemaIssue, type Scope } from "effect";
import { TestClock } from "effect/testing";
import {
  createDirectory,
  decodeRepositoryBinding,
  parseReference,
  type ReadChange,
  type RepositoryInstance,
  type RepositoryMapping,
  type RepositoryReference,
} from "../core/repository.ts";
import { inspectHostBudget } from "../orchestration/preflight.ts";
import { AccessDenied } from "../policies/access.ts";
import { createRegistry, resolveBinding, type Registration } from "./adapters.ts";
import { github } from "./github.ts";
import { gitlab } from "./gitlab.ts";
import {
  confirmRepository,
  lookupRepository,
  repositoryContract,
  repositoryMeasures,
  repositoryUsage,
  useSavedCredential,
  writeWithSaved,
  type ReadRefusal,
  type RepositoryCaller,
  type RepositoryHost,
  type RepositoryLookup,
  type RepositoryProvider,
  type RepositoryRefusal,
  type RepositoryWork,
  type SavedCredential,
  type VerifiedWrite,
  type WriteAnswer,
  type WriteRequest,
} from "./repository-host.ts";
import {
  controlledRepository,
  firstSite,
  redirect,
  repositoryServers,
  routes,
  samplePath,
  sampleNumber,
  secondSite,
  success,
  syntheticToken,
  type Answer,
  type HostOptions,
  type ProviderForm,
  type ReceivedRequest,
} from "./repository-host-fixture.ts";

/** Receive the loopback servers and the host builder of one test. */
type Servers = Effect.Success<ReturnType<typeof repositoryServers>>;

const actorId = "ACTOR-owner";

const projectId = "PROJECT-a";

const stage = "STAGE-review";

const releaseHeader = {
  "x-github-enterprise-version": "3.19.0",
};

const firstAlias: RepositoryReference = {
  kind: "alias",
  alias: firstSite.alias,
};

const firstChange: RepositoryReference = {
  kind: "alias",
  alias: firstSite.alias,
  change: sampleNumber,
};

/** Turn a scenario into a test body with fresh servers that close when it ends. */
function onServers<E>(scenario: (servers: Servers) => Effect.Effect<void, E, Scope.Scope>) {
  /** Open the servers for this run only. */
  return function run() {
    return Effect.scoped(Effect.flatMap(repositoryServers(), scenario));
  };
}

/** Grant one actor of one project the read of one configured repository. */
function grantedFacts(alias: string, project = projectId) {
  const context = {
    actorId,
    projectId: project,
    stageId: stage,
    environment: "preview",
  };

  return {
    ...context,
    resource: {
      projectId: project,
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

/** Identify the caller who may read one alias. */
function callerFor(alias: string) {
  return {
    actorId,
    projectId,
    facts: Effect.succeed(grantedFacts(alias)),
  };
}

/** Ask for one reference on behalf of a caller who may read the given alias. */
function lookupOf(
  reference: RepositoryReference,
  alias: string = firstSite.alias,
): RepositoryLookup {
  return {
    ...callerFor(alias),
    stage,
    reference,
    required: [],
    optional: [],
  };
}

/** Name the limits that a test can set on a stage. */
type StageLimits = {
  /** Limit the requests sent to the host. */
  readonly calls?: number;

  /** Limit the money spent, which no host measures. */
  readonly cost?: number;
};

/** Limit a stage and attach the real inspection of those limits. */
function budgetOf(limits: StageLimits) {
  return {
    limits,
    problem: inspectHostBudget(limits, stage, repositoryMeasures),
  };
}

/** Require a successful operation and return its value. */
function expectAccepted<A, E>(observed: Result.Result<A, E>) {
  expect(observed).toMatchObject({
    _tag: "Success",
  });

  return Result.getOrThrow(observed);
}

/** Require a typed refusal with the given fields. */
function expectRefusal(observed: Result.Result<unknown, unknown>, expected: object) {
  expect(observed).toMatchObject({
    _tag: "Failure",
    failure: expected,
  });
}

/** Run an operation that must succeed. */
function accepted<A, E>(operation: Effect.Effect<A, E>) {
  return Effect.map(Effect.result(operation), expectAccepted<A, E>);
}

/** Run an operation that must be refused. */
function refused<A, E>(operation: Effect.Effect<A, E>, expected: object) {
  /** Compare the outcome with the expected refusal. */
  function compare(result: Result.Result<A, E>) {
    expectRefusal(result, expected);
  }

  return Effect.map(Effect.result(operation), compare);
}

/** Require an exact value. */
function expectEqual(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Require the listed fields of a value. */
function expectFields(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** Require that no marker occurs in a serialized value. */
function expectWithout(observed: string, markers: readonly string[]) {
  for (const marker of markers) {
    expect(observed).not.toContain(marker);
  }
}

/** Receive the part of a logged request that names its target. */
type RequestTarget = {
  /** Receive the request target as sent. */
  readonly path: string;
};

/** Require every request target to stay below the configured API root. */
function expectBelowApiRoot(observed: readonly RequestTarget[]) {
  expect(observed.length).toBeGreaterThan(0);

  for (const { path } of observed) {
    expect(path.startsWith("/custom/api/")).toBe(true);
  }
}

/** Count every request attempt, including one for an address that no server owns. */
function counted(host: RepositoryHost) {
  let attempts = 0;

  const fetch = new Proxy(host.fetch, {
    /** Count the attempt before sending it. */
    apply(target, self, parameters) {
      attempts += 1;

      return Reflect.apply(target, self, parameters);
    },
  });

  return {
    host: {
      ...host,
      fetch,
    },

    /** Read the number of attempts so far. */
    sent: () => attempts,
  };
}

/** Replace the transport with one that reports the abort signal of a request and never answers. */
function unanswered(
  host: RepositoryHost,
  called: Deferred.Deferred<RequestInit["signal"]>,
): RepositoryHost {
  const fetch = new Proxy(host.fetch, {
    /** Report the call, then leave it pending. */
    apply(_target, _self, [, init]: [URL, RequestInit]) {
      Effect.runSync(Deferred.succeed(called, init.signal));

      return new Promise<Response>(
        /** Neither resolve nor reject. */
        function keepPending() {},
      );
    },
  });

  return {
    ...host,
    fetch,
  };
}

/** Read a configured installation of a fixture host. */
function instanceOf(host: RepositoryHost, name: string) {
  const instance = host.directory.instances.get(name);

  if (!instance) {
    throw Error("Missing fixture installation");
  }

  return instance;
}

/** Change the first installation in the directory alone. Its adapter keeps the earlier values. */
function relisted(host: RepositoryHost, changes: Partial<RepositoryInstance>): RepositoryHost {
  const first = {
    ...instanceOf(host, firstSite.instance),
    ...changes,
  };

  const instances = new Map(host.directory.instances).set(firstSite.instance, first);

  return {
    ...host,
    directory: {
      ...host.directory,
      instances,
    },
  };
}

/** Change the first installation in the directory and in the registry alike. */
function readdressed(
  host: RepositoryHost,
  changes: Partial<RepositoryInstance>,
  register: (instance: RepositoryInstance) => Registration<RepositoryProvider> = github,
): RepositoryHost {
  const listed = relisted(host, changes);

  const registry = Result.getOrThrow(
    createRegistry([
      register(instanceOf(listed, firstSite.instance)),
      gitlab(instanceOf(listed, secondSite.instance)),
    ]),
  );

  return {
    ...listed,
    registry,
  };
}

/** Change the configured mapping of the first repository, or add it under another alias. */
function remapped(
  host: RepositoryHost,
  changes: Partial<RepositoryMapping>,
  alias: string = firstSite.alias,
): RepositoryHost {
  const current = host.directory.mappings.get(firstSite.alias);

  if (!current) {
    throw Error("Missing fixture mapping");
  }

  const mappings = new Map(host.directory.mappings).set(alias, {
    ...current,
    ...changes,
    alias,
  });

  return {
    ...host,
    directory: {
      ...host.directory,
      mappings,
    },
  };
}

const exampleInstance: RepositoryInstance = {
  id: "host-a",
  webOrigin: "https://git.example.com",
  apiRoot: "https://git.example.com/api/v3",
  apiVersion: "2022-11-28",
  releases: ["3.19.0"],
  sshHosts: ["ssh.example.com"],
};

const otherInstance: RepositoryInstance = {
  id: "host-b",
  webOrigin: "https://lab.example.com",
  apiRoot: "https://lab.example.com/api/v4",
  apiVersion: "v4",
  releases: ["18.6.0"],
  sshHosts: ["ssh.lab.example.com"],
};

const widgets: RepositoryMapping = {
  alias: "widgets",
  instance: "host-a",
  path: ["acme", "widgets"],
  repositoryId: "101",
  principalId: "11",
};

const gadgets: RepositoryMapping = {
  ...widgets,
  alias: "gadgets",
  path: ["acme", "gadgets"],
  repositoryId: "103",
};

const mirrored: RepositoryMapping = {
  ...widgets,
  alias: "mirrored",
  instance: "host-b",
};

const instances = [exampleInstance, otherInstance];

const mappings = [widgets, gadgets, mirrored];

it.each([
  [
    "a repeated installation ID",
    "Duplicate",
    [
      exampleInstance,
      {
        ...otherInstance,
        id: "host-a",
      },
    ],
    [widgets],
  ],
  [
    "a shared web origin",
    "Duplicate",
    [
      exampleInstance,
      {
        ...otherInstance,
        webOrigin: exampleInstance.webOrigin,
      },
    ],
    mappings,
  ],
  [
    "a shared SSH host",
    "Duplicate",
    [
      exampleInstance,
      {
        ...otherInstance,
        sshHosts: exampleInstance.sshHosts,
      },
    ],
    mappings,
  ],
  [
    "a repeated alias",
    "Duplicate",
    instances,
    [
      widgets,
      {
        ...gadgets,
        alias: "widgets",
      },
    ],
  ],
  [
    "a repeated repository path",
    "Duplicate",
    instances,
    [
      widgets,
      {
        ...widgets,
        alias: "copy",
      },
    ],
  ],
  [
    "a repeated repository ID",
    "Duplicate",
    instances,
    [
      widgets,
      {
        ...gadgets,
        repositoryId: widgets.repositoryId,
      },
    ],
  ],
  [
    "an unknown installation",
    "Invalid",
    instances,
    [
      {
        ...widgets,
        instance: "host-c",
      },
    ],
  ],
  [
    "a missing repository ID",
    "Invalid",
    instances,
    [
      {
        ...widgets,
        repositoryId: undefined,
      },
    ],
  ],
  [
    "a missing principal ID",
    "Invalid",
    instances,
    [
      {
        ...widgets,
        principalId: undefined,
      },
    ],
  ],
  [
    "an ID that is not decimal",
    "Invalid",
    instances,
    [
      {
        ...widgets,
        repositoryId: "R_101",
      },
    ],
  ],
  [
    "a web origin with a path",
    "Invalid",
    [
      {
        ...exampleInstance,
        webOrigin: "https://git.example.com/code",
      },
    ],
    [widgets],
  ],
  [
    "a web origin with user info",
    "Invalid",
    [
      {
        ...exampleInstance,
        webOrigin: "https://user@git.example.com",
      },
    ],
    [widgets],
  ],
  [
    "HTTP outside the loopback",
    "Invalid",
    [
      {
        ...exampleInstance,
        webOrigin: "http://git.example.com",
      },
    ],
    [widgets],
  ],
])(
  "refuse a directory with %s",
  /** The valid directory is accepted, and the one fault alone refuses it. */
  function refuseFaultyDirectory(_name, reason, faultyInstances, faultyMappings) {
    expectAccepted(createDirectory(instances, mappings));

    expectRefusal(createDirectory(faultyInstances, faultyMappings), {
      _tag: "DirectoryRejected",
      reason,
    });
  },
);

/** Recognize the pull request form of a link. */
const readPull: ReadChange = (segments) => {
  if (segments.at(-2) !== "pull") {
    return undefined;
  }

  return {
    path: segments.slice(0, -2),
    number: Number(segments.at(-1)),
  };
};

/** Recognize the merge request form of a link. */
const readMerge: ReadChange = (segments) => {
  if (segments.at(-2) !== "merge_requests") {
    return undefined;
  }

  return {
    path: segments.slice(0, -3),
    number: Number(segments.at(-1)),
  };
};

/** Match a reference against the example directory. */
function parseExample(reference: unknown) {
  const directory = expectAccepted(createDirectory(instances, mappings));

  const readers = new Map([
    ["host-a", readPull],
    ["host-b", readMerge],
  ]);

  return parseReference(directory, reference, readers);
}

/** Refer to a repository by a web link. */
function link(url: string): RepositoryReference {
  return {
    kind: "link",
    url,
  };
}

/** Refer to a repository by a remote that pushes where it fetches, unless told otherwise. */
function remote(fetch: string, ...others: string[]): RepositoryReference {
  return {
    kind: "remote",
    fetch,
    push: [fetch, ...others],
  };
}

const pullLink = "https://git.example.com/acme/widgets/pull/7";

const sshRemote = "git@ssh.example.com:acme/widgets.git";

const widgetsByName: RepositoryReference = {
  kind: "alias",
  alias: "widgets",
};

it.each([
  ["widgets", widgetsByName],
  ["widgets", link(pullLink)],
  ["mirrored", link("https://lab.example.com/acme/widgets/-/merge_requests/7")],
  ["widgets", remote(sshRemote)],
  ["widgets", remote("git@ssh.example.com:acme/widgets")],
  ["widgets", remote("ssh://git@ssh.example.com/acme/widgets.git")],
  ["widgets", remote("ssh://git@ssh.example.com/acme/widgets")],
  ["widgets", remote("https://git.example.com/acme/widgets.git")],
])(
  "resolve a reference to the %s mapping: %o",
  /** Every supported form selects the configured repository. */
  function resolveSupportedForm(alias, reference) {
    expectFields(expectAccepted(parseExample(reference)), {
      mapping: {
        alias,
      },
    });
  },
);

it.each([
  "https://user@git.example.com/acme/widgets/pull/7",
  "https://git.example.com:8443/acme/widgets/pull/7",
  "ftp://git.example.com/acme/widgets/pull/7",
  "https://git.example.com/acme/%77idgets/pull/7",
  "https://git.example.com/acme\\widgets/pull/7",
  "https://git.example.com/acme/widgets/pull/7?tab=files",
  "https://git.example.com/acme/widgets/pull/7#note",
  "https://git.example.com/acme/./widgets/pull/7",
  "https://git.example.com/other/../acme/widgets/pull/7",
  "https://git.example.com/acme//widgets/pull/7",
  "https://git.example.com.evil.test/acme/widgets/pull/7",
  "https://git.example.com@evil.test/acme/widgets/pull/7",
  "https://unknown.test/acme/widgets/pull/7",
  "https://git.example.com/Acme/widgets/pull/7",
  "https://git.example.com/acme/widgets/extra/pull/7",
])(
  "never resolve the link %s",
  /** The plain link resolves, and the altered one selects nothing. */
  function rejectAlteredLink(url) {
    expectAccepted(parseExample(link(pullLink)));

    expectUnresolved(parseExample(link(url)));
  },
);

it.each([
  "git@unknown.test:acme/widgets.git",
  "git@ssh.example.com:acme/../acme/widgets.git",
  "git@ssh.example.com:Acme/widgets.git",
  "ssh://git@ssh.example.com:2222/acme/widgets.git",
  "https://user:secret@git.example.com/acme/widgets.git",
])(
  "never resolve the remote %s",
  /** The plain remote resolves, and the altered one selects nothing. */
  function rejectAlteredRemote(url) {
    expectAccepted(parseExample(remote(sshRemote)));

    expectUnresolved(parseExample(remote(url)));
  },
);

/** Require a refusal that selects no repository. */
function expectUnresolved(observed: ReturnType<typeof parseExample>) {
  expectRefusal(observed, {
    _tag: "ReferenceRejected",
    reason: expect.stringMatching(/^(Malformed|Unregistered)$/u),
  });
}

it.each([
  ["another mapping", "git@ssh.example.com:acme/gadgets.git"],
  ["another installation", "git@ssh.lab.example.com:acme/widgets.git"],
  ["nothing", "git@unknown.test:acme/widgets.git"],
])(
  "report a conflict when one push address leads to %s",
  /** A push address must name the repository that is fetched. */
  function rejectDivergentPush(_name, push) {
    expectAccepted(parseExample(remote(sshRemote)));

    expectRefusal(parseExample(remote(sshRemote, push)), {
      _tag: "ReferenceRejected",
      reason: "Conflict",
    });
  },
);

it.each<[string, unknown]>([
  [
    "a remote with no push address",
    {
      kind: "remote",
      fetch: sshRemote,
      push: [],
    },
  ],
  [
    "a reference of an unknown kind",
    {
      kind: "path",
      alias: "widgets",
    },
  ],
  [
    "an unknown field beside a valid alias",
    {
      kind: "alias",
      alias: "widgets",
      extra: true,
    },
  ],
  [
    "an alias reference without its alias",
    {
      kind: "alias",
    },
  ],
  ["a value that is not an object", "widgets"],
])(
  "refuse %s as malformed",
  /** The plain references resolve, and a wrong form is refused before it is matched. */
  function rejectMalformedReference(_name, reference) {
    expectAccepted(parseExample(widgetsByName));

    expectAccepted(parseExample(remote(sshRemote)));

    expectRefusal(parseExample(reference), {
      _tag: "ReferenceRejected",
      reason: "Malformed",
    });
  },
);

it.live(
  "bind an alias, a change link and a remote on both providers to verified identities",
  onServers(
    Effect.fn(
      /** Every reference form on both providers yields the identities below the API root. */
      function* bindEveryReference(servers) {
        const host = servers.host();

        const sites = [
          {
            site: firstSite,
            server: servers.first,
            version: "2022-11-28",
            release: "3.19.0",
            page: "pull",
          },
          {
            site: secondSite,
            server: servers.second,
            version: "v4",
            release: "18.6.0",
            page: "-/merge_requests",
          },
        ];

        for (const { site, server, version, release, page } of sites) {
          const identities = {
            alias: site.alias,
            binding: {
              adapter: site.instance,
            },
            apiVersion: version,
            release,
            repositoryId: server.repositoryId,
            principalId: server.principalId,
          };

          const references: RepositoryReference[] = [
            {
              kind: "alias",
              alias: site.alias,
            },
            remote(`git@${site.instance}.ssh.test:${samplePath.join("/")}.git`),
          ];

          for (const reference of references) {
            const found = yield* accepted(lookupRepository(host, lookupOf(reference, site.alias)));

            expectFields(found, identities);
          }

          const url = `${server.origin}/${samplePath.join("/")}/${page}/${sampleNumber}`;

          const changed = yield* accepted(lookupRepository(host, lookupOf(link(url), site.alias)));

          expectFields(changed, {
            ...identities,
            object: {
              kind: "change",
              number: sampleNumber,
              sourceRepositoryId: server.forkId,
              targetRepositoryId: server.repositoryId,
            },
          });
        }

        expectBelowApiRoot(servers.first.requests());

        expectBelowApiRoot(servers.second.requests());
      },
    ),
  ),
);

it.live(
  "keep the same path and number on two origins apart",
  onServers(
    Effect.fn(
      /** Each lookup of the same change reaches only the server of its installation. */
      function* separateEqualPaths(servers) {
        yield* accepted(lookupRepository(servers.host(), lookupOf(firstChange)));

        expectEqual(servers.second.requests(), []);

        const sent = servers.first.requests().length;

        const reference: RepositoryReference = {
          kind: "alias",
          alias: secondSite.alias,
          change: sampleNumber,
        };

        const found = yield* accepted(
          lookupRepository(servers.host(), lookupOf(reference, secondSite.alias)),
        );

        expectFields(found, {
          repositoryId: servers.second.repositoryId,
        });

        expectEqual(servers.first.requests().length, sent);
      },
    ),
  ),
);

it.live.each<NonNullable<HostOptions["first"]>>(["github", "gitlab", "controlled"])(
  "record the registry's binding of the stage for %s",
  /** One workflow function serves every provider. */
  function recordStageBinding(form) {
    return onServers(
      Effect.fn(
        /** The saved binding matches the one that the registry resolves for the stage. */
        function* compareWithResolvedBinding(servers) {
          const host = servers.host({
            first: form,
          });

          const found = yield* accepted(lookupRepository(host, lookupOf(firstAlias)));

          const { origin: _origin, ...resolved } = Result.getOrThrow(
            resolveBinding(host.registry, {
              stage,
              contract: repositoryContract,
              explicit: {
                adapter: firstSite.instance,
                from: ["test"],
              },
              required: [],
              optional: [],
            }),
          );

          expectFields(found.binding, resolved);
        },
      ),
    )();
  },
);

it.live(
  "block a missing required capability before any secret, but record a missing optional one",
  onServers(
    Effect.fn(
      /** An optional gap is recorded, and a required one stops before any secret or request. */
      function* compareRequiredAndOptional(servers) {
        const { host, sent } = counted(
          servers.host({
            first: "controlled",
          }),
        );

        const found = yield* accepted(
          lookupRepository(host, {
            ...lookupOf(firstAlias),
            optional: [repositoryUsage.capability],
          }),
        );

        expectFields(found.binding, {
          gaps: [repositoryUsage.capability],
        });

        const before = [sent(), servers.secretReads()];

        yield* refused(
          lookupRepository(host, {
            ...lookupOf(firstAlias),
            required: [repositoryUsage.capability],
          }),
          {
            _tag: "BindingFailure",
            reason: "Unsupported",
          },
        );

        expectEqual([sent(), servers.secretReads()], before);
      },
    ),
  ),
);

/** Pair the host and the request of one lookup. */
type Attempt = {
  /** Supply the trusted side of the lookup. */
  readonly host: RepositoryHost;

  /** Supply what is asked for. */
  readonly request: RepositoryLookup;
};

/** Describe the one fault that turns an accepted lookup into a refused one. */
type Fault = {
  /** Name the fault. */
  readonly name: string;

  /** Select the wire format of the first installation. */
  readonly form?: "controlled";

  /** Introduce the fault into an accepted attempt. */
  readonly spoil: (attempt: Attempt, servers: Servers) => Attempt;

  /** Receive the fields of the refusal. */
  readonly expected: object;
};

/** Set one variable of the sending process. */
function withEnvironment(name: string, value: string) {
  /** Keep the request and weaken the transport. */
  return function spoil({ host, request }: Attempt): Attempt {
    return {
      request,
      host: {
        ...host,
        environment: {
          [name]: value,
        },
      },
    };
  };
}

const unsafeTransport = {
  _tag: "RepositoryFailure",
  reason: "UnsafeTransport",
};

const misconfigured = {
  _tag: "RepositoryFailure",
  reason: "Misconfigured",
};

const faults: Fault[] = [
  {
    name: "an unregistered origin",
    /** Point the link at the server that no directory lists. */
    spoil: ({ host, request }, servers) => ({
      host,
      request: {
        ...request,
        reference: link(`${servers.unapproved.origin}/acme/widgets/pull/7`),
      },
    }),
    expected: {
      _tag: "ReferenceRejected",
      reason: "Unregistered",
    },
  },
  {
    name: "a push conflict",
    /** Push to the other installation. */
    spoil: ({ host, request }) => ({
      host,
      request: {
        ...request,
        reference: remote(
          "git@host-a.ssh.test:acme/widgets.git",
          "git@host-b.ssh.test:acme/widgets.git",
        ),
      },
    }),
    expected: {
      _tag: "ReferenceRejected",
      reason: "Conflict",
    },
  },
  {
    name: "a denied scope",
    /** Grant only the other alias. */
    spoil: ({ host, request }) => ({
      host,
      request: {
        ...request,
        facts: Effect.succeed(grantedFacts(secondSite.alias)),
      },
    }),
    expected: {
      _tag: "AccessDenied",
    },
  },
  {
    name: "an alias granted to another project",
    /** Grant the alias elsewhere. */
    spoil: ({ host, request }) => ({
      host,
      request: {
        ...request,
        facts: Effect.succeed(grantedFacts(firstSite.alias, "PROJECT-b")),
      },
    }),
    expected: {
      _tag: "AccessDenied",
    },
  },
  {
    name: "an HTTP proxy variable",
    spoil: withEnvironment("HTTP_PROXY", "http://proxy.example.test:8080"),
    expected: unsafeTransport,
  },
  {
    name: "an HTTPS proxy variable",
    spoil: withEnvironment("HTTPS_PROXY", "http://proxy.example.test:8080"),
    expected: unsafeTransport,
  },
  {
    name: "a proxy variable for every protocol",
    spoil: withEnvironment("ALL_PROXY", "http://proxy.example.test:8080"),
    expected: unsafeTransport,
  },
  {
    name: "a lowercase proxy variable for every protocol",
    spoil: withEnvironment("all_proxy", "http://proxy.example.test:8080"),
    expected: unsafeTransport,
  },
  {
    name: "a lowercase HTTP proxy variable",
    spoil: withEnvironment("http_proxy", "http://proxy.example.test:8080"),
    expected: unsafeTransport,
  },
  {
    name: "disabled certificate checks",
    spoil: withEnvironment("NODE_TLS_REJECT_UNAUTHORIZED", "0"),
    expected: unsafeTransport,
  },
  {
    name: "another setting of the certificate checks",
    spoil: withEnvironment("NODE_TLS_REJECT_UNAUTHORIZED", "false"),
    expected: unsafeTransport,
  },
  {
    name: "requests printed as commands",
    spoil: withEnvironment("BUN_CONFIG_VERBOSE_FETCH", "curl"),
    expected: unsafeTransport,
  },
  {
    name: "printed requests",
    spoil: withEnvironment("BUN_CONFIG_VERBOSE_FETCH", "1"),
    expected: unsafeTransport,
  },
  {
    name: "an HTTP API root outside the loopback",
    /** Send the credential in clear text. */
    spoil: ({ host, request }) => ({
      request,
      host: readdressed(host, {
        apiRoot: "http://api.example.test/api",
      }),
    }),
    expected: unsafeTransport,
  },
  {
    name: "a controlled adapter outside the loopback",
    form: "controlled",
    /** Serve a real address with an adapter that only fixtures exercised. */
    spoil: ({ host, request }) => ({
      request,
      host: readdressed(
        host,
        {
          apiRoot: "https://api.example.test/api",
        },
        controlledRepository,
      ),
    }),
    expected: {
      _tag: "RepositoryFailure",
      reason: "Untested",
    },
  },
  {
    name: "a GitHub adapter at an untested installation",
    /** Serve an Enterprise Server, whose reserved domain no resolver answers. */
    spoil({ host, request }) {
      return {
        request,
        host: readdressed(host, {
          webOrigin: "https://github.example.test",
          apiRoot: "https://github.example.test/api/v3",
        }),
      };
    },
    expected: {
      _tag: "RepositoryFailure",
      reason: "Untested",
    },
  },
  {
    name: "an adapter registered for another API root",
    /** List the second server, which would then receive the first installation's token. */
    spoil: ({ host, request }, servers) => ({
      request,
      host: relisted(host, {
        apiRoot: servers.second.apiRoot,
      }),
    }),
    expected: misconfigured,
  },
  {
    name: "an adapter registered for another web origin",
    /** List GitHub's own origin, while the adapter keeps the loopback one. */
    spoil: ({ host, request }) => ({
      request,
      host: relisted(host, {
        webOrigin: "https://github.com",
      }),
    }),
    expected: misconfigured,
  },
  {
    name: "an adapter registered for another API version",
    /** List a newer version than the adapter was built for. */
    spoil: ({ host, request }) => ({
      request,
      host: relisted(host, {
        apiVersion: "2026-03-10",
      }),
    }),
    expected: misconfigured,
  },
  {
    name: "an unmeasurable required budget",
    /** Limit the cost, which no host measures. */
    spoil: ({ host, request }) => ({
      host,
      request: {
        ...request,
        budget: budgetOf({
          cost: 1,
        }),
      },
    }),
    expected: {
      _tag: "HostBudgetRefused",
      reason: "UnmeasurableBudget",
      stage,
    },
  },
];

it.live.each(faults)(
  "send nothing and read no secret for $name",
  /** The unaltered attempt succeeds, and the one fault stops it before any effect. */
  function refuseBeforeEffects({ form, spoil, expected }) {
    return onServers(
      Effect.fn(
        /** The fault refuses the accepted attempt without a secret read or a request. */
        function* spoilAcceptedAttempt(servers) {
          const { host, sent } = counted(
            servers.host({
              first: form ?? "github",
            }),
          );

          const attempt = {
            host,
            request: lookupOf(firstAlias),
          };

          yield* accepted(lookupRepository(attempt.host, attempt.request));

          const before = [sent(), servers.secretReads()];

          const spoiled = spoil(attempt, servers);

          yield* refused(lookupRepository(spoiled.host, spoiled.request), expected);

          expectEqual([sent(), servers.secretReads()], before);
        },
      ),
    )();
  },
);

it.live(
  "complete a lookup while the variables that weaken transport are empty",
  onServers(
    Effect.fn(
      /** Only a set value refuses, so an ordinary variable and empty texts change nothing. */
      function* lookUpWithEmptyVariables(servers) {
        const attempt: Attempt = {
          host: {
            ...servers.host(),
            environment: {
              HOME: "/home/tessera",
              BUN_CONFIG_VERBOSE_FETCH: "",
              HTTP_PROXY: "",
              NODE_TLS_REJECT_UNAUTHORIZED: "",
            },
          },
          request: lookupOf(firstAlias),
        };

        const found = yield* accepted(lookupRepository(attempt.host, attempt.request));

        expectFields(found, {
          repositoryId: servers.first.repositoryId,
        });
      },
    ),
  ),
);

it.live(
  "never follow a redirect",
  onServers(
    Effect.fn(
      /** A redirected account request is refused, and its target receives nothing. */
      function* redirectPrincipal(servers) {
        const host = servers.host();

        yield* accepted(lookupRepository(host, lookupOf(firstAlias)));

        const target = servers.unapproved.apiRoot + routes.github.principal;

        servers.first.answer(routes.github.principal, redirect(target));

        yield* refused(lookupRepository(host, lookupOf(firstAlias)), {
          reason: "Redirected",
        });

        expectEqual(servers.unapproved.requests(), []);
      },
    ),
  ),
);

it.live.each<[string, string, Answer]>([
  [
    "repository",
    routes.github.repository(samplePath),
    success({
      id: 999,
      full_name: samplePath.join("/"),
    }),
  ],
  [
    "principal",
    routes.github.principal,
    success(
      {
        id: 99,
      },
      releaseHeader,
    ),
  ],
])(
  "stop before the change when the host names another %s",
  /** A foreign identity ends the lookup. */
  function rejectForeignIdentity([reason, route, answer]) {
    return onServers(
      Effect.fn(
        /** A replaced identity is denied before the pull request is read. */
        function* replaceIdentity(servers) {
          const host = servers.host();

          yield* accepted(lookupRepository(host, lookupOf(firstChange)));

          const before = servers.first.requests().length;

          servers.first.answer(route, answer);

          yield* refused(lookupRepository(host, lookupOf(firstChange)), {
            _tag: "RepositoryDenied",
            reason,
          });

          const later = servers.first.requests().slice(before);

          expectWithout(JSON.stringify(later), ["/pulls/"]);
        },
      ),
    )();
  },
);

/** Hold the grant of the first repository, which a test can withdraw. */
function revocableGrant() {
  let granted = true;

  /** Read the current grant. */
  function currentFacts() {
    return granted
      ? Effect.succeed(grantedFacts(firstSite.alias))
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
    facts: Effect.suspend(currentFacts),
    revoke,
  };
}

/** Describe one read in GitLab's format and an answer that is refused even with a grant. */
type RefusedAnswer = {
  /** Name the read. */
  readonly name: string;

  /** Name the route of the read below the API root. */
  readonly route: string;

  /** Supply the answer that a lookup never accepts. */
  readonly answer: Answer;
};

const refusedAnswers: RefusedAnswer[] = [
  {
    name: "release",
    route: routes.gitlab.release,
    answer: success({
      version: "1.2.3",
      revision: "0000000",
    }),
  },
  {
    name: "account",
    route: routes.gitlab.principal,
    answer: success({
      id: 99,
    }),
  },
  {
    name: "repository",
    route: routes.gitlab.repository(samplePath),
    answer: success({
      id: 999,
    }),
  },
  {
    name: "hidden repository",
    route: routes.gitlab.repository(samplePath),
    answer: statusOnly(404),
  },
  {
    name: "change",
    route: routes.gitlab.change(samplePath, sampleNumber),
    answer: gitlabMerge({
      source: "102",
      target: "999",
    }),
  },
];

/** Name the request targets of a GitLab change lookup up to and including one route. */
function targetsThrough(servers: Servers, last: string) {
  const reads = [
    routes.gitlab.release,
    routes.gitlab.principal,
    routes.gitlab.repository(samplePath),
    routes.gitlab.change(samplePath, sampleNumber),
  ];

  const { pathname } = new URL(servers.first.apiRoot);

  /** Place a route below the API root. */
  function belowRoot(route: string) {
    return pathname + route;
  }

  return reads.slice(0, reads.indexOf(last) + 1).map(belowRoot);
}

it.live.each(refusedAnswers)(
  "deny the lookup and send nothing further when access is revoked during the $name answer",
  /** A grant withdrawn during a read outranks what the read returns. */
  function denyRevokedLookup({ route, answer }) {
    return onServers(
      Effect.fn(
        /** The granted lookup succeeds, and the revoked one ends with the answered read. */
        function* revokeDuringRead(servers) {
          const host = servers.host({
            first: "gitlab",
          });

          const grant = revocableGrant();

          const request = {
            ...lookupOf(firstChange),
            facts: grant.facts,
          };

          yield* accepted(lookupRepository(host, request));

          const before = servers.first.requests().length;

          /** Withdraw the grant, then send the refused answer. */
          function revokeThenAnswer() {
            grant.revoke();

            return answer;
          }

          servers.first.answerWith(route, revokeThenAnswer);

          yield* refused(lookupRepository(host, request), {
            _tag: "AccessDenied",
          });

          expectEqual(targetsSince(servers, before), targetsThrough(servers, route));
        },
      ),
    )();
  },
);

it.live(
  "refuse a release that the installation does not list",
  onServers(
    Effect.fn(
      /** The listed release is accepted, and another report of the installation is refused. */
      function* reportUnlistedRelease(servers) {
        const request = lookupOf(
          {
            kind: "alias",
            alias: secondSite.alias,
          },
          secondSite.alias,
        );

        yield* accepted(lookupRepository(servers.host(), request));

        servers.second.answer(
          routes.gitlab.release,
          success({
            version: "1.2.3",
            revision: "0000000",
          }),
        );

        yield* refused(lookupRepository(servers.host(), request), {
          reason: "UnsupportedVersion",
        });
      },
    ),
  ),
);

it.live(
  "stop at the call limit without a further request",
  onServers(
    Effect.fn(
      /** Ten calls suffice, and a limit of one stops after the first request. */
      function* exhaustCallLimit(servers) {
        const { host, sent } = counted(servers.host());

        yield* accepted(
          lookupRepository(host, {
            ...lookupOf(firstAlias),
            budget: budgetOf({
              calls: 10,
            }),
          }),
        );

        const before = sent();

        yield* refused(
          lookupRepository(host, {
            ...lookupOf(firstAlias),
            budget: budgetOf({
              calls: 1,
            }),
          }),
          {
            reason: "Exhausted",
          },
        );

        expectEqual(sent() - before, 1);
      },
    ),
  ),
);

/** Leave the grant in place while a request waits. */
function keepGrant() {}

/** Require the refusal of a lookup whose silent host uses up the deadline. */
function refusedAtDeadline(
  host: RepositoryHost,
  request: RepositoryLookup,
  whileWaiting: () => void,
  expected: object,
) {
  return Effect.gen(
    /** Start the lookup, act while its request waits, then pass the deadline. */
    function* passDeadline() {
      const called = yield* Deferred.make<RequestInit["signal"]>();

      const lookup = yield* refused(
        lookupRepository(unanswered(host, called), request),
        expected,
      ).pipe(Effect.forkChild);

      yield* Deferred.await(called);

      whileWaiting();

      yield* TestClock.adjust("30 seconds");

      yield* Fiber.join(lookup);
    },
  );
}

it.effect(
  "give up a silent host after 30 seconds and abort its request",
  onServers(
    Effect.fn(
      /** The answering host is accepted, and the silent one is awaited exactly until the deadline. */
      function* expireSilentHost(servers) {
        const host = servers.host();

        yield* accepted(lookupRepository(host, lookupOf(firstAlias)));

        const called = yield* Deferred.make<RequestInit["signal"]>();

        const lookup = yield* refused(
          lookupRepository(unanswered(host, called), lookupOf(firstAlias)),
          {
            _tag: "RepositoryFailure",
            reason: "Unavailable",
          },
        ).pipe(Effect.forkChild);

        const signal = yield* Deferred.await(called);

        yield* TestClock.adjust("29 seconds");

        expectEqual([lookup.pollUnsafe(), signal?.aborted], [undefined, false]);

        yield* TestClock.adjust("1 second");

        yield* Fiber.join(lookup);

        expectEqual(signal?.aborted, true);
      },
    ),
  ),
);

it.effect(
  "deny a lookup that runs out of time after access was revoked",
  onServers(
    Effect.fn(
      /** A lasting grant ends as unavailable, and a withdrawn one as denied. */
      function* revokeDuringSilence(servers) {
        const host = servers.host();

        yield* refusedAtDeadline(host, lookupOf(firstAlias), keepGrant, {
          _tag: "RepositoryFailure",
          reason: "Unavailable",
        });

        const grant = revocableGrant();

        const request = {
          ...lookupOf(firstAlias),
          facts: grant.facts,
        };

        yield* refusedAtDeadline(host, request, grant.revoke, {
          _tag: "AccessDenied",
        });
      },
    ),
  ),
);

it.live(
  "keep rotated tokens out of bindings, errors and causes",
  onServers(
    Effect.fn(
      /** Rotation keeps the binding, and an echoed token reaches neither it nor the failure. */
      function* rotateAndEcho(servers) {
        const host = servers.host();

        const markers = [syntheticToken(firstSite.instance), "synthetic-rotated-marker-7f3a"];

        const initial = yield* accepted(lookupRepository(host, lookupOf(firstAlias)));

        servers.rotate(firstSite.instance, "synthetic-rotated-marker-7f3a");

        const rotated = yield* accepted(lookupRepository(host, lookupOf(firstAlias)));

        expectEqual(rotated, initial);

        // A hostile host echoes the credential, which must not reach the failure.
        servers.first.answer(routes.github.repository(samplePath), {
          status: 401,
          headers: {},
          body: {
            message: markers.join(" "),
          },
        });

        const failed = yield* Effect.result(lookupRepository(host, lookupOf(firstAlias)));

        expectRefusal(failed, {
          reason: "Refused",
        });

        const serialized = JSON.stringify([initial, rotated, failed]);

        expectWithout(
          serialized +
            inspect(failed, {
              depth: Infinity,
            }),
          markers,
        );
      },
    ),
  ),
);

/** Describe a host answer that sends the credential back. */
type Echo = {
  /** Name the answer. */
  readonly name: string;

  /** Receive the category of the resulting failure. */
  readonly reason:
    /** The answer points elsewhere. */
    | "Redirected"
    /** The host reports its own fault. */
    | "Unavailable"
    /** The answer does not have the documented form. */
    | "InvalidReport";

  /** Build the answer that carries the token. */
  readonly answer: (token: string, servers: Servers) => Answer;
};

const echoes: Echo[] = [
  {
    name: "a redirect",
    reason: "Redirected",
    /** Put the token into the target of the redirect. */
    answer: (token, servers) => redirect(`${servers.unapproved.apiRoot}/${token}`),
  },
  {
    name: "a status 500",
    reason: "Unavailable",
    /** Put the token into the body of the fault. */
    answer: (token) => ({
      status: 500,
      headers: {},
      body: {
        message: token,
      },
    }),
  },
  {
    name: "an answer of another shape",
    reason: "InvalidReport",
    /** Put the token where the identifier belongs. */
    answer: (token) =>
      success({
        id: token,
      }),
  },
];

it.live.each(echoes)(
  "keep the token out of the failure for $name that echoes it",
  /** The failure keeps its category and never quotes the answer. */
  function hideEchoedToken({ reason, answer }) {
    return onServers(
      Effect.fn(
        /** Accept a sound answer, then require a failure without the echoed token. */
        function* echoCredential(servers) {
          const host = servers.host();

          const token = syntheticToken(firstSite.instance);

          yield* accepted(lookupRepository(host, lookupOf(firstAlias)));

          servers.first.answer(routes.github.repository(samplePath), answer(token, servers));

          const failed = yield* Effect.result(lookupRepository(host, lookupOf(firstAlias)));

          expectRefusal(failed, {
            _tag: "RepositoryFailure",
            reason,
          });

          expectWithout(
            JSON.stringify(failed) +
              inspect(failed, {
                depth: Infinity,
              }),
            [token],
          );
        },
      ),
    )();
  },
);

/** Answer with a status and an empty object. */
function statusOnly(status: number): Answer {
  return {
    status,
    headers: {},
    body: {},
  };
}

it.live.each<[string, string, Answer]>([
  ["status 401", "Refused", statusOnly(401)],
  ["status 403", "Refused", statusOnly(403)],
  ["status 404", "Refused", statusOnly(404)],
  ["status 500", "Unavailable", statusOnly(500)],
  ["an answer of another shape", "InvalidReport", success([])],
])(
  "report %s as %s",
  /** Each host answer has one stable category. */
  function classifyAnswer([_name, reason, answer]) {
    return onServers(
      Effect.fn(
        /** The replaced repository answer is refused under its category. */
        function* answerRepository(servers) {
          const host = servers.host();

          yield* accepted(lookupRepository(host, lookupOf(firstAlias)));

          servers.first.answer(routes.github.repository(samplePath), answer);

          yield* refused(lookupRepository(host, lookupOf(firstAlias)), {
            _tag: "RepositoryFailure",
            reason,
          });
        },
      ),
    )();
  },
);

/** Look up the sample change and pass the result through text, as a journal would. */
function savedLookup(servers: Servers, form: ProviderForm = "github") {
  /** Reload the record from its JSON form. */
  function reload(found: unknown): unknown {
    return JSON.parse(JSON.stringify(found));
  }

  const host = servers.host({
    first: form,
  });

  return Effect.map(accepted(lookupRepository(host, lookupOf(firstChange))), reload);
}

it.live(
  "confirm a saved binding with a newly built host",
  onServers(
    Effect.fn(
      /** A newly built host confirms the reloaded record unchanged. */
      function* confirmReloaded(servers) {
        const saved = yield* savedLookup(servers);

        const decoded = expectAccepted(decodeRepositoryBinding(saved));

        const confirmed = yield* accepted(
          confirmRepository(servers.host(), saved, callerFor(firstSite.alias)),
        );

        expectEqual(confirmed, decoded);
      },
    ),
  ),
);

/** Select where the decoder located its first fault, or nothing for an accepted value. */
function faultPath(observed: ReturnType<typeof decodeRepositoryBinding>) {
  if (Result.isSuccess(observed)) {
    return undefined;
  }

  return SchemaIssue.makeFormatterStandardSchemaV1()(observed.failure.issue).issues[0]?.path;
}

it.live(
  "refuse a saved binding with an unknown field without a request",
  onServers(
    Effect.fn(
      /** The record confirms, and one added field refuses it before a request. */
      function* extendSavedBinding(servers) {
        const saved = yield* savedLookup(servers);

        const { host, sent } = counted(servers.host());

        yield* accepted(confirmRepository(host, saved, callerFor(firstSite.alias)));

        const before = sent();

        const extended = Object.assign({}, saved, {
          extra: true,
        });

        const decoded = decodeRepositoryBinding(extended);

        expectRefusal(decoded, {
          _tag: "SchemaError",
        });

        expectEqual(faultPath(decoded), ["extra"]);

        yield* refused(confirmRepository(host, extended, callerFor(firstSite.alias)), {
          _tag: "ReferenceRejected",
          reason: "Malformed",
        });

        expectEqual(sent(), before);
      },
    ),
  ),
);

it.live(
  "confirm a moved project that keeps its identifiers",
  onServers(
    Effect.fn(
      /** A new path with the same identifiers still confirms the saved record. */
      function* moveProject(servers) {
        const saved = yield* savedLookup(servers);

        const path = ["acme", "renamed"] as const;

        servers.first.answer(
          routes.github.repository(path),
          success({
            id: Number(servers.first.repositoryId),
            full_name: path.join("/"),
          }),
        );

        servers.first.answer(
          routes.github.change(path, sampleNumber),
          success({
            number: sampleNumber,
            head: {
              repo: {
                id: Number(servers.first.forkId),
              },
            },
            base: {
              repo: {
                id: Number(servers.first.repositoryId),
              },
            },
          }),
        );

        servers.first.answer(routes.github.repository(samplePath), statusOnly(404));

        const host = remapped(servers.host(), {
          path,
        });

        const confirmed = yield* accepted(
          confirmRepository(host, saved, callerFor(firstSite.alias)),
        );

        expectFields(confirmed, {
          repositoryId: servers.first.repositoryId,
        });
      },
    ),
  ),
);

/** Describe one change of the target since the binding was saved. */
type Drift = {
  /** Name the change. */
  readonly name: string;

  /** Apply the change to the server or to the trusted configuration. */
  readonly drift: (host: RepositoryHost, servers: Servers) => RepositoryHost;

  /** Receive the fields of the refusal. */
  readonly expected: object;
};

/** Let the sample path lead to another repository. */
function replaceRepository(servers: Servers) {
  servers.first.answer(
    routes.github.repository(samplePath),
    success({
      id: 999,
      full_name: samplePath.join("/"),
    }),
  );
}

/** Identify a repository that no server and no mapping names by default. */
const foreignRepositoryId = "987654321";

/** Describe what a change answer names, with both repositories in decimal digits. */
type ChangeSides = {
  /** Identify the repository that the commits come from. */
  readonly source: string;

  /** Identify the repository that would accept the commits. */
  readonly target: string;

  /** Name another change than the sample one. */
  readonly number?: number;
};

/** Answer for the sample change in GitHub's form. */
function githubPull({ source, target, number = sampleNumber }: ChangeSides): Answer {
  return success({
    number,
    head: {
      repo: {
        id: Number(source),
      },
    },
    base: {
      repo: {
        id: Number(target),
      },
    },
  });
}

/** Answer for the sample change in GitLab's form. */
function gitlabMerge({ source, target, number = sampleNumber }: ChangeSides): Answer {
  return success({
    iid: number,
    source_project_id: Number(source),
    target_project_id: Number(target),
  });
}

/** Answer for the sample change in the controlled form. */
function controlledProposal({ source, target, number = sampleNumber }: ChangeSides): Answer {
  return success({
    number,
    from: source,
    to: target,
  });
}

/** Describe where one wire format serves the sample change and how it answers. */
type ChangeForm = {
  /** Name the route of the sample change below the API root. */
  readonly route: string;

  /** Build the answer that names the given repositories. */
  readonly answer: (sides: ChangeSides) => Answer;
};

const changeForms: Readonly<Record<ProviderForm, ChangeForm>> = {
  github: {
    route: routes.github.change(samplePath, sampleNumber),
    answer: githubPull,
  },
  gitlab: {
    route: routes.gitlab.change(samplePath, sampleNumber),
    answer: gitlabMerge,
  },
  controlled: {
    route: routes.controlled.change(samplePath, sampleNumber),
    answer: controlledProposal,
  },
};

/** Let the change answer name the given repositories, while every other answer stays. */
function answerChange(servers: Servers, form: ProviderForm, sides: ChangeSides) {
  const { route, answer } = changeForms[form];

  servers.first.answer(route, answer(sides));
}

/** Let only the change answer move the target to a foreign repository. */
function retargetChange(servers: Servers, form: ProviderForm) {
  answerChange(servers, form, {
    source: servers.first.forkId,
    target: foreignRepositoryId,
  });
}

/** Require the refusal of a foreign repository, which never quotes its identifier. */
function expectForeignTargetDenied(observed: Result.Result<unknown, unknown>) {
  expectRefusal(observed, {
    _tag: "RepositoryDenied",
    reason: "repository",
  });

  expectWithout(
    JSON.stringify(observed) +
      inspect(observed, {
        depth: Infinity,
      }),
    [foreignRepositoryId],
  );
}

const drifts: Drift[] = [
  {
    name: "another repository ID",
    /** Replace the repository behind the path. */
    drift(host, servers) {
      replaceRepository(servers);

      return host;
    },
    expected: {
      _tag: "RepositoryDenied",
      reason: "repository",
    },
  },
  {
    name: "a repository ID that configuration also adopted",
    /** Update the mapping, so that only the saved record still protects the target. */
    drift(host, servers) {
      replaceRepository(servers);

      return remapped(host, {
        repositoryId: "999",
      });
    },
    expected: {
      _tag: "RepositoryFailure",
      reason: "Changed",
    },
  },
  {
    name: "another principal",
    /** Let the credential belong to another account. */
    drift(host, servers) {
      servers.first.answer(
        routes.github.principal,
        success(
          {
            id: 99,
          },
          releaseHeader,
        ),
      );

      return host;
    },
    expected: {
      _tag: "RepositoryDenied",
      reason: "principal",
    },
  },
  {
    name: "another API root",
    /** Reconfigure the address. */
    drift: (host, servers) =>
      readdressed(host, {
        apiRoot: `${servers.first.apiRoot}/moved`,
      }),
    expected: {
      reason: "Changed",
    },
  },
  {
    name: "another API version",
    /** Reconfigure the version. */
    drift: (host) =>
      readdressed(host, {
        apiVersion: "2026-03-10",
      }),
    expected: {
      reason: "Changed",
    },
  },
  {
    name: "another provider for the same installation",
    /** Register GitLab where GitHub was, at unchanged addresses and API version. */
    drift(host) {
      return readdressed(host, {}, gitlab);
    },
    expected: {
      reason: "Changed",
    },
  },
  {
    name: "another source fork",
    /** Keep the target and let the change come from another repository. */
    drift(host, servers) {
      answerChange(servers, "github", {
        source: foreignRepositoryId,
        target: servers.first.repositoryId,
      });

      return host;
    },
    expected: {
      _tag: "RepositoryFailure",
      reason: "Changed",
    },
  },
];

it.live.each(drifts)(
  "block confirmation after $name",
  /** The unchanged target confirms, and the one change blocks. */
  function blockDriftedTarget({ drift, expected }) {
    return onServers(
      Effect.fn(
        /** The unchanged target confirms, and the drifted one is refused. */
        function* driftAfterConfirmation(servers) {
          const saved = yield* savedLookup(servers);

          const host = servers.host();

          yield* accepted(confirmRepository(host, saved, callerFor(firstSite.alias)));

          yield* refused(
            confirmRepository(drift(host, servers), saved, callerFor(firstSite.alias)),
            expected,
          );
        },
      ),
    )();
  },
);

const providerForms: ProviderForm[] = ["github", "gitlab", "controlled"];

it.live.each(providerForms)(
  "refuse a looked-up change that targets another repository on %s",
  /** The path can change hands between the repository answer and the change answer. */
  function refuseForeignTarget(form) {
    return onServers(
      Effect.fn(
        /** The unchanged change is accepted, and the retargeted one is denied. */
        function* retargetBeforeLookup(servers) {
          const host = servers.host({
            first: form,
          });

          yield* accepted(lookupRepository(host, lookupOf(firstChange)));

          retargetChange(servers, form);

          const observed = yield* Effect.result(lookupRepository(host, lookupOf(firstChange)));

          expectForeignTargetDenied(observed);
        },
      ),
    )();
  },
);

/** Let only the change answer name another number, while both repositories stay. */
function renumberChange(servers: Servers, form: ProviderForm) {
  answerChange(servers, form, {
    source: servers.first.forkId,
    target: servers.first.repositoryId,
    number: sampleNumber + 1,
  });
}

it.live.each(providerForms)(
  "refuse a looked-up change with another number on %s",
  /** An answer about a change that nobody asked for proves nothing about the requested one. */
  function refuseOtherNumber(form) {
    return onServers(
      Effect.fn(
        /** The unchanged change is accepted, and the renumbered one is an invalid report. */
        function* renumberBeforeLookup(servers) {
          const host = servers.host({
            first: form,
          });

          yield* accepted(lookupRepository(host, lookupOf(firstChange)));

          renumberChange(servers, form);

          yield* refused(lookupRepository(host, lookupOf(firstChange)), {
            _tag: "RepositoryFailure",
            reason: "InvalidReport",
          });
        },
      ),
    )();
  },
);

it.live.each(providerForms)(
  "refuse a confirmed change that targets another repository on %s",
  /** A saved change is denied as foreign, before it is compared with the record. */
  function refuseForeignSavedTarget(form) {
    return onServers(
      Effect.fn(
        /** The unchanged change confirms, and the retargeted one is denied. */
        function* retargetBeforeConfirmation(servers) {
          const saved = yield* savedLookup(servers, form);

          const host = servers.host({
            first: form,
          });

          yield* accepted(confirmRepository(host, saved, callerFor(firstSite.alias)));

          retargetChange(servers, form);

          const observed = yield* Effect.result(
            confirmRepository(host, saved, callerFor(firstSite.alias)),
          );

          expectForeignTargetDenied(observed);
        },
      ),
    )();
  },
);

/** Select the target of one logged request. */
function requestTarget({ path }: RequestTarget) {
  return path;
}

/** Read the request targets that a server saw after a given position. */
function targetsSince(servers: Servers, start: number) {
  return servers.first.requests().slice(start).map(requestTarget);
}

it.live(
  "ask for the saved target after a new alias appears for the installation",
  onServers(
    Effect.fn(
      /** Confirmation asks for exactly the saved targets despite the newer alias. */
      function* compareTargets(servers) {
        const saved = yield* savedLookup(servers);

        const original = targetsSince(servers, 0);

        const host = remapped(
          servers.host(),
          {
            path: ["acme", "other"],
          },
          "newer-default",
        );

        yield* accepted(confirmRepository(host, saved, callerFor(firstSite.alias)));

        expectEqual(targetsSince(servers, original.length), original);
      },
    ),
  ),
);

it.live(
  "send nothing when access to a saved binding is revoked",
  onServers(
    Effect.fn(
      /** The granted caller confirms, and the revoked one sends nothing and reads no secret. */
      function* confirmThenRevoke(servers) {
        const saved = yield* savedLookup(servers);

        const { host, sent } = counted(servers.host());

        yield* accepted(confirmRepository(host, saved, callerFor(firstSite.alias)));

        const before = [sent(), servers.secretReads()];

        const revoked = {
          ...callerFor(firstSite.alias),
          facts: Effect.fail(
            new AccessDenied({
              reason: "grant",
            }),
          ),
        };

        yield* refused(confirmRepository(host, saved, revoked), {
          _tag: "AccessDenied",
        });

        expectEqual([sent(), servers.secretReads()], before);
      },
    ),
  ),
);

/** Receive the two headers of a request that can carry a credential. */
type CredentialHeaders = Pick<
  ReceivedRequest,
  /** Receive the authorization header. */
  | "authorization"
  /** Receive GitLab's private token header. */
  | "privateToken"
>;

/** Keep the two headers that can carry a credential. */
function credentialHeaders({ authorization, privateToken }: ReceivedRequest): CredentialHeaders {
  return {
    authorization,
    privateToken,
  };
}

/** Require the four requests of a change lookup, each with exactly these credential headers. */
function expectCredentialOnEveryRequest(
  observed: readonly ReceivedRequest[],
  expected: CredentialHeaders,
) {
  expect(observed.map(credentialHeaders)).toEqual([expected, expected, expected, expected]);
}

/** Describe how one wire format names a change and receives the credential. */
type WireForm = {
  /** Select the wire format of the first installation. */
  readonly form: NonNullable<HostOptions["first"]>;

  /** Name the part of a change link between the repository path and the number. */
  readonly page: string;

  /** Receive the credential headers of every request. */
  readonly expected: CredentialHeaders;
};

const wireForms: WireForm[] = [
  {
    form: "github",
    page: "pull",
    expected: {
      authorization: `Bearer ${syntheticToken(firstSite.instance)}`,
      privateToken: null,
    },
  },
  {
    form: "gitlab",
    page: "-/merge_requests",
    expected: {
      authorization: null,
      privateToken: syntheticToken(firstSite.instance),
    },
  },
  {
    form: "controlled",
    page: "proposals",
    expected: {
      authorization: `Controlled ${syntheticToken(firstSite.instance)}`,
      privateToken: null,
    },
  },
];

it.live.each(wireForms)(
  "send only the installation's own token, in the header of $form",
  /** Each adapter puts the token of its installation into its own header. */
  function sendOwnCredential({ form, page, expected }) {
    return onServers(
      Effect.fn(
        /** Look up a change by its link, then compare the headers of every request. */
        function* lookUpChangeLink(servers) {
          const host = servers.host({
            first: form,
          });

          const url = `${servers.first.origin}/${samplePath.join("/")}/${page}/${sampleNumber}`;

          yield* accepted(lookupRepository(host, lookupOf(link(url))));

          expectCredentialOnEveryRequest(servers.first.requests(), expected);

          expectEqual(servers.second.requests(), []);

          expectEqual(servers.unapproved.requests(), []);
        },
      ),
    )();
  },
);

it.live(
  "send only the rotated token when a saved binding is confirmed",
  onServers(
    Effect.fn(
      /** The same host sends the old token before the rotation and only the new one after it. */
      function* confirmAfterRotation(servers) {
        const host = servers.host();

        const rotated = "synthetic-rotated-marker-2c9e";

        const saved = yield* accepted(lookupRepository(host, lookupOf(firstChange)));

        const sent = servers.first.requests().length;

        expectCredentialOnEveryRequest(servers.first.requests(), {
          authorization: `Bearer ${syntheticToken(firstSite.instance)}`,
          privateToken: null,
        });

        servers.rotate(firstSite.instance, rotated);

        const confirmed = yield* accepted(
          confirmRepository(host, saved, callerFor(firstSite.alias)),
        );

        expectEqual(confirmed, saved);

        expectCredentialOnEveryRequest(servers.first.requests().slice(sent), {
          authorization: `Bearer ${rotated}`,
          privateToken: null,
        });
      },
    ),
  ),
);

/** Require at least one request, and exactly these credential headers on each. */
function expectOnlyCredential(observed: readonly ReceivedRequest[], expected: CredentialHeaders) {
  expect(observed.length).toBeGreaterThan(0);

  for (const request of observed) {
    expect(credentialHeaders(request)).toEqual(expected);
  }
}

/** Return what the work received, with the credential in clear text for a comparison. */
function revealCredential({ binding, token }: SavedCredential) {
  return Effect.succeed({
    binding,
    token: Redacted.value(token),
  });
}

/** Provide a work that counts its runs and acts before it returns its result. */
function countedWork(during: () => void = keepGrant) {
  let runs = 0;

  /** Count the run, act and supply the result. */
  function run() {
    runs += 1;

    during();

    return "work result";
  }

  /** Ignore the credential. */
  function work() {
    return Effect.sync(run);
  }

  return {
    work,

    /** Read the number of runs so far. */
    runs: () => runs,
  };
}

/** Describe how one site is asked for its repository and receives the credential. */
type CredentialSite = {
  /** Name the wire format of the site. */
  readonly form: string;

  /** Select the installation and the alias. */
  readonly site: typeof firstSite;

  /** Select the server of the site. */
  readonly select: (servers: Servers) => Servers["first"];

  /** Name the route of the repository answer. */
  readonly route: string;

  /** Build the headers that carry a token. */
  readonly headers: (token: string) => CredentialHeaders;
};

const credentialSites: CredentialSite[] = [
  {
    form: "GitHub",
    site: firstSite,
    /** Select the first server. */
    select: (servers) => servers.first,
    route: routes.github.repository(samplePath),
    /** Send a bearer token. */
    headers: (token) => ({
      authorization: `Bearer ${token}`,
      privateToken: null,
    }),
  },
  {
    form: "GitLab",
    site: secondSite,
    /** Select the second server. */
    select: (servers) => servers.second,
    route: routes.gitlab.repository(samplePath),
    /** Send a private token. */
    headers: (token) => ({
      authorization: null,
      privateToken: token,
    }),
  },
];

it.live.each(credentialSites)(
  "hand the work the verified binding and the token of the verification on $form",
  /** A rotation during the verification must not give the work another token. */
  function handOverVerificationToken({ site, select, route, headers }) {
    return onServers(
      Effect.fn(
        /** Rotate the token while the host answers, then compare what was sent and received. */
        function* rotateDuringVerification(servers) {
          const host = servers.host();

          const server = select(servers);

          const reference: RepositoryReference = {
            kind: "alias",
            alias: site.alias,
          };

          const saved = yield* accepted(lookupRepository(host, lookupOf(reference, site.alias)));

          const used = "synthetic-used-marker-51be";

          servers.rotate(site.instance, used);

          /** Replace the token in the vault, then answer for the repository. */
          function rotateThenAnswer() {
            servers.rotate(site.instance, "synthetic-later-marker-90ad");

            return success({
              id: Number(server.repositoryId),
              full_name: samplePath.join("/"),
              path_with_namespace: samplePath.join("/"),
            });
          }

          server.answerWith(route, rotateThenAnswer);

          const sent = server.requests().length;

          const received = yield* accepted(
            useSavedCredential(host, saved, callerFor(site.alias), revealCredential),
          );

          expectEqual(received, {
            binding: saved,
            token: used,
          });

          expectOnlyCredential(server.requests().slice(sent), headers(used));
        },
      ),
    )();
  },
);

/** Hold what one verification of a saved binding trusts. */
type Verification = {
  /** Supply the trusted side. */
  readonly host: RepositoryHost;

  /** Supply the saved record. */
  readonly saved: object;
};

/** Describe one difference between the saved record and what is true now. */
type CredentialFault = {
  /** Name the difference. */
  readonly name: string;

  /** Introduce the difference into an accepted verification. */
  readonly spoil: (verification: Verification, servers: Servers) => Verification;

  /** Receive the fields of the refusal. */
  readonly expected: object;
};

const credentialFaults: CredentialFault[] = [
  {
    name: "a record of another project",
    /** Move the record to another project. */
    spoil: ({ host, saved }) => ({
      host,
      saved: {
        ...saved,
        projectId: "PROJECT-b",
      },
    }),
    expected: {},
  },
  {
    name: "another repository ID in the configuration",
    /** Configure another repository behind the alias. */
    spoil: ({ host, saved }) => ({
      saved,
      host: remapped(host, {
        repositoryId: "999",
      }),
    }),
    expected: {
      _tag: "RepositoryFailure",
      reason: "Changed",
    },
  },
  {
    name: "another account in the configuration",
    /** Configure another account for the alias. */
    spoil: ({ host, saved }) => ({
      saved,
      host: remapped(host, {
        principalId: "99",
      }),
    }),
    expected: {
      _tag: "RepositoryFailure",
      reason: "Changed",
    },
  },
  {
    name: "another account at the host",
    /** Let the credential belong to another account. */
    spoil(verification, servers) {
      servers.first.answer(
        routes.github.principal,
        success(
          {
            id: 99,
          },
          releaseHeader,
        ),
      );

      return verification;
    },
    expected: {
      _tag: "RepositoryDenied",
      reason: "principal",
    },
  },
  {
    name: "a proxy for HTTPS in the environment",
    /** Weaken the transport. */
    spoil: ({ host, saved }) => ({
      saved,
      host: {
        ...host,
        environment: {
          HTTPS_PROXY: "http://proxy.example.test:8080",
        },
      },
    }),
    expected: unsafeTransport,
  },
];

/** Name one function that runs work against a saved target. */
type SavedUse = {
  /** Name the function in test titles. */
  readonly operation: string;

  /** Run the work through the function. */
  readonly use: (
    host: RepositoryHost,
    saved: unknown,
    caller: ReturnType<typeof callerFor>,
    work: () => Effect.Effect<string>,
  ) => Effect.Effect<string, RepositoryRefusal>;
};

/** Run the work through the function that writes. */
function useForWrite(
  host: RepositoryHost,
  saved: unknown,
  caller: ReturnType<typeof callerFor>,
  work: () => Effect.Effect<string>,
) {
  return writeWithSaved(host, saved, caller, githubWork(work));
}

const savedUses: SavedUse[] = [
  {
    operation: "useSavedCredential",
    use: useSavedCredential,
  },
  {
    operation: "writeWithSaved",
    use: useForWrite,
  },
];

/** Pair every difference with every function that must refuse it. */
function credentialCases() {
  return savedUses.flatMap(
    /** Repeat all differences for one function. */
    function casesOf(savedUse) {
      return credentialFaults.map(
        /** Join one difference with the function. */
        function caseOf(fault) {
          return {
            ...fault,
            ...savedUse,
          };
        },
      );
    },
  );
}

it.live.each(credentialCases())(
  "keep the work of $operation from running for $name",
  /** The unchanged world runs the work, and the one difference refuses it as confirmation does. */
  function refuseCredential({ spoil, expected, use }) {
    return onServers(
      Effect.fn(
        /** Compare the refusal with the one of a confirmation of the same record. */
        function* spoilVerification(servers) {
          const host = servers.host();

          const saved = yield* accepted(lookupRepository(host, lookupOf(firstAlias)));

          const caller = callerFor(firstSite.alias);

          const control = countedWork();

          yield* accepted(use(host, saved, caller, control.work));

          const spoiled = spoil(
            {
              host,
              saved,
            },
            servers,
          );

          const confirmed = yield* Effect.result(
            confirmRepository(spoiled.host, spoiled.saved, caller),
          );

          const refusal = countedWork();

          const used = yield* Effect.result(use(spoiled.host, spoiled.saved, caller, refusal.work));

          expectRefusal(used, expected);

          expectEqual(used, confirmed);

          expectEqual([control.runs(), refusal.runs()], [1, 0]);
        },
      ),
    )();
  },
);

it.live(
  "read no secret for a credential when access is denied at the start",
  onServers(
    Effect.fn(
      /** The granted caller runs the work, and the denied one stops before the secret. */
      function* denyBeforeSecret(servers) {
        const host = servers.host();

        const saved = yield* accepted(lookupRepository(host, lookupOf(firstAlias)));

        const grant = revocableGrant();

        const caller = {
          ...callerFor(firstSite.alias),
          facts: grant.facts,
        };

        const granted = countedWork();

        yield* accepted(useSavedCredential(host, saved, caller, granted.work));

        grant.revoke();

        const before = servers.secretReads();

        const denied = countedWork();

        yield* refused(useSavedCredential(host, saved, caller, denied.work), {
          _tag: "AccessDenied",
        });

        expectEqual(servers.secretReads(), before);

        expectEqual([granted.runs(), denied.runs()], [1, 0]);
      },
    ),
  ),
);

it.live(
  "withhold the result of the work when access ends during it",
  onServers(
    Effect.fn(
      /** A lasting grant returns the result, and a grant that ends during the work does not. */
      function* revokeDuringWork(servers) {
        const host = servers.host();

        const saved = yield* accepted(lookupRepository(host, lookupOf(firstAlias)));

        const grant = revocableGrant();

        const caller = {
          ...callerFor(firstSite.alias),
          facts: grant.facts,
        };

        const lasting = countedWork();

        const result = yield* accepted(useSavedCredential(host, saved, caller, lasting.work));

        expectEqual(result, "work result");

        const revoking = countedWork(grant.revoke);

        yield* refused(useSavedCredential(host, saved, caller, revoking.work), {
          _tag: "AccessDenied",
        });

        expectEqual(revoking.runs(), 1);
      },
    ),
  ),
);

/** Return the inspected form of what the work received, beside the token in clear text. */
function inspectCredential(credential: SavedCredential) {
  return Effect.succeed({
    shown: inspect(credential, {
      depth: Infinity,
    }),
    token: Redacted.value(credential.token),
  });
}

it.live(
  "keep the token out of the inspected form of what the work receives",
  onServers(
    Effect.fn(
      /** The work holds the real token, and inspecting its input does not show it. */
      function* inspectWorkInput(servers) {
        const host = servers.host();

        const saved = yield* accepted(lookupRepository(host, lookupOf(firstAlias)));

        const { shown, token } = yield* accepted(
          useSavedCredential(host, saved, callerFor(firstSite.alias), inspectCredential),
        );

        expectEqual(token, syntheticToken(firstSite.instance));

        expectWithout(shown, [token]);
      },
    ),
  ),
);

/** Wrap the work of a write in the GitHub wire format. */
function githubWork<A>(run: RepositoryWork<A>["run"]): RepositoryWork<A> {
  return {
    provider: "github",
    run,
  };
}

const sampleWrite: WriteRequest = {
  method: "POST",
  segments: ["repos", "acme", "widgets", "pulls"],
  body: {
    title: "Add a widget",
  },
};

const sampleWriteRoute = "/repos/acme/widgets/pulls";

/** Confirm a write that nothing speaks against. */
const unopposed = Effect.void;

const acceptedWrite: WriteAnswer = {
  outcome: "accepted",
  body: {
    number: 7,
  },
};

/** Report a created pull request. */
function createdPull(): Answer {
  return {
    status: 201,
    headers: {},
    body: {
      number: 7,
    },
  };
}

/** Verify the repository of one site and return the record to save. */
function savedTarget(host: RepositoryHost, site: typeof firstSite = firstSite) {
  const reference: RepositoryReference = {
    kind: "alias",
    alias: site.alias,
  };

  return accepted(lookupRepository(host, lookupOf(reference, site.alias)));
}

/** Detect a request that can change something. */
function isWrite({ method }: ReceivedRequest) {
  return method !== "GET";
}

/** Read the writes that one server received. */
function writesAt(server: Servers["first"]) {
  return server.requests().filter(isWrite);
}

/** Run one write of a saved GitHub target and return its answer. */
function writeOnce(
  host: RepositoryHost,
  saved: unknown,
  caller: RepositoryCaller = callerFor(firstSite.alias),
) {
  /** Send the sample write. */
  function send({ api }: VerifiedWrite) {
    return api.write(sampleWrite, unopposed);
  }

  return writeWithSaved(host, saved, caller, githubWork(send));
}

/** Describe one write in one wire format. */
type WriteForm = {
  /** Name the write in test titles. */
  readonly name: string;

  /** Select the installation. */
  readonly site: typeof firstSite;

  /** Name the provider of the work. */
  readonly provider: string;

  /** Select the server of the installation. */
  readonly select: (servers: Servers) => Servers["first"];

  /** Supply the write. */
  readonly request: WriteRequest;

  /** Name the encoded route below the API root. */
  readonly route: string;

  /** Receive the authorization header. */
  readonly authorization: string | null;

  /** Receive the private token header. */
  readonly privateToken: string | null;

  /** Receive the version header. */
  readonly version: string | null;
};

const githubWriteForm = {
  site: firstSite,
  provider: "github",
  /** Select the first server. */
  select: (servers: Servers) => servers.first,
  authorization: `Bearer ${syntheticToken(firstSite.instance)}`,
  privateToken: null,
  version: "2022-11-28",
};

const writeForms: WriteForm[] = [
  {
    ...githubWriteForm,
    name: "a POST to GitHub",
    request: {
      method: "POST",
      segments: ["repos", "acme", "widgets", "branches", "feature/x"],
      body: {
        title: "Add a widget",
        draft: true,
      },
    },
    route: "/repos/acme/widgets/branches/feature%2Fx",
  },
  {
    ...githubWriteForm,
    name: "a PATCH to GitHub",
    request: {
      method: "PATCH",
      segments: ["repos", "acme", "widgets", "branches", "feature/x"],
      body: {
        body: "Line one\nLine two",
      },
    },
    route: "/repos/acme/widgets/branches/feature%2Fx",
  },
  {
    name: "a PUT to GitLab",
    site: secondSite,
    provider: "gitlab",
    /** Select the second server. */
    select: (servers) => servers.second,
    request: {
      method: "PUT",
      segments: ["projects", "acme/widgets", "merge_requests", "7"],
      body: {
        title: "Add a widget",
        target_project_id: 201,
      },
    },
    route: "/projects/acme%2Fwidgets/merge_requests/7",
    authorization: null,
    privateToken: syntheticToken(secondSite.instance),
    version: null,
  },
  {
    name: "a POST with an object inside the body to GitLab",
    site: secondSite,
    provider: "gitlab",
    /** Select the second server. */
    select: (servers) => servers.second,
    request: {
      method: "POST",
      segments: ["projects", "acme/widgets", "merge_requests", "7", "discussions"],
      body: {
        body: "Close the file.",
        position: {
          position_type: "text",
          new_path: "src/journal.ts",
          new_line: 5,
        },
      },
    },
    route: "/projects/acme%2Fwidgets/merge_requests/7/discussions",
    authorization: null,
    privateToken: syntheticToken(secondSite.instance),
    version: null,
  },
];

it.live.each(writeForms)(
  "send exactly one request with the token of its installation for $name",
  /** The host receives the encoded path, the JSON body and the headers of a read. */
  function sendExactWrite(form) {
    return onServers(
      Effect.fn(
        /** Write once, then compare the whole request that arrived. */
        function* writeExactly(servers) {
          const host = servers.host();

          const saved = yield* savedTarget(host, form.site);

          const server = form.select(servers);

          server.answerWrite(form.request.method, form.route, createdPull);

          /** Send the write of the form. */
          function send({ api }: VerifiedWrite) {
            return api.write(form.request, unopposed);
          }

          const answer = yield* accepted(
            writeWithSaved(host, saved, callerFor(form.site.alias), {
              provider: form.provider,
              run: send,
            }),
          );

          expectEqual(answer, acceptedWrite);

          expectEqual(writesAt(server).map(withParsedBody), [
            {
              method: form.request.method,
              path: `/custom/api${form.route}`,
              authorization: form.authorization,
              privateToken: form.privateToken,
              version: form.version,
              contentType: "application/json",
              body: form.request.body,
            },
          ]);

          expectEqual(servers.unapproved.requests(), []);
        },
      ),
    )();
  },
);

/** Read the JSON of a received body, so that its spacing does not matter. */
function withParsedBody(request: ReceivedRequest) {
  const body: unknown = JSON.parse(request.body);

  return {
    ...request,
    body,
  };
}

/** Describe one answer of the host to a write and what it proves. */
type WriteReply = {
  /** Name the answer in test titles. */
  readonly name: string;

  /** Build the answer. */
  readonly reply: (servers: Servers) => Answer;

  /** Receive what the work learns. */
  readonly expected: WriteAnswer;
};

/** Describe an answer that reports success with a pull request. */
function acceptedReply(status: number): WriteReply {
  return {
    name: `status ${status} with JSON`,
    /** Answer with the pull request. */
    reply: () => ({
      status,
      headers: {},
      body: {
        number: 7,
      },
    }),
    expected: acceptedWrite,
  };
}

/** Describe an answer that proves that nothing changed. */
function rejectedReply(status: number): WriteReply {
  return {
    name: `status ${status}`,
    /** Refuse the request. */
    reply: () => statusOnly(status),
    expected: {
      outcome: "rejected",
      status,
    },
  };
}

/** Describe an answer that proves neither result. */
function unknownReply(name: string, reply: WriteReply["reply"]): WriteReply {
  return {
    name,
    reply,
    expected: {
      outcome: "unknown",
    },
  };
}

/** Describe a bare status that proves neither result. */
function unknownStatus(status: number): WriteReply {
  /** Answer with the status alone. */
  function reply() {
    return statusOnly(status);
  }

  return unknownReply(`status ${status}`, reply);
}

/** Describe a redirect to the server that nobody approved. */
function redirectedReply(status: number): WriteReply {
  /** Point at the unapproved server. */
  function reply(servers: Servers) {
    return redirect(servers.unapproved.apiRoot + sampleWriteRoute, status);
  }

  return unknownReply(`a redirect with status ${status}`, reply);
}

/** Describe a successful status whose body cannot be used. */
function unusableBodyReply(name: string, body: unknown): WriteReply {
  /** Report success with the body. */
  function reply() {
    return success(body);
  }

  return unknownReply(name, reply);
}

const writeReplies: WriteReply[] = [
  acceptedReply(200),
  acceptedReply(201),
  rejectedReply(400),
  rejectedReply(401),
  rejectedReply(403),
  rejectedReply(404),
  rejectedReply(409),
  rejectedReply(422),
  rejectedReply(429),
  unknownStatus(202),
  unknownStatus(204),
  redirectedReply(301),
  redirectedReply(307),
  unknownStatus(408),
  unknownStatus(500),
  unknownStatus(502),
  unknownStatus(503),
  unusableBodyReply("status 200 without JSON", "no JSON"),
  unusableBodyReply("status 200 with an empty body", ""),
  unusableBodyReply("status 200 with a body over 5 MiB", {
    padding: "x".repeat(5 * 1024 * 1024),
  }),
];

it.live.each(writeReplies)(
  "report what $name proves after one request",
  /** Every answer of a sent request is a value, and nothing is sent again. */
  function classifyWriteReply({ reply, expected }) {
    return onServers(
      Effect.fn(
        /** Answer the write, then compare the answer and the requests. */
        function* answerOneWrite(servers) {
          const host = servers.host();

          const saved = yield* savedTarget(host);

          /** Build the answer for these servers. */
          function answerCase() {
            return reply(servers);
          }

          servers.first.answerWrite("POST", sampleWriteRoute, answerCase);

          const answer = yield* accepted(writeOnce(host, saved));

          expectEqual(answer, expected);

          expectEqual(writesAt(servers.first).length, 1);

          expectEqual(servers.unapproved.requests(), []);
        },
      ),
    )();
  },
);

/** Deliver a request to its host, then lose the connection. */
async function deliverThenBreak(delivery: Promise<Response>): Promise<Response> {
  await delivery;

  throw Error("synthetic broken connection");
}

/** Lose the connection of every write after the host received it. */
function breakingWrites(host: RepositoryHost): RepositoryHost {
  const fetch = new Proxy(host.fetch, {
    /** Pass reads through and break writes. */
    apply(target, self, parameters: [URL, RequestInit]) {
      const delivery: Promise<Response> = Reflect.apply(target, self, parameters);

      return parameters[1].method === "GET" ? delivery : deliverThenBreak(delivery);
    },
  });

  return {
    ...host,
    fetch,
  };
}

it.live(
  "report an unknown write when the connection breaks after delivery",
  onServers(
    Effect.fn(
      /** The sound connection is accepted, and the broken one proves nothing. */
      function* breakConnection(servers) {
        const host = servers.host();

        const saved = yield* savedTarget(host);

        servers.first.answerWrite("POST", sampleWriteRoute, createdPull);

        expectEqual(yield* accepted(writeOnce(host, saved)), acceptedWrite);

        const answer = yield* accepted(writeOnce(breakingWrites(host), saved));

        expectEqual(answer, {
          outcome: "unknown",
        });

        expectEqual(writesAt(servers.first).length, 2);
      },
    ),
  ),
);

/** Answer a read and keep its connection open for the next request. */
const keptAnswer = [
  "HTTP/1.1 200 OK",
  "content-type: application/json",
  "content-length: 2",
  "connection: keep-alive",
  "",
  "{}",
].join("\r\n");

/** Read the method and the length of the first request, or null while it is incomplete. */
function completeRequest(received: Buffer) {
  const headEnd = received.indexOf("\r\n\r\n");

  if (headEnd === -1) {
    return null;
  }

  const head = received.subarray(0, headEnd).toString("latin1");

  const declared = /\r\ncontent-length: *(\d+)/iu.exec(head);

  const end = headEnd + 4 + Number(declared?.[1] ?? 0);

  if (received.length < end) {
    return null;
  }

  const [method] = head.split(" ");

  return {
    method,
    end,
  };
}

/** Listen with a server that answers reads and closes on a write without an answer. */
async function listenRaw() {
  const reads: number[] = [];

  const writes: number[] = [];

  const sockets = new Set<Socket>();

  /** Number the connection and serve its requests. */
  function serve(socket: Socket) {
    sockets.add(socket);

    const connection = sockets.size;

    let received = Buffer.alloc(0);

    /** Handle the request once all its bytes are here. */
    function collect(chunk: Buffer) {
      received = Buffer.concat([received, chunk]);

      const request = completeRequest(received);

      if (request === null) {
        return;
      }

      received = received.subarray(request.end);

      const isRead = request.method === "GET";

      if (isRead) {
        reads.push(connection);

        socket.write(keptAnswer);

        return;
      }

      writes.push(connection);

      socket.destroy();
    }

    /** Accept a reset, because the client can drop the connection first. */
    function acceptReset() {}

    socket.on("data", collect);

    socket.on("error", acceptReset);
  }

  const server = createServer(serve);

  server.listen(0, "127.0.0.1");

  await once(server, "listening");

  const address = server.address();

  const port = typeof address === "object" ? address?.port : undefined;

  /** Drop every connection and stop listening. */
  function close() {
    for (const socket of sockets) {
      socket.destroy();
    }

    server.close();
  }

  return {
    origin: `http://127.0.0.1:${port}`,
    reads,
    writes,
    close,
  };
}

/** Close the raw server when the scope of the test ends, also after a failure. */
const rawServer = Effect.acquireRelease(
  Effect.promise(listenRaw),
  /** Release every socket of the server. */
  function closeRaw({ close }) {
    return Effect.sync(close);
  },
);

/** Send each write to the raw server, over a connection that three reads used before. */
function writingOverReused(host: RepositoryHost, origin: string): RepositoryHost {
  /** Read three times, then hand over the write with its options unchanged. */
  async function warmThenWrite(send: typeof globalThis.fetch, address: URL, options: RequestInit) {
    for (let read = 0; read < 3; read += 1) {
      const response = await send(`${origin}/warm`);

      await response.text();
    }

    return send(`${origin}${address.pathname}`, options);
  }

  const fetch = new Proxy(host.fetch, {
    /** Pass reads through and redirect writes. */
    apply(target, self, parameters: [URL, RequestInit]) {
      const [address, options] = parameters;

      const isRead = options.method === "GET";

      return isRead
        ? Reflect.apply(target, self, parameters)
        : warmThenWrite(target, address, options);
    },
  });

  return {
    ...host,
    fetch,
  };
}

/** List every method that a write can have. */
const writeMethods: readonly {
  /** Select the method. */
  readonly method: WriteRequest["method"];
}[] = [
  {
    method: "PUT",
  },
  {
    method: "POST",
  },
  {
    method: "PATCH",
  },
];

it.live.each(writeMethods)(
  "send a $method once when a reused connection closes without an answer",
  /** The client must not repeat a write that the host may have carried out. */
  function sendWriteOnce({ method }) {
    return onServers(
      Effect.fn(
        /** Write over the reused connection and count the arrivals. */
        function* writeOverReused(servers) {
          const raw = yield* rawServer;

          const host = servers.host();

          const saved = yield* savedTarget(host);

          /** Send the sample write with the method of the case. */
          function send({ api }: VerifiedWrite) {
            const request = {
              ...sampleWrite,
              method,
            };

            return api.write(request, unopposed);
          }

          const answer = yield* accepted(
            writeWithSaved(
              writingOverReused(host, raw.origin),
              saved,
              callerFor(firstSite.alias),
              githubWork(send),
            ),
          );

          expectEqual(raw.reads.length, 3);

          expectEqual(new Set(raw.reads).size, 1);

          expectEqual(raw.writes.length, 1);

          expectEqual(answer, {
            outcome: "unknown",
          });
        },
      ),
    )();
  },
);

/** Deliver a request, report the delivery and never pass on the answer. */
async function deliverThenStall(
  delivery: Promise<Response>,
  delivered: Deferred.Deferred<void>,
): Promise<Response> {
  await delivery;

  Effect.runSync(Deferred.succeed(delivered, undefined));

  return new Promise<Response>(
    /** Neither resolve nor reject. */
    function keepPending() {},
  );
}

/** Withhold the answer to every write after the host received it. */
function stallingWrites(host: RepositoryHost, delivered: Deferred.Deferred<void>): RepositoryHost {
  const fetch = new Proxy(host.fetch, {
    /** Pass reads through and stall writes. */
    apply(target, self, parameters: [URL, RequestInit]) {
      const delivery: Promise<Response> = Reflect.apply(target, self, parameters);

      return parameters[1].method === "GET" ? delivery : deliverThenStall(delivery, delivered);
    },
  });

  return {
    ...host,
    fetch,
  };
}

it.effect(
  "report an unknown write when the answer takes longer than 30 seconds",
  onServers(
    Effect.fn(
      /** The prompt host is accepted, and the silent one is awaited until the deadline. */
      function* expireSilentWrite(servers) {
        const host = servers.host();

        const saved = yield* savedTarget(host);

        servers.first.answerWrite("POST", sampleWriteRoute, createdPull);

        expectEqual(yield* accepted(writeOnce(host, saved)), acceptedWrite);

        const delivered = yield* Deferred.make<void>();

        const writing = yield* accepted(writeOnce(stallingWrites(host, delivered), saved)).pipe(
          Effect.forkChild,
        );

        yield* Deferred.await(delivered);

        yield* TestClock.adjust("29 seconds");

        expectEqual(writing.pollUnsafe(), undefined);

        yield* TestClock.adjust("1 second");

        expectEqual(yield* Fiber.join(writing), {
          outcome: "unknown",
        });

        expectEqual(writesAt(servers.first).length, 2);
      },
    ),
  ),
);

/** Act, then try the write and keep its outcome as a value. */
function attemptingAfter(act: () => void, request: WriteRequest = sampleWrite) {
  /** Read once, act and try to write. */
  return function run({ api }: VerifiedWrite) {
    return api
      .get(["repos", "acme", "widgets"])
      .pipe(
        Effect.andThen(Effect.sync(act)),
        Effect.andThen(Effect.result(api.write(request, unopposed))),
      );
  };
}

/** Identify a caller of the first repository whose grant can end. */
function revocableCaller() {
  const grant = revocableGrant();

  return {
    caller: {
      ...callerFor(firstSite.alias),
      facts: grant.facts,
    },
    revoke: grant.revoke,
  };
}

it.live(
  "send no write when access ends before it",
  onServers(
    Effect.fn(
      /** The granted work writes, and the revoked one is denied although it handles the failure. */
      function* revokeBeforeWrite(servers) {
        const host = servers.host();

        const saved = yield* savedTarget(host);

        servers.first.answerWrite("POST", sampleWriteRoute, createdPull);

        const { caller, revoke } = revocableCaller();

        const control = githubWork(attemptingAfter(keepGrant));

        yield* accepted(writeWithSaved(host, saved, caller, control));

        const revoking = githubWork(attemptingAfter(revoke));

        yield* refused(writeWithSaved(host, saved, caller, revoking), {
          _tag: "AccessDenied",
        });

        expectEqual(writesAt(servers.first).length, 1);
      },
    ),
  ),
);

it.live(
  "hand the answer to the work but withhold the result when access ends during the write",
  onServers(
    Effect.fn(
      /** The work keeps the accepted answer, and the caller receives only the denial. */
      function* revokeDuringWrite(servers) {
        const host = servers.host();

        const saved = yield* savedTarget(host);

        servers.first.answerWrite("POST", sampleWriteRoute, createdPull);

        const { caller, revoke } = revocableCaller();

        const kept: WriteAnswer[] = [];

        /** Keep the answer in a value of the test. */
        function keep(answer: WriteAnswer) {
          /** Append the answer. */
          function append() {
            kept.push(answer);
          }

          return Effect.sync(append);
        }

        /** Write and keep the answer. */
        function send({ api }: VerifiedWrite) {
          return api.write(sampleWrite, unopposed).pipe(Effect.tap(keep));
        }

        yield* accepted(writeWithSaved(host, saved, caller, githubWork(send)));

        /** Withdraw the grant, then report success. */
        function revokeThenAccept() {
          revoke();

          return createdPull();
        }

        servers.first.answerWrite("POST", sampleWriteRoute, revokeThenAccept);

        yield* refused(writeWithSaved(host, saved, caller, githubWork(send)), {
          _tag: "AccessDenied",
        });

        expectEqual(kept, [acceptedWrite, acceptedWrite]);

        expectEqual(writesAt(servers.first).length, 2);
      },
    ),
  ),
);

/** Describe one fault that stops a write before it is sent. */
type UnsentFault = {
  /** Name the fault. */
  readonly name: string;

  /** Change the environment of the sending process between the read and the write. */
  readonly spoil: (environment: Record<string, string>) => void;

  /** Supply the write. */
  readonly request: WriteRequest;

  /** Receive the fields of the failure that the work sees. */
  readonly expected: object;
};

/** Leave the environment as it is. */
function keepEnvironment() {}

const unsentFaults: UnsentFault[] = [
  {
    name: "a proxy that appears between a read and the write",
    /** Set a proxy. */
    spoil(environment) {
      environment["HTTPS_PROXY"] = "http://proxy.example.test:8080";
    },
    request: sampleWrite,
    expected: unsafeTransport,
  },
  {
    name: "a segment that leaves its level",
    spoil: keepEnvironment,
    request: {
      ...sampleWrite,
      segments: ["repos", "acme", "widgets", "..", "pulls"],
    },
    expected: {
      _tag: "RepositoryFailure",
      reason: "InvalidReport",
    },
  },
];

it.live.each(unsentFaults)(
  "send nothing and hand the work a failure for $name",
  /** The same run without the fault writes, and the fault stops the write. */
  function refuseUnsentWrite({ spoil, request, expected }) {
    return onServers(
      Effect.fn(
        /** Write once without the fault, then try with it. */
        function* spoilWrite(servers) {
          const environment: Record<string, string> = {};

          const host = {
            ...servers.host(),
            environment,
          };

          const saved = yield* savedTarget(host);

          const caller = callerFor(firstSite.alias);

          servers.first.answerWrite("POST", sampleWriteRoute, createdPull);

          const control = githubWork(attemptingAfter(keepGrant));

          const sound = yield* accepted(writeWithSaved(host, saved, caller, control));

          expectEqual(expectAccepted(sound), acceptedWrite);

          /** Introduce the fault. */
          function act() {
            spoil(environment);
          }

          const faulty = githubWork(attemptingAfter(act, request));

          const observed = yield* accepted(writeWithSaved(host, saved, caller, faulty));

          expectRefusal(observed, expected);

          expectEqual(writesAt(servers.first).length, 1);
        },
      ),
    )();
  },
);

it.live(
  "send no write after the reads used up the call limit",
  onServers(
    Effect.fn(
      /** A limit with one call for the write succeeds, and one call less stops the write. */
      function* exhaustBeforeWrite(servers) {
        const { host, sent } = counted(servers.host());

        const saved = yield* savedTarget(host);

        servers.first.answerWrite("POST", sampleWriteRoute, createdPull);

        const work = githubWork(attemptingAfter(keepGrant));

        const before = sent();

        yield* accepted(writeWithSaved(host, saved, callerFor(firstSite.alias), work));

        const calls = sent() - before;

        /** Limit the calls of one run. */
        function limited(limit: number) {
          return {
            ...callerFor(firstSite.alias),
            budget: budgetOf({
              calls: limit,
            }),
          };
        }

        const enough = yield* accepted(writeWithSaved(host, saved, limited(calls), work));

        expectEqual(expectAccepted(enough), acceptedWrite);

        const short = yield* accepted(writeWithSaved(host, saved, limited(calls - 1), work));

        expectRefusal(short, {
          _tag: "RepositoryFailure",
          reason: "Exhausted",
        });

        expectEqual(writesAt(servers.first).length, 2);
      },
    ),
  ),
);

it.live(
  "refuse a second write of a run but keep reading",
  onServers(
    Effect.fn(
      /** The first write arrives, the second is exhausted and a later read works. */
      function* writeTwice(servers) {
        const host = servers.host();

        const saved = yield* savedTarget(host);

        servers.first.answerWrite("POST", sampleWriteRoute, createdPull);

        /** Write twice, then read. */
        function run({ api }: VerifiedWrite) {
          return Effect.gen(
            /** Keep the outcome of each step. */
            function* writeAndRead() {
              const first = yield* api.write(sampleWrite, unopposed);

              const second = yield* Effect.result(api.write(sampleWrite, unopposed));

              const { body } = yield* api.get(["repos", "acme", "widgets"]);

              return {
                first,
                second,
                body,
              };
            },
          );
        }

        const { first, second, body } = yield* accepted(
          writeWithSaved(host, saved, callerFor(firstSite.alias), githubWork(run)),
        );

        expectEqual(first, acceptedWrite);

        expectRefusal(second, {
          _tag: "RepositoryFailure",
          reason: "Exhausted",
        });

        expectFields(body, {
          id: 101,
        });

        expectEqual(writesAt(servers.first).length, 1);
      },
    ),
  ),
);

/** Build the confirmation of two writes, which succeeds only once both of them have asked. */
function confirmationForBoth(bothAsked: Deferred.Deferred<void>) {
  let asked = 0;

  /** Count the question, and release both writes at the second one. */
  function ask() {
    asked += 1;

    return asked === 2 ? Effect.asVoid(Deferred.succeed(bothAsked, undefined)) : Effect.void;
  }

  return Effect.andThen(Effect.suspend(ask), Deferred.await(bothAsked));
}

/** Start two writes of one run at once, and release their confirmations together. */
function writeTogether(servers: Servers) {
  return Effect.gen(
    /** Run both writes in one run and count what arrived. */
    function* writeBoth() {
      const host = servers.host();

      const saved = yield* savedTarget(host);

      servers.first.answerWrite("POST", sampleWriteRoute, createdPull);

      const confirmation = confirmationForBoth(yield* Deferred.make<void>());

      /** Start both writes and keep both outcomes. */
      function run({ api }: VerifiedWrite) {
        const attempt = Effect.result(api.write(sampleWrite, confirmation));

        return Effect.all([attempt, attempt], {
          concurrency: "unbounded",
        });
      }

      const outcomes = yield* accepted(
        writeWithSaved(host, saved, callerFor(firstSite.alias), githubWork(run)),
      );

      return {
        outcomes,
        writes: writesAt(servers.first).length,
      };
    },
  );
}

/** Require one accepted answer, one exhausted refusal and one write, whichever call won. */
function expectOneWriteOfTwo({
  outcomes,
  writes,
}: Effect.Success<ReturnType<typeof writeTogether>>) {
  const answers = outcomes.filter(Result.isSuccess);

  const refusals = outcomes.filter(Result.isFailure);

  expect(answers).toMatchObject([
    {
      success: acceptedWrite,
    },
  ]);

  expect(refusals).toMatchObject([
    {
      failure: {
        _tag: "RepositoryFailure",
        reason: "Exhausted",
      },
    },
  ]);

  expectEqual(writes, 1);
}

it.live(
  "send one of two writes of a run that wait for their confirmation at the same time",
  onServers(
    Effect.fn(
      /** `writeTwice` is the control for writes in a row. */
      function* sendOneOfTwo(servers) {
        const observed = yield* writeTogether(servers);

        expectOneWriteOfTwo(observed);
      },
    ),
  ),
);

/** Record the steps of a write in the order in which they happen. */
function stepLog() {
  const steps: string[] = [];

  /** Append one step. */
  function note(step: string) {
    steps.push(step);
  }

  /** Drop the earlier steps, such as those of the verification. */
  function restart() {
    steps.length = 0;
  }

  return {
    steps,
    note,
    restart,
  };
}

/** Receive the record of the steps of one test. */
type StepLog = ReturnType<typeof stepLog>;

/** Identify a caller of the first repository whose access facts appear in the record. */
function loggedCaller(log: StepLog, facts: RepositoryCaller["facts"]) {
  /** Record one resolution of the facts. */
  function noteFacts() {
    log.note("facts");
  }

  return {
    ...callerFor(firstSite.alias),
    facts: Effect.andThen(Effect.sync(noteFacts), facts),
  };
}

/** Confirm a write and record that the confirmation was asked. */
function loggedConfirmation(log: StepLog) {
  /** Record the question. */
  function noteQuestion() {
    log.note("confirmation");
  }

  return Effect.sync(noteQuestion);
}

/** Record each sample write that the first server receives. */
function logWrites(servers: Servers, log: StepLog) {
  /** Record the arrival, then report the created pull request. */
  function receive() {
    log.note("request");

    return createdPull();
  }

  servers.first.answerWrite("POST", sampleWriteRoute, receive);
}

/** Try the sample write under a confirmation and keep the outcome as a value. */
function writingWith(confirmation: Effect.Effect<void, ReadRefusal>) {
  /** Write once. */
  function send({ api }: VerifiedWrite) {
    return Effect.result(api.write(sampleWrite, confirmation));
  }

  return githubWork(send);
}

it.live(
  "ask for the confirmation after the access facts and directly before the request",
  onServers(
    Effect.fn(
      /** Record the steps from the start of the write until its answer. */
      function* orderConfirmation(servers) {
        const host = servers.host();

        const saved = yield* savedTarget(host);

        const log = stepLog();

        logWrites(servers, log);

        const caller = loggedCaller(log, callerFor(firstSite.alias).facts);

        /** Copy the record before the checks that follow the work. */
        function copySteps() {
          return [...log.steps];
        }

        /** Start the record with the write. */
        function send({ api }: VerifiedWrite) {
          log.restart();

          return api
            .write(sampleWrite, loggedConfirmation(log))
            .pipe(Effect.andThen(Effect.sync(copySteps)));
        }

        const steps = yield* accepted(writeWithSaved(host, saved, caller, githubWork(send)));

        expectEqual(steps, ["facts", "confirmation", "request"]);
      },
    ),
  ),
);

it.live(
  "send nothing and keep the one write when the confirmation fails",
  onServers(
    Effect.fn(
      /** A failed confirmation sends nothing, and the same run can still write once. */
      function* failConfirmation(servers) {
        const host = servers.host();

        const saved = yield* savedTarget(host);

        servers.first.answerWrite("POST", sampleWriteRoute, createdPull);

        const denied = Effect.fail(
          new AccessDenied({
            reason: "grant",
          }),
        );

        /** Try under a failing confirmation, then under a succeeding one. */
        function send({ api }: VerifiedWrite) {
          return Effect.gen(
            /** Keep the outcome of each write and the requests between them. */
            function* writeTwice() {
              const first = yield* Effect.result(api.write(sampleWrite, denied));

              const sentByFirst = writesAt(servers.first).length;

              const second = yield* Effect.result(api.write(sampleWrite, unopposed));

              return {
                first,
                sentByFirst,
                second,
              };
            },
          );
        }

        const { first, sentByFirst, second } = yield* accepted(
          writeWithSaved(host, saved, callerFor(firstSite.alias), githubWork(send)),
        );

        expectRefusal(first, {
          _tag: "AccessDenied",
          reason: "grant",
        });

        expectEqual(sentByFirst, 0);

        expectEqual(expectAccepted(second), acceptedWrite);

        expectEqual(writesAt(servers.first).length, 1);
      },
    ),
  ),
);

it.live(
  "send nothing when the transport turns unsafe during the confirmation",
  onServers(
    Effect.fn(
      /** With an unopposed confirmation the write is sent. A proxy during one stops it. */
      function* weakenDuringConfirmation(servers) {
        const environment: Record<string, string> = {};

        const host = {
          ...servers.host(),
          environment,
        };

        const saved = yield* savedTarget(host);

        const caller = callerFor(firstSite.alias);

        servers.first.answerWrite("POST", sampleWriteRoute, createdPull);

        const sound = yield* accepted(writeWithSaved(host, saved, caller, writingWith(unopposed)));

        expectEqual(expectAccepted(sound), acceptedWrite);

        /** Set a proxy while the write waits for its confirmation. */
        function setProxy() {
          environment["HTTPS_PROXY"] = "http://proxy.example.test:8080";
        }

        const observed = yield* accepted(
          writeWithSaved(host, saved, caller, writingWith(Effect.sync(setProxy))),
        );

        expectRefusal(observed, unsafeTransport);

        expectEqual(writesAt(servers.first).length, 1);
      },
    ),
  ),
);

it.live(
  "ask for no confirmation when the access facts refuse the write",
  onServers(
    Effect.fn(
      /** The granted write is confirmed, and the revoked one is refused without a question. */
      function* revokeBeforeConfirmation(servers) {
        const host = servers.host();

        const saved = yield* savedTarget(host);

        const log = stepLog();

        logWrites(servers, log);

        const grant = revocableGrant();

        const caller = loggedCaller(log, grant.facts);

        /** Act, then write and ask for a recorded confirmation. */
        function writingAfter(act: () => void) {
          /** Start the record after the action. */
          function send({ api }: VerifiedWrite) {
            act();

            log.restart();

            return api.write(sampleWrite, loggedConfirmation(log));
          }

          return githubWork(send);
        }

        yield* accepted(writeWithSaved(host, saved, caller, writingAfter(keepGrant)));

        expect(log.steps).toContain("confirmation");

        yield* refused(writeWithSaved(host, saved, caller, writingAfter(grant.revoke)), {
          _tag: "AccessDenied",
        });

        expect(log.steps).not.toContain("confirmation");

        expectEqual(writesAt(servers.first).length, 1);
      },
    ),
  ),
);

it.live(
  "ask for no confirmation when the reads used up the call limit",
  onServers(
    Effect.fn(
      /** A limit with one call for the write asks once, and one call less asks nothing. */
      function* exhaustBeforeConfirmation(servers) {
        const { host, sent } = counted(servers.host());

        const saved = yield* savedTarget(host);

        const log = stepLog();

        logWrites(servers, log);

        const work = writingWith(loggedConfirmation(log));

        const before = sent();

        yield* accepted(writeWithSaved(host, saved, callerFor(firstSite.alias), work));

        const calls = sent() - before;

        /** Limit the calls of one run. */
        function limited(limit: number) {
          return {
            ...callerFor(firstSite.alias),
            budget: budgetOf({
              calls: limit,
            }),
          };
        }

        log.restart();

        const enough = yield* accepted(writeWithSaved(host, saved, limited(calls), work));

        expectEqual(expectAccepted(enough), acceptedWrite);

        expectEqual(log.steps, ["confirmation", "request"]);

        log.restart();

        const short = yield* accepted(writeWithSaved(host, saved, limited(calls - 1), work));

        expectRefusal(short, {
          _tag: "RepositoryFailure",
          reason: "Exhausted",
        });

        expectEqual(log.steps, []);

        expectEqual(writesAt(servers.first).length, 2);
      },
    ),
  ),
);

it.live(
  "refuse work for another provider without running it",
  onServers(
    Effect.fn(
      /** The bound provider runs the work, and another one is misconfigured. */
      function* bindOtherProvider(servers) {
        const host = servers.host();

        const saved = yield* savedTarget(host);

        const caller = callerFor(firstSite.alias);

        const control = countedWork();

        yield* accepted(writeWithSaved(host, saved, caller, githubWork(control.work)));

        const other = countedWork();

        yield* refused(
          writeWithSaved(host, saved, caller, {
            provider: "gitlab",
            run: other.work,
          }),
          misconfigured,
        );

        expectEqual([control.runs(), other.runs()], [1, 0]);
      },
    ),
  ),
);

it.live(
  "keep the token out of the inspected form of what a writing work receives",
  onServers(
    Effect.fn(
      /** The write carries the real token, and inspecting the input does not show it. */
      function* inspectWriteInput(servers) {
        const host = servers.host();

        const saved = yield* savedTarget(host);

        const token = syntheticToken(firstSite.instance);

        servers.first.answerWrite("POST", sampleWriteRoute, createdPull);

        /** Inspect the input, then write with it. */
        function run(verified: VerifiedWrite) {
          const shown = inspect(verified, {
            depth: Infinity,
          });

          return Effect.as(verified.api.write(sampleWrite, unopposed), shown);
        }

        const shown = yield* accepted(
          writeWithSaved(host, saved, callerFor(firstSite.alias), githubWork(run)),
        );

        expectEqual(writesAt(servers.first)[0]?.authorization, `Bearer ${token}`);

        expectWithout(shown, [token]);
      },
    ),
  ),
);
