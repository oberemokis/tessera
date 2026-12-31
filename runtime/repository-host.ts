import type { ReadableStream } from "node:stream/web";
import { isDeepStrictEqual } from "node:util";
import { Clock, Context, Data, Effect, Redacted, Result, Schema as S, type Layer } from "effect";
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
    /** The adapter was built for another installation, or the work reads another provider. */
    | "Misconfigured"
    /** The answer is a redirect that the read does not permit. Nothing was sent to its address. */
    | "Redirected"
    /** The host does not serve the configured API version, or reports a release that is not listed. */
    | "UnsupportedVersion"
    /** The host refused the credential or hides the resource from it. */
    | "Refused"
    /** The host could not be reached, did not complete its answer or used up the time. */
    | "Unavailable"
    /** The answer does not have the documented form, or its reader failed. */
    | "InvalidReport"
    /** The verification and its work reached their common call limit, or the run already wrote. */
    | "Exhausted"
    /** The host now reports an identity other than the saved one. */
    | "Changed"
    /** The host asks the account to send fewer requests. */
    | "RateLimited";

  /** Receive the wait in seconds that a rate limit asks for. Absent when the host names none. */
  readonly retryAfterSeconds?: number;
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

/** Supply the query of one request as decoded names and values. The host encodes both. */
export type RepositoryQuery = Readonly<Record<string, string>>;

/** Read from one installation. The host adds the credential, so an adapter never sees it. */
export type RepositoryApi = {
  /**
   * Read the resource below the API root. Each segment is encoded alone, including its slashes.
   * Access is checked again after the answer, before the adapter receives it. Without a query the
   * address ends after the last segment.
   */
  readonly get: (
    segments: readonly string[],
    query?: RepositoryQuery,
  ) => Effect.Effect<RepositoryReply, ReadRefusal>;
};

/** Read evidence of a verified repository, including files that the host keeps elsewhere. */
export type EvidenceApi = RepositoryApi & {
  /**
   * Read a file that the host serves through one redirect to its storage. The storage receives no
   * credential and must belong to the hosts that the reader declares. Both requests count as calls,
   * and access is checked again before the result is returned. No failure contains the address of
   * the storage, because its query is a credential.
   */
  readonly download: <A>(
    segments: readonly string[],
    read: (stream: ReadableStream<Uint8Array>) => Promise<A>,
  ) => Effect.Effect<A, ReadRefusal>;

  /**
   * Read a body that the API sends itself, such as the log of a job. The one request carries the
   * credential and counts as one call. A redirect is refused, and nothing is sent to its address. A
   * reader that fails makes the report invalid. Access is checked again before the result is
   * returned.
   */
  readonly stream: <A>(
    segments: readonly string[],
    read: (stream: ReadableStream<Uint8Array>) => Promise<A>,
  ) => Effect.Effect<A, ReadRefusal>;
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
 * A read may send several requests, because the host checks access before and after each of them.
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

/** Limit the whole verification in milliseconds, so that a slow host cannot hold a stage open. */
const verificationDeadline = 30_000;

/** Limit one request in milliseconds, so that a silent answer leaves time for the others. */
const requestDeadline = 30_000;

/** Limit the whole work in milliseconds, even if it handles every failure and asks again. */
const workDeadline = 120_000;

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
  query: RepositoryQuery = {},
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

  // The parameters encode every reserved character, so no value can add another parameter.
  for (const [name, value] of Object.entries(query)) {
    address.searchParams.append(name, value);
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

/** Share one permitted target, its adapter and its credential between all requests of one run. */
type Connection = Access & {
  /** Send one HTTP request. */
  readonly fetch: RepositoryHost["fetch"];

  /** Supply the variables of the sending process, which are checked before every request. */
  readonly environment: RepositoryHost["environment"];

  /** Supply the adapter, which names the headers of a request. */
  readonly provider: RepositoryProvider;

  /** Supply the token, which only the function that builds a request may read. */
  readonly token: Redacted.Redacted<string>;

  /** Limit the number of requests. Infinity means that neither the stage nor the work sets one. */
  readonly callLimit: number;

  /** Report each admitted request to the work. */
  readonly onCall:
    /** The work counts its requests. */
    | (() => void)
    /** The work does not count them. */
    | undefined;

  /** List the host name suffixes that a download may be redirected to. */
  readonly downloadHosts: readonly string[];
};

/** Describe what one request to the API does with its resource. */
type Action = {
  /** Select the HTTP method. */
  readonly method:
    /** Read the resource. */
    | "GET"
    /** Create or change the resource. */
    | WriteRequest["method"];

  /** Supply the JSON text of a write. Omit it for a read. */
  readonly body?: string;
};

/** Name the format of a body. A request without a body names none. */
function contentHeaders({ body }: Action): Record<string, string> {
  if (body === undefined) {
    return {};
  }

  return {
    "content-type": "application/json",
  };
}

/** Choose the connection of a request. A read may reuse one that is already open. */
function connectionOptions({ method }: Action): Pick<RequestInit, "keepalive"> {
  if (method === "GET") {
    return {};
  }

  // Bun repeats a PUT by itself when the server closes a reused connection without an answer. The
  // header "Connection: close" does not prevent it, so a write never gets a reused connection.
  return {
    keepalive: false,
  };
}

/** Build the only request that carries the credential. No other function reads the token. */
function authorizedRequest(
  { target, provider, token }: Connection,
  action: Action,
  signal: AbortSignal,
): RequestInit {
  const { header, prefix } = provider.credential;

  return {
    ...action,
    ...connectionOptions(action),

    // A followed redirect could deliver the credential to a host that nobody approved.
    redirect: "manual",
    signal,
    headers: {
      ...provider.headers(target.instance.apiVersion),
      ...contentHeaders(action),
      [header]: prefix + Redacted.value(token),
    },
  };
}

/** Build the request for a storage. It receives no connection, so it cannot reach the token. */
function storageRequest(signal: AbortSignal): RequestInit {
  return {
    method: "GET",

    // Only the first redirect was checked, so the storage must not lead any further.
    redirect: "manual",
    signal,
  };
}

/** Detect an answer that points to another address. */
function isRedirect(status: number) {
  return status >= 300 && status < 400;
}

/** Detect an answer of a host that is broken. */
function isOutage(status: number) {
  return status >= 500;
}

/** Detect the headers of a refusal that ends after a wait. */
function asksToWait(headers: Headers) {
  return headers.has("retry-after") || headers.get("x-ratelimit-remaining") === "0";
}

/** Detect a request for fewer calls. A plain 403 without its headers refuses the credential. */
function isRateLimit({ status, headers }: Response) {
  return status === 429 || (status === 403 && asksToWait(headers));
}

/** List the answers to an unknown API version. A verification leaves no other cause for them. */
const versionStatuses = new Set([400, 410]);

/** List the answers that refuse the credential or hide a resource from it. */
const refusalStatuses = new Set([401, 403, 404]);

/** Classify an answer, or return nothing for the only status whose body is read. */
function answerProblem(response: Response):
  /** The answer is refused under this category. */
  | RepositoryFailure["reason"]
  /** The answer is successful. */
  | undefined {
  const { status } = response;

  if (status === 200) {
    return undefined;
  }

  if (isRedirect(status)) {
    return "Redirected";
  }

  if (versionStatuses.has(status)) {
    return "UnsupportedVersion";
  }

  if (isRateLimit(response)) {
    return "RateLimited";
  }

  if (refusalStatuses.has(status)) {
    return "Refused";
  }

  return isOutage(status) ? "Unavailable" : "InvalidReport";
}

/** Read a header that holds a whole number, or return nothing for any other text. */
function readWholeNumber(headers: Headers, name: string) {
  const text = headers.get(name) ?? "";

  if (!/^[0-9]+$/u.test(text)) {
    return undefined;
  }

  const number = Number(text);

  return Number.isSafeInteger(number) ? number : undefined;
}

/** Read the seconds until the host accepts calls again, or return nothing while calls are left. */
function secondsUntilReset(headers: Headers, now: number) {
  if (headers.get("x-ratelimit-remaining") !== "0") {
    return undefined;
  }

  const reset = readWholeNumber(headers, "x-ratelimit-reset");

  if (reset === undefined) {
    return undefined;
  }

  return Math.max(0, Math.ceil(reset - now / 1000));
}

/** Report a rate limit with the wait that the host names, if it names one. */
function rateLimitFailure({ id }: RepositoryInstance, headers: Headers, now: number) {
  const limit = {
    instance: id,
    reason: "RateLimited",
  } as const;

  const retryAfterSeconds =
    readWholeNumber(headers, "retry-after") ?? secondsUntilReset(headers, now);

  if (retryAfterSeconds === undefined) {
    return new RepositoryFailure(limit);
  }

  return new RepositoryFailure({
    ...limit,
    retryAfterSeconds,
  });
}

/** Keep the category and the headers of a refused answer until the clock is read for its wait. */
type RefusedAnswer = {
  /** Receive the category of the refusal. */
  readonly reason: RepositoryFailure["reason"];

  /** Receive the headers, which never become part of a failure. */
  readonly headers: Headers;
};

/** Turn a refused answer into a failure without any of its content. */
const refuse = Effect.fn(function* (
  instance: RepositoryInstance,
  { reason, headers }: RefusedAnswer,
) {
  if (reason !== "RateLimited") {
    return yield* repositoryFailure(instance, reason);
  }

  const now = yield* Clock.currentTimeMillis;

  return yield* rateLimitFailure(instance, headers, now);
});

/** Release the connection of an answer whose body nobody reads any further. */
async function discardBody({ body }: Response) {
  try {
    await body?.cancel();
  } catch {
    // A broken body, or one that a reader still holds, does not change the classification.
  }
}

/** Refuse an answer and release its connection. */
async function refuseAnswer(
  response: Response,
  reason: RefusedAnswer["reason"],
): Promise<Result.Result<never, RefusedAnswer>> {
  await discardBody(response);

  return Result.fail({
    reason,
    headers: response.headers,
  });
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
  response: Response,
): Promise<Result.Result<RepositoryReply, RefusedAnswer>> {
  const problem = answerProblem(response);

  if (problem) {
    return refuseAnswer(response, problem);
  }

  const body = await readBody(response);

  if (body === undefined) {
    return refuseAnswer(response, "InvalidReport");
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

/**
 * Accept the redirect of a download and read only its unchecked address. The address is empty when
 * the redirect names none. A file that the API sends directly is an invalid report.
 */
async function receiveRedirect(response: Response): Promise<Result.Result<string, RefusedAnswer>> {
  const problem = answerProblem(response);

  if (problem !== "Redirected") {
    return refuseAnswer(response, problem ?? "InvalidReport");
  }

  await discardBody(response);

  return Result.succeed(response.headers.get("location") ?? "");
}

/** Hand the body of a successful answer to its reader. */
async function receiveFile<A>(
  response: Response,
  read: (stream: ReadableStream<Uint8Array>) => Promise<A>,
): Promise<Result.Result<A, RefusedAnswer>> {
  const problem = answerProblem(response);

  if (problem) {
    return refuseAnswer(response, problem);
  }

  if (!response.body) {
    return refuseAnswer(response, "InvalidReport");
  }

  /** Keep what the reader returned. */
  function acceptFile(value: A): Result.Result<A, RefusedAnswer> {
    return Result.succeed(value);
  }

  /** Drop the cause, which can quote the file or the signed address. */
  function refuseFile() {
    return refuseAnswer(response, "InvalidReport");
  }

  // Calling the reader from the promise also catches one that throws before it returns a promise.
  return Promise.resolve(response.body).then(read).then(acceptFile, refuseFile);
}

/** Build the step that hands the body of a successful answer to one reader. */
function fileReceiver<A>(read: (stream: ReadableStream<Uint8Array>) => Promise<A>) {
  /** Hand the answer to this reader. */
  function receive(response: Response) {
    return receiveFile(response, read);
  }

  return receive;
}

/** Detect an address with a user or a password. */
function hasUserInfo({ username, password }: URL) {
  return username !== "" || password !== "";
}

/** Accept a host name only if a label of its own stands before the suffix. */
function isBelowSuffix(hostname: string, suffix: string) {
  const label = hostname.slice(0, -suffix.length);

  return hostname.endsWith(suffix) && label !== "" && !label.endsWith(".");
}

/** Accept an encrypted address on the default port of a declared storage host. */
function isDeclaredStorage({ protocol, port, hostname }: URL, suffixes: readonly string[]) {
  /** Compare the host with one declared suffix. */
  function isBelowHost(suffix: string) {
    return isBelowSuffix(hostname, suffix);
  }

  return protocol === "https:" && port === "" && suffixes.some(isBelowHost);
}

/** Accept the loopback only for an adapter whose installation is a controlled fixture. */
function isControlledStorage({ href, protocol }: URL, { verification }: RepositoryProvider) {
  // Another scheme, such as that of a local file, can name the loopback as its host too.
  return verification === "controlled" && /^https?:$/u.test(protocol) && isLoopbackAddress(href);
}

/** Accept a storage that the reader or the controlled adapter permits. */
function isPermittedStorage(address: URL, { provider, downloadHosts }: Connection) {
  return (
    !hasUserInfo(address) &&
    (isDeclaredStorage(address, downloadHosts) || isControlledStorage(address, provider))
  );
}

/** Address the storage of a file, or refuse the redirect without quoting its address. */
function storageAddress(
  connection: Connection,
  location: string,
): Result.Result<URL, RepositoryFailure> {
  const { instance } = connection.target;

  // A relative address does not parse alone. It would lead back to the API without a credential.
  if (!URL.canParse(location)) {
    return Result.fail(repositoryFailure(instance, "Redirected"));
  }

  const address = new URL(location);

  if (!isPermittedStorage(address, connection)) {
    return Result.fail(repositoryFailure(instance, "Redirected"));
  }

  return Result.succeed(address);
}

/**
 * End an effect after a time. The interruption aborts the signal of its open request.
 * @param instance Installation that used up the time.
 * @param milliseconds Longest duration of the effect.
 * @param effect Effect to limit.
 * @returns The effect, which fails as `Unavailable` when its time is over.
 */
function withDeadline<A, E>(
  instance: RepositoryInstance,
  milliseconds: number,
  effect: Effect.Effect<A, E>,
) {
  /** Report that the host used up the time. */
  function timeExpired() {
    return Effect.fail(repositoryFailure(instance, "Unavailable"));
  }

  return effect.pipe(
    Effect.timeoutOrElse({
      duration: milliseconds,
      orElse: timeExpired,
    }),
  );
}

/** Describe one request and how its answer becomes a value. */
type Exchange<A> = {
  /** Supply the complete address. */
  readonly address: URL;

  /** Build the options of the request, including any credential. */
  readonly options: (signal: AbortSignal) => RequestInit;

  /** Read the answer while the signal of its request still applies. */
  readonly receive: (response: Response) => Promise<Result.Result<A, RefusedAnswer>>;
};

/** Send one request and read its answer. An interruption cancels both. */
const exchange = Effect.fn(function* <A>(
  { fetch, target }: Connection,
  { address, options, receive }: Exchange<A>,
) {
  const { instance } = target;

  /** Keep the answer under the signal of its request, so that a slow body can be cancelled too. */
  async function sendAndReceive(signal: AbortSignal) {
    const response = await fetch(address, options(signal));

    return receive(response);
  }

  /** Drop the cause, which can quote the address or the credential. */
  function connectionFailure() {
    return repositoryFailure(instance, "Unavailable");
  }

  const answer = yield* Effect.tryPromise({
    try: sendAndReceive,
    catch: connectionFailure,
  });

  if (Result.isFailure(answer)) {
    return yield* refuse(instance, answer.failure);
  }

  return answer.success;
});

/** List the statuses of a success that can show the written resource. */
const writtenStatuses = new Set([200, 201]);

/** Detect a refusal of the request itself. A 408 only says that the host stopped waiting. */
function isRejection(status: number) {
  return status >= 400 && status < 500 && status !== 408;
}

/** Classify the status of an answer to a write by what it can prove. */
function writeOutcome(status: number): WriteAnswer["outcome"] {
  if (writtenStatuses.has(status)) {
    return "accepted";
  }

  return isRejection(status) ? "rejected" : "unknown";
}

/** Report that nothing proves whether a sent write took effect. */
function unknownAnswer(): WriteAnswer {
  return {
    outcome: "unknown",
  };
}

/** Read the resource behind a reported success. Without it the answer proves nothing. */
async function receiveWritten(response: Response): Promise<WriteAnswer> {
  const body = await readBody(response);

  if (body === undefined) {
    await discardBody(response);

    return unknownAnswer();
  }

  return {
    outcome: "accepted",
    body,
  };
}

/** Turn the answer to a write into what it proves, and release its connection. */
async function receiveWriteAnswer(response: Response): Promise<WriteAnswer> {
  const { status } = response;

  const outcome = writeOutcome(status);

  if (outcome === "accepted") {
    return receiveWritten(response);
  }

  await discardBody(response);

  if (outcome === "unknown") {
    return unknownAnswer();
  }

  return {
    outcome,
    status,
  };
}

/**
 * Send one write and wait for its answer. It never fails, because the host may have acted on a
 * request whose answer is lost.
 */
function sendWrite(connection: Connection, address: URL, action: Action) {
  const { fetch, target } = connection;

  /** Keep the answer under the signal of its request, so that a slow body can be cancelled too. */
  async function sendAndReceive(signal: AbortSignal) {
    const response = await fetch(address, authorizedRequest(connection, action, signal));

    return receiveWriteAnswer(response);
  }

  const sending = Effect.tryPromise(sendAndReceive);

  return withDeadline(target.instance, requestDeadline, sending).pipe(
    Effect.orElseSucceed(unknownAnswer),
  );
}

/** Offer the requests of one run together with the memory of a refused access. */
type Session = {
  /** Read from the installation and its storage. */
  readonly api: EvidenceApi;

  /** Send the one write of the run. It stays apart from the reads, so no reader receives it. */
  readonly write: WritingApi["write"];

  /** Fail if access was refused around any request, even if the work handled that failure. */
  readonly requireAccess: () => Result.Result<void, AccessDenied>;
};

/** Open the requests of one run, which share a single call limit. Only one of them may write. */
function connect(connection: Connection): Session {
  const { target, provider, environment, callLimit, onCall } = connection;

  const { instance } = target;

  let sent = 0;

  let written = false;

  let access: Result.Result<void, AccessDenied> = Result.succeed(undefined);

  /** Read the remembered refusal. A right that returns later does not end it. */
  function requireAccess() {
    return access;
  }

  /** Remember a refused access, because the work can handle the failure and continue. */
  function rememberRefusal(refusal: AccessDenied) {
    access = Result.fail(refusal);

    return refusal;
  }

  /** Check the current access of the caller and remember a refusal. */
  function confirmAccess() {
    return checkAccess(connection).pipe(Effect.mapError(rememberRefusal));
  }

  /** Count a request before it is sent, so that one without an answer counts too. */
  function claimCall(): Result.Result<void, RepositoryFailure> {
    if (sent >= callLimit) {
      return Result.fail(repositoryFailure(instance, "Exhausted"));
    }

    sent += 1;

    onCall?.();

    return Result.succeed(undefined);
  }

  /** Permit and count the next request. A failure means that it must not be sent. */
  const admitRequest = Effect.fn(function* () {
    yield* Effect.fromResult(requireAccess());

    // The work can wait between two requests, and the process can change in the meantime.
    yield* Effect.fromResult(requireTransport(instance, environment, provider));

    // The right can end during such a wait too. A refusal sends nothing and counts no call.
    yield* confirmAccess();

    // Reading the access facts takes time as well, so the process can have changed once more.
    yield* Effect.fromResult(requireTransport(instance, environment, provider));

    yield* Effect.fromResult(claimCall());
  });

  /** Send one request, provided that the caller may still see the outcome. */
  const send = Effect.fn(function* <A>(request: Exchange<A>) {
    yield* admitRequest();

    const outcome = yield* Effect.result(
      withDeadline(instance, requestDeadline, exchange(connection, request)),
    );

    // Check before anyone judges the outcome, so that a withdrawn right also hides a failure.
    yield* confirmAccess();

    return yield* Effect.fromResult(outcome);
  });

  /** Build the options of a read from the API, which carry the credential. */
  function authorized(signal: AbortSignal) {
    return authorizedRequest(
      connection,
      {
        method: "GET",
      },
      signal,
    );
  }

  /** Read one resource below the API root. */
  const get = Effect.fn(function* (segments: readonly string[], query?: RepositoryQuery) {
    const address = yield* Effect.fromResult(resourceAddress(instance, segments, query));

    return yield* send({
      address,
      options: authorized,
      receive: receiveReply,
    });
  });

  /** Ask the API for the address of a file, then read the file without the credential. */
  const download = Effect.fn(function* <A>(
    segments: readonly string[],
    read: (stream: ReadableStream<Uint8Array>) => Promise<A>,
  ) {
    const address = yield* Effect.fromResult(resourceAddress(instance, segments));

    const location = yield* send({
      address,
      options: authorized,
      receive: receiveRedirect,
    });

    const storage = yield* Effect.fromResult(storageAddress(connection, location));

    return yield* send({
      address: storage,
      options: storageRequest,
      receive: fileReceiver(read),
    });
  });

  /** Read a body that the API sends itself. A redirect is refused instead of followed. */
  const stream = Effect.fn(function* <A>(
    segments: readonly string[],
    read: (stream: ReadableStream<Uint8Array>) => Promise<A>,
  ) {
    const address = yield* Effect.fromResult(resourceAddress(instance, segments));

    return yield* send({
      address,
      options: authorized,
      receive: fileReceiver(read),
    });
  });

  /** Refuse another write once this run has sent one. */
  function requireUnwritten(): Result.Result<void, RepositoryFailure> {
    if (written) {
      return Result.fail(repositoryFailure(instance, "Exhausted"));
    }

    return Result.succeed(undefined);
  }

  /** Use up the one write of this run, or refuse it if another one was sent in the meantime. */
  function claimWrite() {
    const unwritten = requireUnwritten();

    written = true;

    return unwritten;
  }

  /** Send the one write of this run. No check follows it, since a refusal could hide an effect. */
  const write = Effect.fn(function* (
    { method, segments, body }: WriteRequest,
    confirm: Effect.Effect<void, ReadRefusal>,
  ) {
    const address = yield* Effect.fromResult(resourceAddress(instance, segments));

    yield* Effect.fromResult(requireUnwritten());

    const action: Action = {
      method,
      body: JSON.stringify(body),
    };

    yield* admitRequest();

    // Reading the access facts can take long, so the caller confirms the write only after them.
    yield* confirm;

    // The process can have changed during the confirmation. Nothing from here on waits.
    yield* Effect.fromResult(requireTransport(instance, environment, provider));

    // Two writes that start at once can both pass the first check before either is sent.
    yield* Effect.fromResult(claimWrite());

    return yield* sendWrite(connection, address, action);
  });

  return {
    api: {
      get,
      download,
      stream,
    },
    write,
    requireAccess,
  };
}

/** Fix the target and the adapter choice of one run before it reads a secret. */
type Operation = Access & {
  /** Supply the stage's adapter choice, whether it was just resolved or saved earlier. */
  readonly binding: Binding;

  /** Supply the saved record whose change must still be the same. Omit it for a new lookup. */
  readonly saved?: RepositoryBinding;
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

/** Refuse another change than the saved one. A fork can be created again under the same number. */
function requireSavedChange(
  { target, saved }: Operation,
  current: RepositoryBinding,
): Result.Result<void, RepositoryFailure> {
  // A new lookup has no earlier record to compare with.
  if (!saved) {
    return Result.succeed(undefined);
  }

  if (!isSameChange(saved, current)) {
    return Result.fail(repositoryFailure(target.instance, "Changed"));
  }

  return Result.succeed(undefined);
}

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

/** State what one run needs from its connection. It is settled before the token is read. */
type Requirements = {
  /** Name the only acceptable provider. Omit it when nothing reads its wire format. */
  readonly provider?: string;

  /** Identify the only acceptable installation. Omit it when the work fits every one. */
  readonly instance?: string;

  /** List the host name suffixes that a download may be redirected to. */
  readonly downloadHosts: readonly string[];

  /** Limit the requests of the run, including those of the verification. Omit it for no limit. */
  readonly callLimit?: number;

  /** Receive a report of every request directly before it is sent. */
  readonly onCall?: () => void;
};

/** Supply the work of one run. A run that only verifies its target has work without requests. */
type Work<A> = Requirements & {
  /** Read from the verified target. */
  readonly read: (verified: VerifiedRead) => Effect.Effect<A, ReadRefusal>;
};

/** End a run after the verification of its target. */
const verificationOnly: Work<void> = {
  downloadHosts: [],

  /** Read nothing. */
  read() {
    return Effect.void;
  },
};

/** Refuse work that would misread the wire format of the bound provider. */
function requireReadableProvider(
  { provider }: Requirements,
  { name }: RepositoryProvider,
  instance: RepositoryInstance,
): Result.Result<void, RepositoryFailure> {
  // Work without a provider reads no wire format.
  if (provider === undefined) {
    return Result.succeed(undefined);
  }

  if (provider !== name) {
    return Result.fail(repositoryFailure(instance, "Misconfigured"));
  }

  return Result.succeed(undefined);
}

/** Refuse work that would name another installation than the one of the target as its source. */
function requireIntendedInstance(
  { instance: intended }: Requirements,
  instance: RepositoryInstance,
): Result.Result<void, RepositoryFailure> {
  // Work without an installation takes its source from the verified target.
  if (intended === undefined) {
    return Result.succeed(undefined);
  }

  if (intended !== instance.id) {
    return Result.fail(repositoryFailure(instance, "Misconfigured"));
  }

  return Result.succeed(undefined);
}

/** Read the identities of the target and record them, including the check of a saved change. */
const recordIdentities = Effect.fn(function* (
  api: RepositoryApi,
  provider: RepositoryProvider,
  operation: Operation,
) {
  const observed = yield* readIdentities(api, provider, operation.target);

  const record = yield* Effect.fromResult(recordLookup(operation, observed));

  yield* Effect.fromResult(requireSavedChange(operation, record));

  return record;
});

/** Verify the target, then run the work with the same credential and the remaining calls. */
const verifyThenRead = Effect.fn(function* <A>(
  connection: Connection,
  operation: Operation,
  work: Work<A>,
) {
  const { instance, mapping } = operation.target;

  const { api, requireAccess } = connect(connection);

  const binding = yield* withDeadline(
    instance,
    verificationDeadline,
    recordIdentities(api, connection.provider, operation),
  );

  const reading = work.read({
    api,
    binding,
    path: mapping.path,
  });

  const outcome = yield* Effect.result(withDeadline(instance, workDeadline, reading));

  // The work can handle a refused access and still return a value, which nobody may receive.
  yield* Effect.fromResult(requireAccess());

  const value = yield* Effect.fromResult(outcome);

  return {
    binding,
    value,
  };
});

/** Verify the target, then hand the same credential to the work. */
const verifyThenUse = Effect.fn(function* <A>(
  connection: Connection,
  operation: Operation,
  work: (credential: SavedCredential) => Effect.Effect<A>,
) {
  const { api, requireAccess } = connect(connection);

  const binding = yield* withDeadline(
    operation.target.instance,
    verificationDeadline,
    recordIdentities(api, connection.provider, operation),
  );

  yield* Effect.fromResult(requireAccess());

  // The work has no deadline here. An interruption in the middle of a push would lose its answer.
  return yield* work({
    binding,
    token: connection.token,
  });
});

/** Verify the target, then run the work that may write to it once. */
const verifyThenWrite = Effect.fn(function* <A>(
  connection: Connection,
  operation: Operation,
  work: RepositoryWork<A>,
) {
  const { instance, mapping } = operation.target;

  const { api, write, requireAccess } = connect(connection);

  const binding = yield* withDeadline(
    instance,
    verificationDeadline,
    recordIdentities(api, connection.provider, operation),
  );

  yield* Effect.fromResult(requireAccess());

  const writing = work.run({
    api: {
      get: api.get,
      write,
    },
    binding,
    path: mapping.path,
  });

  // The work has no deadline here. An interruption during the write would lose its answer.
  const outcome = yield* Effect.result(writing);

  // The work can handle a refused access and still return a value, which nobody may receive.
  yield* Effect.fromResult(requireAccess());

  return yield* Effect.fromResult(outcome);
});

/** Take the smaller limit of the stage and the work, so that neither one can raise the other. */
function smallerCallLimit({ budget }: RepositoryCaller, { callLimit }: Requirements) {
  return Math.min(budget?.limits.calls ?? Infinity, callLimit ?? Infinity);
}

/** Check a permitted target and its bound adapter, then run with the token of its installation. */
const runWithTarget = Effect.fn(function* <A, E>(
  host: RepositoryHost,
  operation: Operation,
  requirements: Requirements,
  run: (connection: Connection) => Effect.Effect<A, E>,
) {
  const { caller, target, binding } = operation;

  const { instance } = target;

  const registration = yield* Effect.fromResult(recallBinding(host.registry, binding));

  // Requests go to the address of the directory, but the evidence belongs to the registration.
  yield* Effect.fromResult(requireMatchingAdapter(registration, instance));

  const { implementation: provider } = registration;

  yield* Effect.fromResult(requireReadableProvider(requirements, provider, instance));

  yield* Effect.fromResult(requireIntendedInstance(requirements, instance));

  yield* Effect.fromResult(requireMeasurableBudget(caller));

  yield* Effect.fromResult(requireTransport(instance, host.environment, provider));

  /** Send every request of the run through one connection. */
  function runWithToken(token: Redacted.Redacted<string>) {
    const connection: Connection = {
      caller,
      target,
      fetch: host.fetch,
      environment: host.environment,
      provider,
      token,
      callLimit: smallerCallLimit(caller, requirements),
      onCall: requirements.onCall,
      downloadHosts: requirements.downloadHosts,
    };

    return run(connection);
  }

  const outcome = yield* Effect.result(withToken(host, operation, runWithToken));

  // The grant can end during the last step. The record, the result of the work and the category of
  // a failure all disclose something about the target.
  yield* checkAccess(operation);

  return yield* Effect.fromResult(outcome);
});

/** Verify a permitted target with its bound adapter, then run the work that reads from it. */
function readTarget<A>(host: RepositoryHost, operation: Operation, work: Work<A>) {
  /** Verify and read through the connection of the run. */
  function read(connection: Connection) {
    return verifyThenRead(connection, operation, work);
  }

  return runWithTarget(host, operation, work, read);
}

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

/** Settle the target, the access and the adapter of a reference before the host is contacted. */
const openReference = Effect.fn(function* (host: RepositoryHost, request: RepositoryLookup) {
  const target = yield* Effect.fromResult(selectTarget(host, request.reference));

  yield* checkAccess({
    caller: request,
    target,
  });

  const binding = yield* Effect.fromResult(bindStage(host, request, target));

  return {
    caller: request,
    target,
    binding,
  };
});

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
    /** Return the verified identities alone. */
    function* verifyReference() {
      const operation = yield* openReference(host, request);

      const { binding } = yield* readTarget(host, operation, verificationOnly);

      return binding;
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

/** Compare a saved record with the caller and the configuration before the host is contacted. */
const openRecord = Effect.fn(function* (
  host: RepositoryHost,
  saved: unknown,
  caller: RepositoryCaller,
) {
  const record = yield* Effect.fromResult(readRecord(saved));

  yield* Effect.fromResult(requireSameProject(record, caller));

  const target = yield* Effect.fromResult(selectTarget(host, savedReference(record)));

  yield* checkAccess({
    caller,
    target,
  });

  yield* Effect.fromResult(requireSavedTarget(record, target));

  return {
    caller,
    target,
    binding: record.binding,
    saved: record,
  };
});

/**
 * Check without a request that the caller may still use a saved lookup. It compares the project,
 * the current access and the configured target, as `confirmRepository` does before it contacts the
 * host. It reads no secret and proves nothing about the present answers of the host.
 * @param host Trusted configuration of the lookup.
 * @param saved Untrusted form of a saved lookup.
 * @param caller Identity, project and access of the caller.
 * @returns Nothing, or the refusal that `confirmRepository` would give before its first request.
 */
export function confirmSavedAccess(
  host: RepositoryHost,
  saved: unknown,
  caller: RepositoryCaller,
): Effect.Effect<void, RepositoryRefusal> {
  return Effect.asVoid(openRecord(host, saved, caller));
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
      const operation = yield* openRecord(host, saved, caller);

      const { binding } = yield* readTarget(host, operation, verificationOnly);

      return binding;
    },
  );
}

/** Receive a target whose identities the host has just verified, together with its API. */
export type VerifiedRead = {
  /** Read below the API root. All reads share the call limit and the deadline of the work. */
  readonly api: EvidenceApi;

  /** Receive the verified identities, including the change if the reference named one. */
  readonly binding: RepositoryBinding;

  /** List the configured path segments of the repository. */
  readonly path: readonly string[];
};

/** Supply the work that needs a verified target. */
export type RepositoryRead<A> = {
  /** Name the provider whose wire format the work reads. Another provider is `Misconfigured`. */
  readonly provider: string;

  /**
   * Optionally identify the installation that the work was built for. A target of another one is
   * `Misconfigured`. Omit it for work that takes the installation from the verified target.
   */
  readonly instance?: string;

  /**
   * List the host name suffixes that a download may be redirected to, each with its leading dot.
   * The loopback is accepted only for a controlled adapter.
   */
  readonly downloadHosts: readonly string[];

  /**
   * Limit the requests of the verification and the work together. The budget of the caller still
   * applies, and the smaller limit counts. Omit it to use that budget alone.
   */
  readonly callLimit?: number;

  /**
   * Receive a report of every request directly before it is sent, including both requests of a
   * download. It lets the caller count the requests of an operation that fails.
   */
  readonly onCall?: () => void;

  /** Read the evidence. A refusal that the work does not handle ends the whole operation. */
  readonly read: (verified: VerifiedRead) => Effect.Effect<A, ReadRefusal>;
};

/** Receive what the work returned, together with the identities that it relied on. */
export type RepositoryReading<A> = {
  /** Receive the verified identities. Save them to read the same target again later. */
  readonly binding: RepositoryBinding;

  /** Receive the result of the work. */
  readonly value: A;
};

/**
 * Verify the target behind a reference as `lookupRepository` does, then read from it while the
 * credential is still available. It sends GET requests only. The verification and the work share
 * the call limit. The work has a deadline of its own, and so has each of its requests.
 * Missing evidence is returned to the work as a `RepositoryFailure`, which it may record. A refused
 * access ends the whole operation, even if the work handles it.
 */
export function readWithLookup<A>(
  host: RepositoryHost,
  request: RepositoryLookup,
  work: RepositoryRead<A>,
): Effect.Effect<RepositoryReading<A>, RepositoryRefusal> {
  return Effect.gen(
    /** Settle the reference first, then verify its target and run the work. */
    function* readReference() {
      const operation = yield* openReference(host, request);

      return yield* readTarget(host, operation, work);
    },
  );
}

/**
 * Verify a saved target as `confirmRepository` does, then read from it under the same rules as
 * `readWithLookup`. It sends GET requests only. A record of another project or of a target that
 * changed is refused before the work runs.
 */
export function readWithSaved<A>(
  host: RepositoryHost,
  saved: unknown,
  caller: RepositoryCaller,
  work: RepositoryRead<A>,
): Effect.Effect<RepositoryReading<A>, RepositoryRefusal> {
  return Effect.gen(
    /** Settle the record first, then verify its target and run the work. */
    function* readRecordedTarget() {
      const operation = yield* openRecord(host, saved, caller);

      return yield* readTarget(host, operation, work);
    },
  );
}

/** Receive a verified target together with the credential of its installation. */
export type SavedCredential = {
  /** Receive the verified identities. */
  readonly binding: RepositoryBinding;

  /** Receive the token that the verification used. It is valid only during the work. */
  readonly token: Redacted.Redacted<string>;
};

/**
 * Verify a saved target as `confirmRepository` does, then hand the same credential to the work.
 * Access is checked before the credential is read, when it is released and after the work. The
 * work receives no API, and its result is withheld if the access ended.
 * Only the verification has a deadline. The work limits its own time, because an interruption from
 * here could lose the answer to a write.
 */
export function useSavedCredential<A>(
  host: RepositoryHost,
  saved: unknown,
  caller: RepositoryCaller,
  work: (credential: SavedCredential) => Effect.Effect<A>,
): Effect.Effect<A, RepositoryRefusal> {
  return Effect.gen(
    /** Settle the record first, then verify its target and run the work. */
    function* useRecordedTarget() {
      const operation = yield* openRecord(host, saved, caller);

      /** Verify through the connection of the run, then hand over its token. */
      function handOver(connection: Connection) {
        return verifyThenUse(connection, operation, work);
      }

      return yield* runWithTarget(host, operation, verificationOnly, handOver);
    },
  );
}

/** Supply one plain value of a body. */
export type WriteScalar =
  /** The value is text. */
  | string
  /** The value is a number. */
  | number
  /** The value is a choice. */
  | boolean;

/** Supply the fields of one object inside a body. It holds plain values and no further object. */
export type WriteObject = Readonly<Record<string, WriteScalar>>;

/** Describe one write below the API root. */
export type WriteRequest = {
  /** Select the HTTP method. */
  readonly method:
    /** Create a resource. */
    | "POST"
    /** Change some fields of a resource. */
    | "PATCH"
    /** Replace the named fields of a resource, as GitLab spells a change. */
    | "PUT";

  /** List the path segments below the API root. Each is encoded alone. */
  readonly segments: readonly string[];

  /** Supply the fields of the body, which is sent as JSON. No field holds a list. */
  readonly body: Readonly<
    Record<
      string,
      /** The field holds one value. */
      | WriteScalar
      /** The field holds one object, such as the position of a comment. */
      | WriteObject
    >
  >;
};

/** Receive what is known about one request after it was handed to the network. */
export type WriteAnswer =
  /** The host reports success. */
  | {
      /** Report that the write took effect. */
      readonly outcome: "accepted";

      /** Receive the parsed body, which the adapter must decode before use. */
      readonly body: unknown;
    }
  /** The host refused the request, so nothing changed. */
  | {
      /** Report that the write had no effect. */
      readonly outcome: "rejected";

      /** Receive the HTTP status of the refusal. */
      readonly status: number;
    }
  /** No answer proves either result. */
  | {
      /** Report that the write may have taken effect. */
      readonly outcome: "unknown";
    };

/** Read from one installation and write to it once. */
export type WritingApi = RepositoryApi & {
  /**
   * Send the one write of a run. A failure means that nothing was sent. Every request that was
   * sent gives an answer, because a check after it could hide an effect.
   *
   * `confirm` is the last check of the caller. It runs after the access facts and the call budget
   * have admitted the write, and nothing waits between it and the request. If it fails, the write
   * fails the same way. It has then used one call of the limit, so the run can still write once
   * only if the limit leaves another call.
   */
  readonly write: (
    request: WriteRequest,
    confirm: Effect.Effect<void, ReadRefusal>,
  ) => Effect.Effect<WriteAnswer, ReadRefusal>;
};

/** Receive a target whose identities the host has just verified, together with its API. */
export type VerifiedWrite = {
  /** Read and write below the API root. All requests share the call limit. */
  readonly api: WritingApi;

  /** Receive the verified identities. */
  readonly binding: RepositoryBinding;

  /** List the configured path segments of the repository. */
  readonly path: readonly string[];
};

/** Supply the work that writes to a verified target. */
export type RepositoryWork<A> = {
  /** Name the provider whose wire format the work uses. Another provider is `Misconfigured`. */
  readonly provider: string;

  /** Read the present state, then write at most once. */
  readonly run: (verified: VerifiedWrite) => Effect.Effect<A, ReadRefusal>;
};

/**
 * Verify a saved target as `confirmRepository` does, then run work that may write to it once.
 * Access is checked around every read, before the write and after the work. The work keeps the
 * answer to its write in a value of its own, because its result is withheld if the access ended.
 * Only the verification and each request have a deadline. An interruption of the work from here
 * could lose the answer to a write.
 */
export function writeWithSaved<A>(
  host: RepositoryHost,
  saved: unknown,
  caller: RepositoryCaller,
  work: RepositoryWork<A>,
): Effect.Effect<A, RepositoryRefusal> {
  const requirements: Requirements = {
    provider: work.provider,
    downloadHosts: [],
  };

  return Effect.gen(
    /** Settle the record first, then verify its target and run the work. */
    function* writeToRecordedTarget() {
      const operation = yield* openRecord(host, saved, caller);

      /** Verify and write through the connection of the run. */
      function verifyAndWrite(connection: Connection) {
        return verifyThenWrite(connection, operation, work);
      }

      return yield* runWithTarget(host, operation, requirements, verifyAndWrite);
    },
  );
}
