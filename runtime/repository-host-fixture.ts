import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Effect, Layer, Result, Schema as S } from "effect";
import type {
  ChangeLink,
  Directory,
  RepositoryChange,
  RepositoryInstance,
  RepositoryMapping,
} from "../core/repository.ts";
import { localSecrets } from "../policies/local-secrets.ts";
import type { SecretReference } from "../policies/secrets.ts";
import { createRegistry, type Registration } from "./adapters.ts";
import { github } from "./github.ts";
import { gitlab } from "./gitlab.ts";
import {
  registerProvider,
  RepositoryFailure,
  repositoryUsage,
  RepositoryUsage,
  type RepositoryApi,
  type RepositoryHost,
  type RepositoryProvider,
  type RepositoryUsageReport,
  type SecretBoundary,
} from "./repository-host.ts";

/** Serve every API below a path of its own, so that a client cannot assume the origin's root. */
const apiPath = "/custom/api";

/** Name the header that carries the API version of the controlled provider. */
const controlledVersionHeader = "x-controlled-api-version";

/** List the headers in which a provider states its API version. */
const versionHeaders = ["x-github-api-version", controlledVersionHeader];

/** Name the repository path that exists on every server under a different identifier. */
export const samplePath = ["acme", "widgets"] as const;

/** Name the change number that exists on every server with different repositories. */
export const sampleNumber = 7;

/** Select the wire format that a host uses for one of its installations. */
export type ProviderForm =
  /** Use the GitHub adapter. */
  | "github"
  /** Use the GitLab adapter. */
  | "gitlab"
  /** Use the complete provider of this fixture, which depends on neither adapter. */
  | "controlled";

/** Describe the synthetic deployment behind one wire format. */
type Deployment = {
  /** Name the API version that the installation is configured with. */
  readonly apiVersion: string;

  /** Name the release that the server reports by default and the directory lists as tested. */
  readonly release: string;
};

const deployments: Readonly<Record<ProviderForm, Deployment>> = {
  github: {
    apiVersion: "2022-11-28",
    release: "3.19.0",
  },
  gitlab: {
    apiVersion: "v4",
    release: "18.6.0",
  },
  controlled: {
    apiVersion: "1",
    release: "1.0.0",
  },
};

/** Supply the identities that one server reports by default, in decimal digits. */
type Identities = {
  /** Identify the account that owns the credential. */
  readonly principalId: string;

  /** Identify the repository at the sample path. */
  readonly repositoryId: string;

  /** Identify the fork that the sample change comes from. */
  readonly forkId: string;
};

/** Supply one HTTP answer. */
export type Answer = {
  /** Supply the HTTP status code. */
  readonly status: number;

  /** Supply response headers. They override the default JSON content type. */
  readonly headers: Readonly<Record<string, string>>;

  /** Supply the body. Text is sent unchanged, so it can be malformed. Other values become JSON. */
  readonly body: unknown;
};

/** Receive what one server saw of a request. */
export type ReceivedRequest = {
  /** Receive the HTTP method. */
  readonly method: string;

  /** Receive the request target as sent, including its percent encoding and any query. */
  readonly path: string;

  /** Receive the authorization header, or null when the request carried none. */
  readonly authorization:
    /** The request carried this credential. */
    | string
    /** The request carried no credential. */
    | null;

  /** Receive GitLab's private token header, or null when the request carried none. */
  readonly privateToken:
    /** The request carried this token. */
    | string
    /** The request carried no private token. */
    | null;

  /** Receive the API version header of any provider, or null when the request carried none. */
  readonly version:
    /** The request asked for this version. */
    | string
    /** The request named no version in a header. */
    | null;

  /** Receive the media type of the body, or null when the request named none. */
  readonly contentType:
    /** The request named this type. */
    | string
    /** The request named no type. */
    | null;

  /** Receive the complete body as text. It is empty for a request without a body. */
  readonly body: string;
};

/** Name the methods that change something at a host. */
export type WriteMethod =
  /** Create a resource. */
  | "POST"
  /** Change some fields of a resource. */
  | "PATCH"
  /** Replace a resource. */
  | "PUT";

/** Read one header, treating a repeated header as its joined values. */
function headerValue({ headers }: IncomingMessage, name: string) {
  const value = headers[name];

  return Array.isArray(value) ? value.join(", ") : (value ?? null);
}

/** Read the version from whichever provider header the request carries. */
function requestedVersion(request: IncomingMessage) {
  for (const name of versionHeaders) {
    const version = headerValue(request, name);

    if (version !== null) {
      return version;
    }
  }

  return null;
}

/** Record a request with its complete body before it is answered. */
function receivedRequest(request: IncomingMessage, body: string): ReceivedRequest {
  return {
    method: request.method ?? "",
    path: request.url ?? "",
    authorization: headerValue(request, "authorization"),
    privateToken: headerValue(request, "private-token"),
    version: requestedVersion(request),
    contentType: headerValue(request, "content-type"),
    body,
  };
}

/**
 * Build a successful JSON answer.
 * @param body Value to send as JSON, or text to send unchanged.
 * @param headers Additional response headers.
 * @returns An answer with status 200.
 */
export function success(body: unknown, headers: Answer["headers"] = {}): Answer {
  return {
    status: 200,
    headers,
    body,
  };
}

/**
 * Build a redirect, for example to the server that nobody approved.
 * @param location Absolute address for the location header.
 * @param status Redirect status code.
 * @returns An answer without a useful body.
 */
export function redirect(location: string, status = 302): Answer {
  return {
    status,
    headers: {
      location,
    },
    body: {},
  };
}

/** Answer a route that the test left unset. */
function missingRoute(): Answer {
  return {
    status: 404,
    headers: {},
    body: {
      message: "Not Found",
    },
  };
}

/** Encode one path segment, ignoring the position that a collection passes along. */
function encodeSegment(segment: string) {
  return encodeURIComponent(segment);
}

/** Join path segments with slashes after encoding each one. */
function joinSegments(path: readonly string[]) {
  return path.map(encodeSegment).join("/");
}

/** Name the GitHub route of a repository. */
function githubRepository(path: readonly string[]) {
  return `/repos/${joinSegments(path)}`;
}

/** Name the GitHub route of a pull request. */
function githubChange(path: readonly string[], number: number) {
  return `${githubRepository(path)}/pulls/${number}`;
}

/** Name the GitLab route of a project, whose whole path forms one encoded segment. */
function gitlabRepository(path: readonly string[]) {
  return `/projects/${encodeURIComponent(path.join("/"))}`;
}

/** Name the GitLab route of a merge request. */
function gitlabChange(path: readonly string[], number: number) {
  return `${gitlabRepository(path)}/merge_requests/${number}`;
}

/** Name the controlled provider's route of a repository. */
function controlledRepositoryRoute(path: readonly string[]) {
  return `/stores/${joinSegments(path)}`;
}

/** Name the controlled provider's route of a change. */
function controlledChangeRoute(path: readonly string[], number: number) {
  return `${controlledRepositoryRoute(path)}/proposals/${number}`;
}

/** Name the routes below the API root for each wire format. */
export const routes = {
  github: {
    principal: "/user",
    repository: githubRepository,
    change: githubChange,
  },
  gitlab: {
    release: "/version",
    principal: "/user",
    repository: gitlabRepository,
    change: gitlabChange,
  },
  controlled: {
    release: "/about",
    principal: "/account",
    repository: controlledRepositoryRoute,
    change: controlledChangeRoute,
  },
};

/**
 * Build the detector of a read of one repository itself, which also reports its readers.
 * @param repositoryPath Path of the repository at GitHub or GitLab.
 * @returns The detector.
 */
export function readsRepositoryAt(repositoryPath: readonly string[]) {
  /** Match the route of either provider at the end of the address. */
  function readsRepository({ path }: ReceivedRequest) {
    const inGithubForm = path.endsWith(routes.github.repository(repositoryPath));

    const inGitlabForm = path.endsWith(routes.gitlab.repository(repositoryPath));

    return inGithubForm || inGitlabForm;
  }

  return readsRepository;
}

/** Detect a request that changes something at the host. */
function changesHost({ method }: ReceivedRequest) {
  return method !== "GET";
}

/**
 * Detect a write whose directly preceding request read the readers of one repository.
 * @param requests Requests in the order of their arrival.
 * @param repositoryPath Path of the repository.
 * @returns False as well without a write, or if the first request is one.
 */
export function readersWereReadLast(
  requests: readonly ReceivedRequest[],
  repositoryPath: readonly string[],
) {
  const beforeWrite = requests[requests.findIndex(changesHost) - 1];

  return beforeWrite !== undefined && readsRepositoryAt(repositoryPath)(beforeWrite);
}

/** Serve the account route that GitHub and GitLab share, with the release header of GitHub. */
function sharedAnswers({ principalId }: Identities): (readonly [string, Answer])[] {
  const account = success(
    {
      id: Number(principalId),
    },
    {
      "x-github-enterprise-version": deployments.github.release,
    },
  );

  return [[routes.github.principal, account]];
}

/** Serve the sample repository and pull request in GitHub's form. */
function githubAnswers({ repositoryId, forkId }: Identities): (readonly [string, Answer])[] {
  const repository = success({
    id: Number(repositoryId),
    full_name: samplePath.join("/"),
  });

  const change = success({
    number: sampleNumber,
    head: {
      repo: {
        id: Number(forkId),
      },
    },
    base: {
      repo: {
        id: Number(repositoryId),
      },
    },
  });

  return [
    [githubRepository(samplePath), repository],
    [githubChange(samplePath, sampleNumber), change],
  ];
}

/** Serve the release, sample project and merge request in GitLab's form. */
function gitlabAnswers({ repositoryId, forkId }: Identities): (readonly [string, Answer])[] {
  const release = success({
    version: deployments.gitlab.release,
    revision: "0000000",
  });

  const repository = success({
    id: Number(repositoryId),
    path_with_namespace: samplePath.join("/"),
  });

  // GitLab also returns a global id, which must never stand in for the project's own number.
  const change = success({
    id: 9000 + sampleNumber,
    iid: sampleNumber,
    source_project_id: Number(forkId),
    target_project_id: Number(repositoryId),
  });

  return [
    [routes.gitlab.release, release],
    [gitlabRepository(samplePath), repository],
    [gitlabChange(samplePath, sampleNumber), change],
  ];
}

/** Serve the release, account, sample repository and change in the controlled form. */
function controlledAnswers(identities: Identities): (readonly [string, Answer])[] {
  const { principalId, repositoryId, forkId } = identities;

  const release = success({
    release: deployments.controlled.release,
  });

  const account = success({
    account: principalId,
  });

  const repository = success({
    store: repositoryId,
  });

  const change = success({
    number: sampleNumber,
    from: forkId,
    to: repositoryId,
  });

  return [
    [routes.controlled.release, release],
    [routes.controlled.principal, account],
    [controlledRepositoryRoute(samplePath), repository],
    [controlledChangeRoute(samplePath, sampleNumber), change],
  ];
}

/** Collect the default answers of one server in every wire format. */
function defaultAnswers(identities: Identities) {
  return [
    ...sharedAnswers(identities),
    ...githubAnswers(identities),
    ...gitlabAnswers(identities),
    ...controlledAnswers(identities),
  ];
}

/** Write one answer, adding a JSON content type unless the answer names another. */
function send(response: ServerResponse, { status, headers, body }: Answer) {
  response.writeHead(status, {
    "content-type": "application/json",
    ...headers,
  });

  response.end(typeof body === "string" ? body : JSON.stringify(body));
}

/** Send an answer once it is ready. A test can hold it, so that a later request overtakes it. */
async function sendReady(
  response: ServerResponse,
  reply:
    /** An answer that is known at once. */
    | Answer
    /** An answer that the test still holds. */
    | Promise<Answer>,
) {
  send(response, await reply);
}

/** Hold the answers and the request log of one server. */
function requestRecorder(identities: Identities) {
  const requests: ReceivedRequest[] = [];

  const replies = new Map<string, (request: ReceivedRequest) => Answer | Promise<Answer>>();

  /** Compute the answer when a read arrives, so that a test can change state in between. */
  function answerWith(route: string, reply: () => Answer) {
    replies.set(`GET ${apiPath}${route}`, reply);
  }

  /** Let a test hold the answer to a read, so that a later request can overtake it. */
  function answerLater(route: string, reply: () => Promise<Answer>) {
    replies.set(`GET ${apiPath}${route}`, reply);
  }

  /** Compute the answer to a write from the request. A write without an answer is not found. */
  function answerWrite(
    method: WriteMethod,
    route: string,
    reply: (request: ReceivedRequest) => Answer,
  ) {
    replies.set(`${method} ${apiPath}${route}`, reply);
  }

  /** Fix the answer to every later request for a route below the API root. */
  function answer(route: string, reply: Answer) {
    /** Return the same answer each time. */
    function fixedReply() {
      return reply;
    }

    answerWith(route, fixedReply);
  }

  for (const [route, reply] of defaultAnswers(identities)) {
    answer(route, reply);
  }

  /** Log every complete request, including one for a route without an answer. */
  function receive(request: IncomingMessage, response: ServerResponse) {
    const chunks: Buffer[] = [];

    /** Keep one part of the body. */
    function keepChunk(chunk: Buffer) {
      chunks.push(chunk);
    }

    /** Log the request and answer it once its body is complete. */
    function answerRequest() {
      const received = receivedRequest(request, Buffer.concat(chunks).toString("utf8"));

      requests.push(received);

      const reply = replies.get(`${received.method} ${received.path}`) ?? missingRoute;

      void sendReady(response, reply(received));
    }

    request.on("data", keepChunk);

    request.on("end", answerRequest);
  }

  return {
    answer,
    answerWith,
    answerLater,
    answerWrite,
    receive,

    /** Copy the log, so that a later request does not change an earlier result. */
    requests: (): readonly ReceivedRequest[] => [...requests],
  };
}

/** Reject a listener without a TCP port before building its address. */
function isTcpAddress(address: ReturnType<Server["address"]>): address is AddressInfo {
  return typeof address === "object" && address !== null;
}

/** Bind a server to a free loopback port and return its origin. */
async function listen(server: Server) {
  server.listen(0, "127.0.0.1");

  await once(server, "listening");

  const address = server.address();

  if (!isTcpAddress(address)) {
    throw Error("The loopback server has no TCP port");
  }

  return `http://127.0.0.1:${address.port}`;
}

/** Stop a server and drop its connections, since a client can keep an idle one open. */
async function close(server: Server) {
  const closed = once(server, "close");

  server.close();

  server.closeAllConnections();

  await closed;
}

/** Start one server with default answers for its own identities. */
async function openServer(identities: Identities) {
  const { receive, ...controls } = requestRecorder(identities);

  const server = createServer(receive);

  const origin = await listen(server);

  return {
    server,
    controls: {
      ...controls,
      ...identities,

      /** Supply the web origin, which differs from every other server by its port. */
      origin,

      /** Supply the address that the routes are relative to. */
      apiRoot: origin + apiPath,
    },
  };
}

/** Run one server until the surrounding scope ends. */
const loopbackServer = Effect.fn(function* (identities: Identities) {
  /** Start the server when the scope acquires it. */
  function open() {
    return openServer(identities);
  }

  const { controls } = yield* Effect.acquireRelease(
    Effect.promise(open),
    /** Close the server even if the test failed or was interrupted. */
    function release({ server }) {
      /** Wait until the port is free again. */
      function closeServer() {
        return close(server);
      }

      return Effect.promise(closeServer);
    },
  );

  return controls;
});

/** Control the answers of one server and read its request log. */
export type LoopbackServer = Awaited<ReturnType<typeof openServer>>["controls"];

/** Decode the controlled provider's release. */
const decodeAbout = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the release, or null when the installation hides it. */
    release: S.NullOr(S.String),
  }),
);

/** Decode the controlled provider's account. */
const decodeAccount = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the account identifier. */
    account: S.String,
  }),
);

/** Decode the controlled provider's repository. */
const decodeStore = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the repository identifier. */
    store: S.String,
  }),
);

/** Decode the controlled provider's change. */
const decodeProposal = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the change number. */
    number: S.Int,

    /** Receive the identifier of the source repository. */
    from: S.String,

    /** Receive the identifier of the target repository. */
    to: S.String,
  }),
);

/** State the version in a header of the controlled provider. */
function controlledHeaders(apiVersion: string) {
  return {
    [controlledVersionHeader]: apiVersion,
  };
}

/** Recognize links that end in "proposals" and a number. */
function readControlledChange(segments: readonly string[]):
  /** The link names one change. */
  | ChangeLink
  /** The link names something else. */
  | undefined {
  const [marker, number] = segments.slice(-2);

  /** The last two segments do not form a change. */
  function isOtherPage() {
    return marker !== "proposals" || !/^[1-9][0-9]*$/u.test(number ?? "");
  }

  if (isOtherPage()) {
    return undefined;
  }

  return {
    path: segments.slice(0, -2),
    number: Number(number),
  };
}

/** Implement the provider contract completely, so that tests do not depend on a real wire format. */
function controlledProvider(instance: string): RepositoryProvider {
  /** Hide the decoding error, which can quote the body. */
  function invalidReport() {
    return new RepositoryFailure({
      instance,
      reason: "InvalidReport",
    });
  }

  /** Read one resource and require its documented form. */
  const read = Effect.fn(function* <A>(
    api: RepositoryApi,
    segments: readonly string[],
    decode: (body: unknown) => Effect.Effect<A, unknown>,
  ) {
    const { body } = yield* api.get(segments);

    return yield* decode(body).pipe(Effect.mapError(invalidReport));
  });

  /** Read the release from the installation's description. */
  const release = Effect.fn(function* (api: RepositoryApi) {
    const about = yield* read(api, ["about"], decodeAbout);

    return about.release;
  });

  /** Read the account behind the credential. */
  const principal = Effect.fn(function* (api: RepositoryApi) {
    const { account } = yield* read(api, ["account"], decodeAccount);

    return account;
  });

  /** Read the repository's identifier. */
  const repository = Effect.fn(function* (api: RepositoryApi, path: readonly string[]) {
    const { store } = yield* read(api, ["stores", ...path], decodeStore);

    return store;
  });

  /** Read both sides of a change. */
  const change = Effect.fn(function* (api: RepositoryApi, path: readonly string[], number: number) {
    const segments = ["stores", ...path, "proposals", String(number)];

    const proposal = yield* read(api, segments, decodeProposal);

    const observed: RepositoryChange = {
      kind: "change",
      number: proposal.number,
      sourceRepositoryId: proposal.from,
      targetRepositoryId: proposal.to,
    };

    return observed;
  });

  return {
    name: "controlled",
    verification: "controlled",
    credential: {
      header: "authorization",
      prefix: "Controlled ",
    },
    headers: controlledHeaders,
    readChange: readControlledChange,
    release,
    principal,
    repository,
    change,
  };
}

/** Register the controlled provider, optionally declaring that it reports usage. */
export function controlledRepository(
  instance: RepositoryInstance,
  offersUsage = false,
): Registration<RepositoryProvider> {
  const capabilities = offersUsage ? [repositoryUsage.capability] : [];

  return registerProvider(instance, controlledProvider(instance.id), capabilities);
}

/** Name one approved installation and the alias of its sample repository. */
type Site = {
  /** Name the installation, which also names its adapter. */
  readonly instance: string;

  /** Name the sample repository. It differs from the installation, so that a mix-up is visible. */
  readonly alias: string;
};

/** Name the installation on the first approved server. */
export const firstSite: Site = {
  instance: "host-a",
  alias: "widgets-a",
};

/** Name the installation on the second approved server. */
export const secondSite: Site = {
  instance: "host-b",
  alias: "widgets-b",
};

/**
 * Name the synthetic secret of an installation.
 * @param instance Installation name in lowercase letters, digits and hyphens.
 * @returns An alias in the form that a secret reference accepts.
 */
function secretAlias(instance: string) {
  return `token-${instance}`;
}

/**
 * Name the token an installation holds before any rotation.
 * @param instance Installation name.
 * @returns Synthetic text that no real host accepts.
 */
export function syntheticToken(instance: string) {
  return `synthetic-${instance}-initial`;
}

/** Point an alias at the synthetic keychain, whose reads can be counted. */
function keychainEntry(account: string) {
  return {
    source: "keychain" as const,
    service: "tessera-repository-fixture",
    account,
  };
}

/** Hold rotating credentials behind the real secret provider and count each read. */
function syntheticVault(sites: readonly Site[]) {
  const tokens = new Map<string, string>();

  const bindings = new Map<string, ReturnType<typeof keychainEntry>>();

  const credentials = new Map<string, SecretReference>();

  for (const { instance } of sites) {
    const id = secretAlias(instance);

    tokens.set(id, syntheticToken(instance));

    bindings.set(id, keychainEntry(id));

    credentials.set(instance, {
      owner: "harness",
      id,
    });
  }

  let reads = 0;

  /** Count the read before answering, so that a missing token counts too. */
  function readToken({ account }: Pick<ReturnType<typeof keychainEntry>, "account">) {
    reads += 1;

    return Promise.resolve(tokens.get(account));
  }

  /** Authorize and deliver through the production provider, with only the storage replaced. */
  function secrets({ authorize, consume }: SecretBoundary) {
    return localSecrets({
      bindings,
      environment: {},
      keychain: readToken,
      authorize,
      consume,
    });
  }

  /** Replace an installation's token without changing its reference. */
  function rotate(instance: string, token: string) {
    tokens.set(secretAlias(instance), token);
  }

  return {
    credentials,
    secrets,
    rotate,

    /** Count the values read from storage. A denied request reads none. */
    secretReads: () => reads,
  };
}

/** Choose the wire format of each approved installation. */
export type HostOptions = {
  /** Select the format of the first installation. It is GitHub by default. */
  readonly first?: ProviderForm;

  /** Select the format of the second installation. It is GitLab by default. */
  readonly second?: ProviderForm;

  /** Declare the usage report on every controlled installation. It is absent by default. */
  readonly offersUsage?: boolean;
};

/** Say where one server listens and which identities it reports, whatever process runs it. */
type ServerFacts = Pick<
  LoopbackServer,
  /** Supply the web origin. */
  | "origin"
  /** Supply the address that the routes are relative to. */
  | "apiRoot"
  /** Identify the repository at the sample path. */
  | "repositoryId"
  /** Identify the account that owns the credential. */
  | "principalId"
>;

/** Describe both approved servers of a host. */
type ApprovedServers = {
  /** Describe the server of the first installation. */
  readonly first: ServerFacts;

  /** Describe the server of the second installation. */
  readonly second: ServerFacts;
};

/** Supply the credentials of a host together with the provider that reads them. */
type VaultAccess = Pick<
  ReturnType<typeof syntheticVault>,
  /** Refer to the credential of each installation. */
  | "credentials"
  /** Read the credential behind a reference. */
  | "secrets"
>;

/** Describe an installation that a server simulates in one wire format. */
function instanceOn(
  { origin, apiRoot }: ServerFacts,
  { instance }: Site,
  form: ProviderForm,
): RepositoryInstance {
  const { apiVersion, release } = deployments[form];

  return {
    id: instance,
    webOrigin: origin,
    apiRoot,
    apiVersion,
    releases: [release],
    sshHosts: [`${instance}.ssh.test`],
  };
}

/** Map a site's alias to the identities that its server reports by default. */
function mappingOn(
  { repositoryId, principalId }: ServerFacts,
  { instance, alias }: Site,
): RepositoryMapping {
  return {
    alias,
    instance,
    path: samplePath,
    repositoryId,
    principalId,
  };
}

/** Register the adapter that speaks the chosen wire format. */
function registrationFor(form: ProviderForm, instance: RepositoryInstance, offersUsage: boolean) {
  if (form === "github") {
    return github(instance);
  }

  if (form === "gitlab") {
    return gitlab(instance);
  }

  return controlledRepository(instance, offersUsage);
}

/**
 * Build a complete host for two approved servers that already run. It starts no server, so another
 * process than the one of the servers can use it.
 * @param servers Addresses and identities of both servers.
 * @param options Wire format of each installation, and whether a controlled provider reports usage.
 * @param vault Credentials of both installations. By default the host holds the initial ones.
 * @returns The configured host.
 */
export function hostAt(
  { first, second }: ApprovedServers,
  options: HostOptions = {},
  vault: VaultAccess = syntheticVault([firstSite, secondSite]),
): RepositoryHost {
  const {
    first: firstForm = "github",
    second: secondForm = "gitlab",
    offersUsage = false,
  } = options;

  const firstInstance = instanceOn(first, firstSite, firstForm);

  const secondInstance = instanceOn(second, secondSite, secondForm);

  // Built without createDirectory, so a test of the lookup cannot fail on the directory rules.
  const directory: Directory = {
    instances: new Map([
      [firstSite.instance, firstInstance],
      [secondSite.instance, secondInstance],
    ]),
    mappings: new Map([
      [firstSite.alias, mappingOn(first, firstSite)],
      [secondSite.alias, mappingOn(second, secondSite)],
    ]),
  };

  const registry = Result.getOrThrow(
    createRegistry([
      registrationFor(firstForm, firstInstance, offersUsage),
      registrationFor(secondForm, secondInstance, offersUsage),
    ]),
  );

  return {
    directory,
    registry,
    credentials: vault.credentials,
    environment: {},
    fetch: globalThis.fetch,
    secrets: vault.secrets,
  };
}

/**
 * Run two approved servers and one that no directory lists, until the scope ends.
 * Every server answers the same path and number with its own identities.
 */
export const repositoryServers = Effect.fn(function* () {
  const first = yield* loopbackServer({
    principalId: "11",
    repositoryId: "101",
    forkId: "102",
  });

  const second = yield* loopbackServer({
    principalId: "21",
    repositoryId: "201",
    forkId: "202",
  });

  // It answers plausibly, so a client that follows a redirect gets a result instead of an error.
  const unapproved = yield* loopbackServer({
    principalId: "31",
    repositoryId: "301",
    forkId: "302",
  });

  const vault = syntheticVault([firstSite, secondSite]);

  const approved: ApprovedServers = {
    first,
    second,
  };

  /** Build a complete host for both approved servers. Override a field by spreading the result. */
  function host(options: HostOptions = {}) {
    // Every host of one test shares the vault, so a rotation reaches all of them.
    return hostAt(approved, options, vault);
  }

  /** Count the requests that both approved servers received. */
  function measuredUsage(): RepositoryUsageReport {
    return {
      calls: first.requests().length + second.requests().length,
      tokens: 0,
    };
  }

  return {
    first,
    second,
    unapproved,
    host,
    rotate: vault.rotate,
    secretReads: vault.secretReads,

    /** Supply the service behind the usage capability of a controlled installation. */
    usage: Layer.succeed(RepositoryUsage, {
      read: Effect.sync(measuredUsage),
    }),
  };
});
