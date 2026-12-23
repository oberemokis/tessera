import type { ReadableStream } from "node:stream/web";
import { isDeepStrictEqual } from "node:util";
import { Context, Data, Effect, Redacted, Result, Schema as S, type Layer } from "effect";
import type { Binding } from "../core/binding.ts";
import {
  decodeRepositoryBinding,
  isLoopbackAddress,
  isProtectedAddress,
  parseReference,
  ReferenceRejected,
  type Directory,
  type HostBudget,
  type HostBudgetProblem,
  type ReadChange,
  type RepositoryBinding,
  type RepositoryChange,
  type RepositoryInstance,
  type RepositoryReference,
  type SelectedRepository,
} from "../core/repository.ts";
import { AccessDenied } from "../policies/access.ts";
import type { localSecrets } from "../policies/local-secrets.ts";
import {
  admitRepository,
  authorizeScope,
  type RepositoryDenied,
} from "../policies/repository-access.ts";
import { SecretFailure, SecretProvider, type SecretReference } from "../policies/secrets.ts";
import {
  recallBinding,
  resolveBinding,
  type BindingFailure,
  type NativeExtension,
  type Registration,
  type Registry,
} from "./adapters.ts";

/** Identify the contract that every repository host adapter implements. */
export const repositoryContract = {
  id: "repository-lookup",
  version: "1",
} as const;

/** List the budget limits a host can account for. A lookup spends calls and never spends tokens. */
export const repositoryMeasures: readonly string[] = ["calls", "tokens"];

/** Explain why a host could not verify a repository, without any response content. */
export class RepositoryFailure extends Data.TaggedError("RepositoryFailure")<{
  /** Name the installation that the failure concerns. */
  readonly instance: string;

  /** Receive a stable failure category. */
  readonly reason:
    /** The connection could expose the credential. */
    | "UnsafeTransport"
    /** A controlled adapter was asked to serve an address outside the loopback. */
    | "Untested"
    /** The registered adapter was built for another installation than the directory lists. */
    | "Misconfigured"
    /** The host answered with a redirect, which is never followed. */
    | "Redirected"
    /** The host does not serve the configured API version, or reports a release that is not listed. */
    | "UnsupportedVersion"
    /** The host refused the credential or hides the resource from it. */
    | "Refused"
    /** The host could not be reached or did not complete its answer. */
    | "Unavailable"
    /** The answer does not have the documented form. */
    | "InvalidReport"
    /** The lookup reached its call limit. */
    | "Exhausted"
    /** The host now reports an identity other than the saved one. */
    | "Changed";
}> {}

/** Refuse a stage whose budget sets a limit that the host cannot measure. */
export class HostBudgetRefused extends Data.TaggedError("HostBudgetRefused")<HostBudgetProblem> {}

/** Report what lookups spent. */
export type RepositoryUsageReport = {
  /** Count the requests sent to the host. */
  readonly calls: number;

  /** Receive zero, because no lookup uses a model. */
  readonly tokens: 0;
};

/** Read the usage that a host adapter reports outside the shared contract. */
export type RepositoryUsageReader = {
  /** Read the current totals without sending a request to the host. */
  readonly read: Effect.Effect<RepositoryUsageReport, RepositoryFailure>;
};

/** Read usage from a repository host that supplies this feature. */
export class RepositoryUsage extends Context.Service<RepositoryUsage, RepositoryUsageReader>()(
  "tessera/repository-host/RepositoryUsage",
) {}

/** Offer the usage report under the capability that a stage must enable. */
export const repositoryUsage: NativeExtension<RepositoryUsage, RepositoryUsageReader> = {
  capability: "repository-host/usage-report",
  service: RepositoryUsage,
};

/** Receive one successful answer from a host. */
export type RepositoryReply = {
  /** Receive the parsed body, which the adapter must decode before use. */
  readonly body: unknown;

  /** Read a response header by its case-insensitive name. */
  readonly header: (name: string) =>
    /** The answer carries the header. */
    | string
    /** The answer omits the header. */
    | null;
};

/** List every expected refusal of one read. */
export type ReadRefusal =
  /** The host supplied no usable answer. */
  | RepositoryFailure
  /** The caller may no longer read the target, whatever the host answered. */
  | AccessDenied;

/** Read from one installation. The host adds the credential, so an adapter never sees it. */
export type RepositoryApi = {
  /**
   * Read the resource below the API root. Each segment is encoded alone, including its slashes.
   * Access is checked again after the answer, before the adapter receives it.
   */
  readonly get: (segments: readonly string[]) => Effect.Effect<RepositoryReply, ReadRefusal>;
};

/** Describe where the credential goes. This is static data and never contains the token. */
export type CredentialHeader = {
  /** Name the request header that carries the token. */
  readonly header: string;

  /** Supply the text before the token, including any separating space. */
  readonly prefix: string;
};

/**
 * Translate one provider's wire format into the identities of the shared contract.
 * A read may send several requests, because the host checks access again after every answer.
 */
export type RepositoryProvider = {
  /** Name the provider. Keep the name stable, because another one blocks every saved binding. */
  readonly name: string;

  /** Declare the evidence behind this adapter for the installation it serves. */
  readonly verification:
    /** The adapter was observed against this installation. */
    | "live"
    /** Only controlled fixtures stand for this installation. */
    | "controlled";

  /** Describe how this provider receives the credential. */
  readonly credential: CredentialHeader;

  /** List the headers other than the credential that select the API version. */
  readonly headers: (apiVersion: string) => Record<string, string>;

  /** Recognize this provider's change links. */
  readonly readChange: ReadChange;

  /** Read the installation's release, or null when the provider publishes none. */
  readonly release: (api: RepositoryApi) => Effect.Effect<
    /** The installation reports this release. */
    | string
    /** The provider publishes no release. */
    | null,
    ReadRefusal
  >;

  /** Read the identifier of the account that owns the credential. */
  readonly principal: (api: RepositoryApi) => Effect.Effect<string, ReadRefusal>;

  /** Read the immutable identifier of the repository at a path. */
  readonly repository: (
    api: RepositoryApi,
    path: readonly string[],
  ) => Effect.Effect<string, ReadRefusal>;

  /**
   * Read the number and both repositories of one change. The adapter returns the number that the
   * answer names, and the host refuses any number other than the requested one.
   */
  readonly change: (
    api: RepositoryApi,
    path: readonly string[],
    number: number,
  ) => Effect.Effect<RepositoryChange, ReadRefusal>;
};

/** Bind secret access to one lookup, using the same callbacks as the local secret provider. */
export type SecretBoundary = Pick<
  Parameters<typeof localSecrets>[0],
  /** Decide whether the lookup may still use the credential. */
  | "authorize"
  /** Receive the credential for the duration of the lookup only. */
  | "consume"
>;

/** Supply everything a lookup trusts. No field comes from a request. */
export type RepositoryHost = {
  /** Supply the configured installations and repositories. */
  readonly directory: Directory;

  /** Supply the provider adapters, registered under the names of their installations. */
  readonly registry: Registry<RepositoryProvider>;

  /** Map each installation's name to the reference of its credential. */
  readonly credentials: ReadonlyMap<string, SecretReference>;

  /** Supply the variables of the process that sends the requests, as they can weaken transport. */
  readonly environment: Readonly<
    Record<
      string,
      /** The process sets this value. */
      | string
      /** The process does not set the variable. */
      | undefined
    >
  >;

  /** Send one HTTP request. */
  readonly fetch: typeof globalThis.fetch;

  /** Build the secret provider for the callbacks of one lookup. */
  readonly secrets: (boundary: SecretBoundary) => Layer.Layer<SecretProvider>;
};

/** Pair a stage's limits with their inspection, so that limits never arrive unchecked. */
export type InspectedBudget = {
  /** Supply the resolved resource limits of the stage. */
  readonly limits: HostBudget;

  /** Supply the result of the preflight inspection for the measures of a repository host. */
  readonly problem:
    /** The host cannot measure a limit, so the lookup must stop before it reads a secret. */
    | HostBudgetProblem
    /** The host can measure every limit that is set. */
    | null;
};

/** Identify who reads, for which project and under which limits. */
export type RepositoryCaller = {
  /** Identify the actor who asks for the lookup. */
  readonly actorId: string;

  /** Identify the project whose policy applies. */
  readonly projectId: string;

  /** Resolve current access facts from a trusted source. It runs again at each boundary. */
  readonly facts: Effect.Effect<unknown, AccessDenied>;

  /** Optionally limit the lookup. Omit it only when the stage sets no resource limits. */
  readonly budget?: InspectedBudget;
};

/** Ask for the verified identities behind one reference. */
export type RepositoryLookup = RepositoryCaller & {
  /** Name the stage that needs the repository. */
  readonly stage: string;

  /** Supply the untrusted reference to match against the directory. */
  readonly reference: RepositoryReference;

  /** List the capabilities the stage cannot run without. */
  readonly required: readonly string[];

  /** List the capabilities whose absence becomes a recorded gap. */
  readonly optional: readonly string[];
};

/** List every expected refusal of a lookup or a confirmation. */
export type RepositoryRefusal =
  /** The reference selects no configured repository. */
  | ReferenceRejected
  /** Current policy does not permit the read. */
  | AccessDenied
  /** The registry has no usable adapter for the installation. */
  | BindingFailure
  /** The credential could not be read or delivered. */
  | SecretFailure
  /** The host returned another repository or account. */
  | RepositoryDenied
  /** The host could not verify the identities. */
  | RepositoryFailure
  /** The stage sets a limit that the host cannot measure. */
  | HostBudgetRefused;

/**
 * List the values that identify a registration, in a fixed order because bindings save a digest.
 * The provider's name comes first, so that a saved binding shows which provider verified it.
 * The SSH hosts are left out, so that adding one does not block a saved operation.
 */
function registrationIdentity(
  { name }: RepositoryProvider,
  { webOrigin, apiRoot, apiVersion }: RepositoryInstance,
) {
  return [name, webOrigin, apiRoot, apiVersion];
}

/**
 * Register a provider for one installation under the installation's name.
 * @param instance Trusted installation that the adapter serves.
 * @param implementation Provider translation for that installation.
 * @param capabilities Names of the optional features the adapter really supplies.
 * @returns A registration whose identity covers the provider, the addresses and the API version.
 */
export function registerProvider(
  instance: RepositoryInstance,
  implementation: RepositoryProvider,
  capabilities: readonly string[] = [],
): Registration<RepositoryProvider> {
  /** Identify the provider and the installation that this adapter was built for. */
  function identity() {
    return registrationIdentity(implementation, instance);
  }

  return {
    adapter: instance.id,
    contract: repositoryContract,
    support: {
      capabilities,
      unverified: [],

      // A lookup opens no session, so nothing proves that preparing one would be isolated.
      preparation: "unsafe",
    },
    identity,
    implementation,
  };
}

/**
 * Build a failure that names only the installation and the category of the fault.
 * @param instance Installation whose name the failure carries.
 * @param reason Stable category of the fault.
 * @returns A failure without a cause, since a cause can quote the credential.
 */
export function repositoryFailure(
  { id }: RepositoryInstance,
  reason: RepositoryFailure["reason"],
): RepositoryFailure {
  return new RepositoryFailure({
    instance: id,
    reason,
  });
}

/** Accept a positive number that JSON carried without losing a digit. */
function isExactIdentifier(value: number) {
  return Number.isSafeInteger(value) && value > 0;
}

/** Supply an identifier or a change number that a host reports as a JSON number. */
export const HostId = S.Int.check(S.makeFilter(isExactIdentifier));

/**
 * Read the change number that ends the path of a link.
 * @param text Untrusted path segment, or nothing when the path is too short.
 * @returns The number, or nothing for text that is not the one spelling of a safe positive integer.
 */
export function parseChangeNumber(
  text:
    /** The path has this segment. */
    | string
    /** The path ends earlier. */
    | undefined,
) {
  // Another spelling of the same number, such as 07, would give one change two links.
  if (!/^[1-9][0-9]*$/u.test(text ?? "")) {
    return undefined;
  }

  const number = Number(text);

  return Number.isSafeInteger(number) ? number : undefined;
}

/** Read one resource and keep only its documented fields. A failure of the API stays unchanged. */
export const readReport = Effect.fn(function* <A>(
  api: RepositoryApi,
  instance: RepositoryInstance,
  segments: readonly string[],
  decode: (body: unknown) => Effect.Effect<A, unknown>,
) {
  /** Drop the decoding error, which can quote the body. */
  function invalidReport() {
    return repositoryFailure(instance, "InvalidReport");
  }

  const { body } = yield* api.get(segments);

  return yield* decode(body).pipe(Effect.mapError(invalidReport));
});

/** Limit all requests of one lookup together, so that a slow host cannot hold a stage open. */
const requestDeadline = "30 seconds";

/** Limit one answer to 5 MiB, so that a host cannot exhaust the memory of this process. */
const maxAnswerBytes = 5 * 1024 * 1024;

/** List the variables that use a proxy, print the credential or change the certificate checks. */
const transportVariables = new Set([
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "BUN_CONFIG_VERBOSE_FETCH",
  "NODE_TLS_REJECT_UNAUTHORIZED",
]);

/** Detect a variable of the sending process that is set and can weaken its transport. */
function canWeakenTransport([name, value]: [string, RepositoryHost["environment"][string]]) {
  // HTTP clients read the proxy names in upper and lower case, even for an address on the loopback.
  // Any text counts, so that safety does not depend on which values the runtime acts on.
  return transportVariables.has(name.toUpperCase()) && Boolean(value);
}

/** Accept only a transport that hands the credential to nobody but the configured address. */
function isSafeTransport(
  { apiRoot }: RepositoryInstance,
  environment: RepositoryHost["environment"],
) {
  return isProtectedAddress(apiRoot) && !Object.entries(environment).some(canWeakenTransport);
}

/** Accept an adapter without live evidence only for an installation on this machine. */
function hasSufficientEvidence(
  { apiRoot }: RepositoryInstance,
  { verification }: RepositoryProvider,
) {
  return verification === "live" || isLoopbackAddress(apiRoot);
}

/** Refuse an adapter built for another installation, whose evidence says nothing about this one. */
function requireMatchingAdapter(
  { identity, implementation }: Registration<RepositoryProvider>,
  instance: RepositoryInstance,
): Result.Result<void, RepositoryFailure> {
  if (!isDeepStrictEqual(identity(), registrationIdentity(implementation, instance))) {
    return Result.fail(repositoryFailure(instance, "Misconfigured"));
  }

  return Result.succeed(undefined);
}

/** Refuse a connection that must not receive a credential, before the credential is read. */
function requireTransport(
  instance: RepositoryInstance,
  environment: RepositoryHost["environment"],
  provider: RepositoryProvider,
): Result.Result<void, RepositoryFailure> {
  if (!isSafeTransport(instance, environment)) {
    return Result.fail(repositoryFailure(instance, "UnsafeTransport"));
  }

  if (!hasSufficientEvidence(instance, provider)) {
    return Result.fail(repositoryFailure(instance, "Untested"));
  }

  return Result.succeed(undefined);
}

/** Refuse limits that the inspection found unmeasurable. */
function requireMeasurableBudget({
  budget,
}: RepositoryCaller): Result.Result<void, HostBudgetRefused> {
  if (budget?.problem) {
    return Result.fail(new HostBudgetRefused(budget.problem));
  }

  return Result.succeed(undefined);
}

/** Match a segment that addresses another level of the path, or that has no percent encoding. */
const unusableSegment = /^\.{0,2}$|\p{Cs}/u;

/** Detect a segment that must not become part of an address. */
function isUnusableSegment(segment: string) {
  return unusableSegment.test(segment);
}

/** Encode one segment, including its slashes. */
function encodeSegment(segment: string) {
  return encodeURIComponent(segment);
}

/** Join the segments of a resource after encoding each one. */
function encodePath(segments: readonly string[]) {
  return segments.map(encodeSegment).join("/");
}

/** Accept an address only below the API root, however the parser read its path. */
function isBelow(root: URL, address: URL) {
  return address.origin === root.origin && address.pathname.startsWith(root.pathname);
}

/** Address a resource below the API root, or refuse segments that would leave it. */
function resourceAddress(
  instance: RepositoryInstance,
  segments: readonly string[],
): Result.Result<URL, RepositoryFailure> {
  if (segments.some(isUnusableSegment)) {
    return Result.fail(repositoryFailure(instance, "InvalidReport"));
  }

  // The closing slash keeps a sibling path with the same beginning outside the root.
  const root = new URL(`${instance.apiRoot}/`);

  const address = new URL(root.href + encodePath(segments));

  if (!isBelow(root, address)) {
    return Result.fail(repositoryFailure(instance, "InvalidReport"));
  }

  return Result.succeed(address);
}

/** Pair a caller with the configured target of one read. */
type Access = {
  /** Identify who reads and under which limits. */
  readonly caller: RepositoryCaller;

  /** Supply the configured installation and repository together with any requested change. */
  readonly target: SelectedRepository;
};

/** Check with fresh facts that the caller may read the target. Every run resolves them again. */
function checkAccess({ caller, target }: Access) {
  const { actorId, projectId, facts } = caller;

  return authorizeScope(
    {
      actorId,
      projectId,
      alias: target.mapping.alias,
    },
    facts,
  );
}

/** Share one permitted target, its adapter and its credential between the requests of a lookup. */
type Connection = Access & {
  /** Send one HTTP request. */
  readonly fetch: RepositoryHost["fetch"];

  /** Supply the adapter, which names the headers of a request. */
  readonly provider: RepositoryProvider;

  /** Supply the token, which only the function that builds a request may read. */
  readonly token: Redacted.Redacted<string>;

  /** Limit the number of requests. Infinity means that the stage sets no limit. */
  readonly callLimit: number;
};

/** Build the only request that carries the credential. No other function reads the token. */
function authorizedRequest(
  { target, provider, token }: Connection,
  signal: AbortSignal,
): RequestInit {
  const { header, prefix } = provider.credential;

  return {
    method: "GET",

    // A followed redirect could deliver the credential to a host that nobody approved.
    redirect: "manual",
    signal,
    headers: {
      ...provider.headers(target.instance.apiVersion),
      [header]: prefix + Redacted.value(token),
    },
  };
}

/** Detect an answer that points to another address. */
function isRedirect(status: number) {
  return status >= 300 && status < 400;
}

/** Detect an answer of a host that is overloaded or broken. */
function isOutage(status: number) {
  return status === 429 || status >= 500;
}

/** List the answers to an unknown API version. The host fixes the address, so no other cause remains. */
const versionStatuses = new Set([400, 410]);

/** List the answers that refuse the credential or hide a resource from it. */
const refusalStatuses = new Set([401, 403, 404]);

/** Classify a status, or return nothing for the only one whose body is read. */
function statusProblem(status: number):
  /** The answer is refused under this category. */
  | RepositoryFailure["reason"]
  /** The answer is successful. */
  | undefined {
  if (status === 200) {
    return undefined;
  }

  if (isRedirect(status)) {
    return "Redirected";
  }

  if (versionStatuses.has(status)) {
    return "UnsupportedVersion";
  }

  if (refusalStatuses.has(status)) {
    return "Refused";
  }

  return isOutage(status) ? "Unavailable" : "InvalidReport";
}

/**
 * Read a stream as text without holding more than one answer may contain.
 * @param stream Unread body of an answer.
 * @returns The complete text, or nothing as soon as the body exceeds the limit.
 */
async function readLimited(stream: ReadableStream<Uint8Array>) {
  const chunks: Uint8Array[] = [];

  let size = 0;

  for await (const chunk of stream) {
    size += chunk.byteLength;

    // Leaving the loop also cancels the stream, so the rest is never received.
    if (size > maxAnswerBytes) {
      return undefined;
    }

    chunks.push(chunk);
  }

  return Buffer.concat(chunks).toString("utf8");
}

/** Parse JSON, or return undefined, which no JSON text stands for. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Read the body of a successful answer, or return undefined unless it is JSON within the limit. */
async function readBody({ body }: Response): Promise<unknown> {
  if (!body) {
    return undefined;
  }

  const text = await readLimited(body);

  return text === undefined ? undefined : parseJson(text);
}

/** Classify an answer and read its body only if the host reports success. */
async function receiveReply(
  instance: RepositoryInstance,
  response: Response,
): Promise<Result.Result<RepositoryReply, RepositoryFailure>> {
  const problem = statusProblem(response.status);

  if (problem) {
    // Release the connection, because nothing reads the body of a refusal.
    await response.body?.cancel();

    return Result.fail(repositoryFailure(instance, problem));
  }

  const body = await readBody(response);

  if (body === undefined) {
    return Result.fail(repositoryFailure(instance, "InvalidReport"));
  }

  /** Read one header without exposing the rest of the answer. */
  function header(name: string) {
    return response.headers.get(name);
  }

  return Result.succeed({
    body,
    header,
  });
}

/** Send one request and read its answer. An interruption cancels both. */
const exchange = Effect.fn(function* (connection: Connection, address: URL) {
  const { fetch, target } = connection;

  const { instance } = target;

  /** Keep the answer under the signal of its request, so that a slow body can be cancelled too. */
  async function sendAndReceive(signal: AbortSignal) {
    const response = await fetch(address, authorizedRequest(connection, signal));

    return receiveReply(instance, response);
  }

  /** Drop the cause, which can quote the address or the credential. */
  function connectionFailure() {
    return repositoryFailure(instance, "Unavailable");
  }

  const reply = yield* Effect.tryPromise({
    try: sendAndReceive,
    catch: connectionFailure,
  });

  return yield* Effect.fromResult(reply);
});

/** Offer an adapter the reads of one lookup, which share a single call limit. */
function connect(connection: Connection): RepositoryApi {
  const { target, callLimit } = connection;

  const { instance } = target;

  let sent = 0;

  /** Count a request before it is sent, so that one without an answer counts too. */
  function claimCall(): Result.Result<void, RepositoryFailure> {
    if (sent >= callLimit) {
      return Result.fail(repositoryFailure(instance, "Exhausted"));
    }

    sent += 1;

    return Result.succeed(undefined);
  }

  /** Read one resource below the API root, provided that the caller may still see the outcome. */
  const get = Effect.fn(function* (segments: readonly string[]) {
    const address = yield* Effect.fromResult(resourceAddress(instance, segments));

    yield* Effect.fromResult(claimCall());

    const outcome = yield* Effect.result(exchange(connection, address));

    // Check before anyone judges the outcome, so that a withdrawn right also hides a failure.
    // This covers the next request too, because nothing waits in between.
    yield* checkAccess(connection);

    return yield* Effect.fromResult(outcome);
  });

  return {
    get,
  };
}

/** Fix the target and the adapter choice of one run before it reads a secret. */
type Operation = Access & {
  /** Supply the stage's adapter choice, whether it was just resolved or saved earlier. */
  readonly binding: Binding;
};

/** Receive the part of a record that only the host can supply. */
type ObservedIdentities = Pick<
  RepositoryBinding,
  /** Receive the release that the host reported. */
  | "release"
  /** Receive the identifier of the repository at the configured path. */
  | "repositoryId"
  /** Receive the identifier of the account behind the credential. */
  | "principalId"
  /** Receive the change, if the reference named one. */
  | "object"
>;

/** Accept a listed release. A missing one is acceptable only where configuration lists none. */
function isListedRelease({ releases }: RepositoryInstance, release: ObservedIdentities["release"]) {
  return release === null ? releases.length === 0 : releases.includes(release);
}

/** Refuse an answer with another number, because it describes a change that nobody asked for. */
function requireRequestedChange(
  { instance }: SelectedRepository,
  requested: number,
  { number }: RepositoryChange,
): Result.Result<void, RepositoryFailure> {
  if (number !== requested) {
    return Result.fail(repositoryFailure(instance, "InvalidReport"));
  }

  return Result.succeed(undefined);
}

/**
 * Admit a change only if the configured repository is its target. The path can be given to another
 * repository after the first check, whose change would then pass under the configured identity.
 */
function admitChangeTarget(
  { mapping }: SelectedRepository,
  { principalId }: ObservedIdentities,
  { targetRepositoryId }: RepositoryChange,
): Result.Result<void, RepositoryDenied> {
  return admitRepository(mapping, {
    repositoryId: targetRepositoryId,
    principalId,
  });
}

/** Read the identities of a target, admitting the repository and the account before the change. */
const readIdentities = Effect.fn(function* (
  api: RepositoryApi,
  provider: RepositoryProvider,
  target: SelectedRepository,
) {
  const { instance, mapping, change } = target;

  const release = yield* provider.release(api);

  if (!isListedRelease(instance, release)) {
    return yield* repositoryFailure(instance, "UnsupportedVersion");
  }

  const principalId = yield* provider.principal(api);

  const repositoryId = yield* provider.repository(api, mapping.path);

  const observed: ObservedIdentities = {
    release,
    repositoryId,
    principalId,
  };

  yield* Effect.fromResult(admitRepository(mapping, observed));

  if (change === undefined) {
    return observed;
  }

  const object = yield* provider.change(api, mapping.path, change);

  // The target of another change says nothing about the requested one, so compare the number first.
  yield* Effect.fromResult(requireRequestedChange(target, change, object));

  yield* Effect.fromResult(admitChangeTarget(target, observed, object));

  return {
    ...observed,
    object,
  };
});

/** Find the reference of an installation's credential without reading its value. */
function findCredential(
  { credentials }: RepositoryHost,
  { id }: RepositoryInstance,
): Result.Result<SecretReference, SecretFailure> {
  const reference = credentials.get(id);

  if (!reference) {
    return Result.fail(
      new SecretFailure({
        reason: "missing",
      }),
    );
  }

  return Result.succeed(reference);
}

/** Compare two references by the owner and the alias that together name a secret. */
function isSameReference(left: SecretReference, right: SecretReference) {
  return left.owner === right.owner && left.id === right.id;
}

/** Ask the secret provider of this lookup to deliver one secret to its consumer. */
const requestSecret = Effect.fn(function* (reference: SecretReference) {
  const { use } = yield* SecretProvider;

  yield* use(reference);
});

/** Hold the outcome of the work that ran inside the secret provider's consumer. */
type Delivery<A, E> = {
  /** Receive the outcome. It stays absent when the provider never called the consumer. */
  result?: Result.Result<A, E>;
};

/**
 * Run work inside the one callback that receives the installation's token.
 * The provider returns only a reference and hides why its consumer failed, so the outcome of the
 * work is kept here and decides once the provider has wiped the token.
 */
const withToken = Effect.fn(function* <A, E>(
  host: RepositoryHost,
  operation: Operation,
  work: (token: Redacted.Redacted<string>) => Effect.Effect<A, E>,
) {
  const reference = yield* Effect.fromResult(findCredential(host, operation.target.instance));

  const delivery: Delivery<A, E> = {};

  // Each callback starts a new runtime. Without the caller's services it would use another clock,
  // so the caller's clock would not govern the deadline of the requests.
  const context = yield* Effect.context();

  /** Release only the configured secret, and only while the caller may still read the target. */
  async function authorize(requested: SecretReference) {
    const access = await Effect.runPromiseWith(context)(Effect.result(checkAccess(operation)));

    return Result.isSuccess(access) && isSameReference(requested, reference);
  }

  /** Keep a typed failure as a value and end normally, because the provider would replace it. */
  async function consume(
    _reference: SecretReference,
    token: Redacted.Redacted<string>,
    signal: AbortSignal,
  ) {
    // The signal reports that the caller gave up. It interrupts the work and thus its request.
    delivery.result = await Effect.runPromiseWith(context)(Effect.result(work(token)), {
      signal,
    });
  }

  const secrets = host.secrets({
    authorize,
    consume,
  });

  yield* requestSecret(reference).pipe(Effect.provide(secrets));

  // A runtime-owned reference ends here without a delivery, since its token never reaches the host.
  if (!delivery.result) {
    return yield* new SecretFailure({
      reason: "missing",
    });
  }

  return yield* Effect.fromResult(delivery.result);
});

/** Record what one run verified, or refuse identities that the saved form cannot hold. */
function recordLookup(
  { caller, target, binding }: Operation,
  observed: ObservedIdentities,
): Result.Result<RepositoryBinding, RepositoryFailure> {
  const { instance, mapping } = target;

  // Decoding now keeps a record from being saved that no later confirmation could read.
  const record = decodeRepositoryBinding({
    version: 1,
    binding,
    projectId: caller.projectId,
    action: "repository.read",
    alias: mapping.alias,
    webOrigin: instance.webOrigin,
    apiRoot: instance.apiRoot,
    apiVersion: instance.apiVersion,
    ...observed,
  });

  if (Result.isFailure(record)) {
    return Result.fail(repositoryFailure(instance, "InvalidReport"));
  }

  return Result.succeed(record.success);
}

/** Verify a permitted target with its bound adapter and record the identities that the host reports. */
const verifyTarget = Effect.fn(function* (host: RepositoryHost, operation: Operation) {
  const { caller, target, binding } = operation;

  const { instance } = target;

  const registration = yield* Effect.fromResult(recallBinding(host.registry, binding));

  // Requests go to the address of the directory, but the evidence belongs to the registration.
  yield* Effect.fromResult(requireMatchingAdapter(registration, instance));

  const { implementation: provider } = registration;

  yield* Effect.fromResult(requireMeasurableBudget(caller));

  yield* Effect.fromResult(requireTransport(instance, host.environment, provider));

  /** Report that the host used up the time of the whole lookup. */
  function requestsExpired() {
    return Effect.fail(repositoryFailure(instance, "Unavailable"));
  }

  /** Send every request of the lookup under one call limit and one deadline. */
  function identify(token: Redacted.Redacted<string>) {
    const api = connect({
      caller,
      target,
      fetch: host.fetch,
      provider,
      token,
      callLimit: caller.budget?.limits.calls ?? Infinity,
    });

    return readIdentities(api, provider, target).pipe(
      Effect.timeoutOrElse({
        duration: requestDeadline,
        orElse: requestsExpired,
      }),
    );
  }

  const outcome = yield* Effect.result(withToken(host, operation, identify));

  // The grant can end during the last step. Both the record and the category of a failure
  // disclose something about the target.
  yield* checkAccess(operation);

  const observed = yield* Effect.fromResult(outcome);

  return yield* Effect.fromResult(recordLookup(operation, observed));
});

/** Collect the link reader of each installation, since only its adapter knows the form of its pages. */
function changeReaders({ entries }: RepositoryHost["registry"]) {
  const readers = new Map<string, ReadChange>();

  for (const { adapter, implementation } of entries.values()) {
    readers.set(adapter, implementation.readChange);
  }

  return readers;
}

/** Match a reference against the directory without contacting a host. */
function selectTarget({ directory, registry }: RepositoryHost, reference: RepositoryReference) {
  return parseReference(directory, reference, changeReaders(registry));
}

/** Bind the stage to the adapter of the target's installation. No other adapter replaces it. */
function bindStage(
  { registry }: RepositoryHost,
  { stage, required, optional }: RepositoryLookup,
  { instance, mapping }: SelectedRepository,
) {
  return resolveBinding(registry, {
    stage,
    contract: repositoryContract,
    explicit: {
      adapter: instance.id,

      // The directory entry of the alias names the installation, and thereby the adapter.
      from: [`directory.mappings.${mapping.alias}.instance`],
    },
    required,
    optional,
  });
}

/**
 * Verify the repository, account and optional change behind a reference.
 * No secret is read and no request is sent until the reference, the access, the adapter, the
 * budget and the transport are accepted. The refusal of an adapter never leads to another one.
 */
export function lookupRepository(
  host: RepositoryHost,
  request: RepositoryLookup,
): Effect.Effect<RepositoryBinding, RepositoryRefusal> {
  return Effect.gen(
    /** Settle the target, the access and the adapter before the host is contacted. */
    function* verifyReference() {
      const target = yield* Effect.fromResult(selectTarget(host, request.reference));

      yield* checkAccess({
        caller: request,
        target,
      });

      const binding = yield* Effect.fromResult(bindStage(host, request, target));

      return yield* verifyTarget(host, {
        caller: request,
        target,
        binding,
      });
    },
  );
}

/** Decode a saved record, or refuse it without repeating what it contains. */
function readRecord(saved: unknown): Result.Result<RepositoryBinding, ReferenceRejected> {
  const record = decodeRepositoryBinding(saved);

  if (Result.isFailure(record)) {
    return Result.fail(
      new ReferenceRejected({
        reason: "Malformed",
      }),
    );
  }

  return Result.succeed(record.success);
}

/** Refuse a record of another project, whose policy authorized the original lookup. */
function requireSameProject(
  record: RepositoryBinding,
  { projectId }: RepositoryCaller,
): Result.Result<void, AccessDenied> {
  if (record.projectId !== projectId) {
    return Result.fail(
      new AccessDenied({
        reason: "identity",
      }),
    );
  }

  return Result.succeed(undefined);
}

/** Name the saved target by its alias, the one form that no later remote or link can redirect. */
function savedReference({ alias, object }: RepositoryBinding): RepositoryReference {
  if (!object) {
    return {
      kind: "alias",
      alias,
    };
  }

  return {
    kind: "alias",
    alias,
    change: object.number,
  };
}

/** Compare every configured identity. The path may differ, because a project can move. */
function isSavedTarget(record: RepositoryBinding, { instance, mapping }: SelectedRepository) {
  return (
    mapping.instance === record.binding.adapter &&
    instance.webOrigin === record.webOrigin &&
    instance.apiRoot === record.apiRoot &&
    instance.apiVersion === record.apiVersion &&
    mapping.repositoryId === record.repositoryId &&
    mapping.principalId === record.principalId
  );
}

/** Refuse a configuration that now leads the saved alias to another target. */
function requireSavedTarget(
  record: RepositoryBinding,
  target: SelectedRepository,
): Result.Result<void, RepositoryFailure> {
  if (!isSavedTarget(record, target)) {
    return Result.fail(repositoryFailure(target.instance, "Changed"));
  }

  return Result.succeed(undefined);
}

/** Compare the number and both sides of a change. Two records without a change are equal. */
function isSameChange(
  { object: saved }: RepositoryBinding,
  { object: current }: RepositoryBinding,
) {
  return (
    saved?.number === current?.number &&
    saved?.sourceRepositoryId === current?.sourceRepositoryId &&
    saved?.targetRepositoryId === current?.targetRepositoryId
  );
}

/**
 * Verify that a saved lookup still names the same target. It accepts no reference, so a new
 * remote, link or default cannot redirect the saved operation.
 * The caller loads the record from trusted storage. The project, addresses, repository, account and
 * change are verified. The stage, the origin of the adapter choice and the capabilities are
 * returned as they were saved.
 * Only the repository's path and the host's listed release may differ from the original lookup.
 */
export function confirmRepository(
  host: RepositoryHost,
  saved: unknown,
  caller: RepositoryCaller,
): Effect.Effect<RepositoryBinding, RepositoryRefusal> {
  return Effect.gen(
    /** Compare the record with the configuration first, then with the answers of the host. */
    function* verifyRecord() {
      const record = yield* Effect.fromResult(readRecord(saved));

      yield* Effect.fromResult(requireSameProject(record, caller));

      const target = yield* Effect.fromResult(selectTarget(host, savedReference(record)));

      yield* checkAccess({
        caller,
        target,
      });

      yield* Effect.fromResult(requireSavedTarget(record, target));

      const confirmed = yield* verifyTarget(host, {
        caller,
        target,
        binding: record.binding,
      });

      // A fork can be deleted and created again under the same change number.
      if (!isSameChange(record, confirmed)) {
        return yield* repositoryFailure(target.instance, "Changed");
      }

      return confirmed;
    },
  );
}
