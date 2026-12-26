import { Data, Result, Schema as S } from "effect";
import { Binding } from "./binding.ts";
import type { Profile } from "./settings.ts";
import { Command } from "./vocabulary.ts";

/** Supply text containing at least one character other than whitespace. */
const text = S.String.check(S.isPattern(/\S/u));

/** Supply a host's numeric identifier as text, because it can exceed a safe integer. */
const decimalId = S.String.check(S.isPattern(/^[0-9]+$/u));

/** Supply the number of a change within its target repository. */
const changeNumber = S.Int.check(S.isGreaterThan(0));

/** Supply an alias that access policy also accepts as the target of a request. */
export const RepositoryAlias = S.String.check(S.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]*$/u));

/** Match one path segment. Separators, escapes and dot segments could address another resource. */
const segmentPattern = /^(?!\.{1,2}$)[^\s/\\?#%]+$/u;

/** Supply one segment of a repository path. */
const pathSegment = S.String.check(S.isPattern(segmentPattern));

/** Accept only the schemes that an HTTP client can reach. */
function usesHttp({ protocol }: URL) {
  return protocol === "https:" || protocol === "http:";
}

/** Accept an HTTP origin in its canonical spelling, without a path or a trailing slash. */
function isWebOrigin(value: string) {
  if (!URL.canParse(value)) {
    return false;
  }

  const url = new URL(value);

  return usesHttp(url) && url.origin === value;
}

/** Accept a canonical HTTP address without credentials, a query, a fragment or a trailing slash. */
function isApiRoot(value: string) {
  if (isWebOrigin(value)) {
    return true;
  }

  if (!URL.canParse(value)) {
    return false;
  }

  // A second spelling of one address would pass as another installation.
  if (value.endsWith("/")) {
    return false;
  }

  const url = new URL(value);

  // Bindings persist this address, so credentials embedded in it would reach the journal.
  return usesHttp(url) && url.origin + url.pathname === value;
}

/** Supply the origin that serves the host's web pages. */
const webOrigin = S.String.check(S.makeFilter(isWebOrigin));

/** Supply the address below which the host serves its API. */
const apiRoot = S.String.check(S.makeFilter(isApiRoot));

/** Describe one trusted installation of a repository host. */
export const RepositoryInstance = S.Struct({
  /** Name the installation. Its registration uses the same name as the adapter. */
  id: text,

  /** Supply the only web origin whose links belong to this installation. */
  webOrigin,

  /** Supply the only address that may receive this installation's credential. */
  apiRoot,

  /** Name the API version that every request asks for. */
  apiVersion: text,

  /** List the exact releases that the adapter was tested with. */
  releases: S.Array(text),

  /** List the SSH host names whose Git remotes belong to this installation. */
  sshHosts: S.Array(text),
});

/** Receive one trusted installation of a repository host. */
export type RepositoryInstance = typeof RepositoryInstance.Type;

/** Tie a configured alias to one repository and to the account that may read it. */
export const RepositoryMapping = S.Struct({
  /** Name the repository within Tessera. Access policy authorizes this name. */
  alias: RepositoryAlias,

  /** Name the installation that hosts the repository. */
  instance: text,

  /** List the owner or group segments followed by the repository name. */
  path: S.NonEmptyArray(pathSegment),

  /** Supply the host's immutable identifier, which a moved or replaced project does not share. */
  repositoryId: decimalId,

  /** Supply the host's identifier of the account that the credential must belong to. */
  principalId: decimalId,
});

/** Receive one configured repository with its expected identities. */
export type RepositoryMapping = typeof RepositoryMapping.Type;

/** Identify a pull request or merge request together with both sides of a fork. */
export const RepositoryChange = S.Struct({
  /** Distinguish a change from other objects that share its number. */
  kind: S.Literal("change"),

  /** Supply the change's number within the target repository. */
  number: changeNumber,

  /** Identify the repository that contains the proposed commits. */
  sourceRepositoryId: decimalId,

  /** Identify the repository that would receive the commits. */
  targetRepositoryId: decimalId,
});

/** Receive the stable identity of one change. */
export type RepositoryChange = typeof RepositoryChange.Type;

/** Record what a lookup verified, so that a later operation cannot move to another target. */
export const RepositoryBinding = S.Struct({
  /** Select version 1 of this record. */
  version: S.Literal(1),

  /** Record the stage's adapter choice. The adapter name is the installation's name. */
  binding: Binding,

  /** Identify the project whose policy authorized the lookup. */
  projectId: Command.members[0].fields.projectId,

  /** Name the only action that this record covers. */
  action: S.Literal("repository.read"),

  /** Name the configured repository that policy authorized. */
  alias: RepositoryAlias,

  /** Record the web origin in use during the lookup. */
  webOrigin,

  /** Record the API address in use during the lookup. */
  apiRoot,

  /** Record the API version that the lookup asked for. */
  apiVersion: text,

  /** Record the release the host reported, or null when it reports none. */
  release: S.NullOr(text),

  /** Record the repository identifier the host returned. */
  repositoryId: decimalId,

  /** Record the account identifier the host returned for the credential. */
  principalId: decimalId,

  /** Record the change the reference named. Omit it for the repository itself. */
  object: S.optionalKey(RepositoryChange),
});

/** Receive the verified identities of one lookup. */
export type RepositoryBinding = typeof RepositoryBinding.Type;

/** Name one repository on one host. An identifier alone is unique within its host only. */
export type RepositoryIdentity = Pick<RepositoryBinding, "apiRoot" | "repositoryId">;

/**
 * Reduce a saved record to the repository that it names.
 * @param binding Record of an earlier lookup.
 * @returns API address of the host and the identifier of the repository there.
 */
export function identityOf({ apiRoot, repositoryId }: RepositoryBinding): RepositoryIdentity {
  return {
    apiRoot,
    repositoryId,
  };
}

/** Name a repository in one of three forms. No form can add a target to the directory. */
export const RepositoryReference = S.Union([
  /** Use the configured alias, optionally with one change. */
  S.Struct({
    /** Select a reference by configured name. */
    kind: S.Literal("alias"),

    /** Name the configured repository. */
    alias: S.String,

    /** Optionally supply the number of one change in that repository. */
    change: S.optionalKey(changeNumber),
  }),

  /** Use a link copied from the host's web pages. */
  S.Struct({
    /** Select a reference by web link. */
    kind: S.Literal("link"),

    /** Supply the untrusted link. It only selects a mapping and never receives a request. */
    url: S.String,
  }),

  /** Use the addresses of a local Git remote. */
  S.Struct({
    /** Select a reference by Git remote. */
    kind: S.Literal("remote"),

    /** Supply the address that Git fetches from. */
    fetch: S.String,

    /** List every address that Git pushes to, since one of them can name another repository. */
    push: S.NonEmptyArray(S.String),
  }),
]);

/** Receive a repository reference before it is matched against the directory. */
export type RepositoryReference = typeof RepositoryReference.Type;

/** Receive the change that a provider recognized in the path of a link. */
export type ChangeLink = {
  /** List the segments of the repository that contains the change. */
  readonly path: readonly string[];

  /** Supply the change's number within that repository. */
  readonly number: number;
};

/** Recognize a provider's change link from decoded path segments, or return nothing for another page. */
export type ReadChange = (segments: readonly string[]) =>
  /** The segments name one change. */
  | ChangeLink
  /** The segments name something other than a change. */
  | undefined;

/** Hold the installations and repositories that trusted configuration declares. */
export type Directory = {
  /** Look up each installation by its name. */
  readonly instances: ReadonlyMap<string, RepositoryInstance>;

  /** Look up each repository by its alias. */
  readonly mappings: ReadonlyMap<string, RepositoryMapping>;
};

/** Receive the configured target that a reference selected. */
export type SelectedRepository = {
  /** Receive the installation that hosts the repository. */
  readonly instance: RepositoryInstance;

  /** Receive the configured repository and its expected identities. */
  readonly mapping: RepositoryMapping;

  /** Receive the change number, if the reference named a change. */
  readonly change?: number;
};

/** Explain why trusted configuration cannot form a directory, without echoing its values. */
export class DirectoryRejected extends Data.TaggedError("DirectoryRejected")<{
  /** Receive a stable category for the rejected configuration. */
  readonly reason:
    /** An entry is malformed or names an unknown installation. */
    | "Invalid"
    /** Two entries claim the same name, address or repository. */
    | "Duplicate";
}> {}

/** Explain why a reference selects no repository, without echoing it. */
export class ReferenceRejected extends Data.TaggedError("ReferenceRejected")<{
  /** Receive a stable category for the rejected reference. */
  readonly reason:
    /** The reference does not have a supported form. */
    | "Malformed"
    /** The reference names an origin or repository outside the directory. */
    | "Unregistered"
    /** The parts of the reference name different repositories. */
    | "Conflict";
}> {}

/** Name the stage's complete settings group, from which the resource limits are taken. */
type StageSettings = NonNullable<(typeof Profile.Type)["settings"]>;

/** Receive the resolved resource limits of a stage that calls a repository host. */
export type HostBudget = NonNullable<StageSettings["resources"]>;

/** Name the stage whose limits a repository host cannot measure. */
export type HostBudgetProblem = {
  /** Identify the refusal among other preflight problems. */
  readonly reason: "UnmeasurableBudget";

  /** Name the stage that sets the limit. */
  readonly stage: string;
};

/** Reject undeclared fields, since a dropped one could carry an identity that nobody checked. */
const strict = {
  onExcessProperty: "error",
} as const;

/** Decode a saved lookup, returning a schema failure for missing, malformed or extra fields. */
export const decodeRepositoryBinding = S.decodeUnknownResult(RepositoryBinding, strict);

/** Decode the configured installations, returning a schema failure for any other shape. */
const decodeInstances = S.decodeUnknownResult(S.Array(RepositoryInstance), strict);

/** Decode the configured repositories, returning a schema failure for any other shape. */
const decodeMappings = S.decodeUnknownResult(S.Array(RepositoryMapping), strict);

/** Decode an untrusted reference, returning a schema failure for any other shape. */
const decodeReference = S.decodeUnknownResult(RepositoryReference, strict);

/** List the hosts that only this machine answers. A resolver could send localhost elsewhere. */
const loopbackHosts = new Set(["127.0.0.1", "[::1]"]);

/** Detect a valid address that only this machine answers. */
export function isLoopbackAddress(address: string) {
  return loopbackHosts.has(new URL(address).hostname);
}

/** Require encryption for every address that leaves this machine, since it receives a credential. */
export function isProtectedAddress(address: string) {
  return new URL(address).protocol === "https:" || isLoopbackAddress(address);
}

/** Match a lowercase host name. A user, a port or an address in brackets has another form. */
const hostNamePattern = /^[a-z0-9]+(?:-+[a-z0-9]+)*(?:\.[a-z0-9]+(?:-+[a-z0-9]+)*)*$/u;

/** Accept a plain host name in the one spelling that remotes are compared with. */
function isHostName(value: string) {
  return hostNamePattern.test(value);
}

/** Accept an installation that is safe to contact and whose SSH remotes can be matched exactly. */
function isUsableInstance(instance: RepositoryInstance) {
  return (
    isProtectedAddress(instance.webOrigin) &&
    isProtectedAddress(instance.apiRoot) &&
    instance.sshHosts.every(isHostName)
  );
}

/**
 * Detect a value that occurs more than once.
 * @param values Names or addresses that must each belong to a single entry.
 * @returns Whether at least two entries claim the same value.
 */
function hasRepeats(values: readonly string[]) {
  return new Set(values).size !== values.length;
}

/** Select the name that mappings and registrations refer to. */
function instanceId(instance: RepositoryInstance) {
  return instance.id;
}

/** Select the origin that assigns a link to its installation. */
function instanceOrigin(instance: RepositoryInstance) {
  return instance.webOrigin;
}

/** Select the address that receives the installation's credential. */
function instanceApiRoot(instance: RepositoryInstance) {
  return instance.apiRoot;
}

/** List each SSH host once, because an installation cannot conflict with itself. */
function distinctSshHosts(instance: RepositoryInstance) {
  return [...new Set(instance.sshHosts)];
}

/** Detect two installations that claim the same name or address. */
function hasAmbiguousInstances(instances: readonly RepositoryInstance[]) {
  return (
    hasRepeats(instances.map(instanceId)) ||
    hasRepeats(instances.map(instanceOrigin)) ||
    // One server would receive both credentials, and one repository could hide behind two aliases.
    hasRepeats(instances.map(instanceApiRoot)) ||
    hasRepeats(instances.flatMap(distinctSshHosts))
  );
}

/** Collect the installation names that a mapping may refer to. */
function instanceNames(instances: readonly RepositoryInstance[]) {
  return new Set(instances.map(instanceId));
}

/** Detect a mapping whose installation is not configured. */
function hasUnknownInstance(
  instances: readonly RepositoryInstance[],
  mappings: readonly RepositoryMapping[],
) {
  const known = instanceNames(instances);

  /** Match a mapping that no installation can serve. */
  function isUnserved(mapping: RepositoryMapping) {
    return !known.has(mapping.instance);
  }

  return mappings.some(isUnserved);
}

/**
 * Identify a repository path across all installations.
 * @param instance Name of the installation, which may contain any separator.
 * @param path Path segments, compared with their exact case.
 * @returns A key that no other pair of installation and path shares.
 */
function repositoryKey(instance: string, path: readonly string[]) {
  return JSON.stringify([instance, ...path]);
}

/** Select the alias that access policy authorizes. */
function mappingAlias(mapping: RepositoryMapping) {
  return mapping.alias;
}

/** Select the installation and path that links and remotes are matched with. */
function mappingKey(mapping: RepositoryMapping) {
  return repositoryKey(mapping.instance, mapping.path);
}

/** Select the installation and its repository ID, since two hosts can assign the same ID. */
function mappingIdentity(mapping: RepositoryMapping) {
  return JSON.stringify([mapping.instance, mapping.repositoryId]);
}

/** Detect two mappings that claim the same alias, repository path or repository ID. */
function hasAmbiguousMappings(mappings: readonly RepositoryMapping[]) {
  return (
    hasRepeats(mappings.map(mappingAlias)) ||
    hasRepeats(mappings.map(mappingKey)) ||
    // Policy authorizes aliases, so a second one would keep a repository readable after the first
    // one is revoked.
    hasRepeats(mappings.map(mappingIdentity))
  );
}

/** Copy an installation, so that a later change to the caller's input cannot redirect it. */
function sealInstance(instance: RepositoryInstance): RepositoryInstance {
  return Object.freeze({
    ...instance,
    releases: Object.freeze([...instance.releases]),
    sshHosts: Object.freeze([...instance.sshHosts]),
  });
}

/** Copy a mapping, so that a later change to the caller's input cannot retarget it. */
function sealMapping(mapping: RepositoryMapping): RepositoryMapping {
  const path: RepositoryMapping["path"] = [...mapping.path];

  return Object.freeze({
    ...mapping,
    path: Object.freeze(path),
  });
}

/** Index sealed copies of the installations by name. */
function indexInstances(instances: readonly RepositoryInstance[]): Directory["instances"] {
  const indexed = new Map<string, RepositoryInstance>();

  for (const instance of instances) {
    indexed.set(instance.id, sealInstance(instance));
  }

  return indexed;
}

/** Index sealed copies of the repositories by alias. */
function indexMappings(mappings: readonly RepositoryMapping[]): Directory["mappings"] {
  const indexed = new Map<string, RepositoryMapping>();

  for (const mapping of mappings) {
    indexed.set(mapping.alias, sealMapping(mapping));
  }

  return indexed;
}

/** Refuse the configuration as a whole, naming only the category of its fault. */
function rejectDirectory(reason: DirectoryRejected["reason"]) {
  return Result.fail(
    new DirectoryRejected({
      reason,
    }),
  );
}

/** Build the directory from well-formed entries, or refuse unsafe and ambiguous ones. */
function assembleDirectory(
  instances: readonly RepositoryInstance[],
  mappings: readonly RepositoryMapping[],
): Result.Result<Directory, DirectoryRejected> {
  if (!instances.every(isUsableInstance)) {
    return rejectDirectory("Invalid");
  }

  if (hasUnknownInstance(instances, mappings)) {
    return rejectDirectory("Invalid");
  }

  // Keeping either duplicate would let the order of the configuration choose the target.
  if (hasAmbiguousInstances(instances)) {
    return rejectDirectory("Duplicate");
  }

  if (hasAmbiguousMappings(mappings)) {
    return rejectDirectory("Duplicate");
  }

  return Result.succeed({
    instances: indexInstances(instances),
    mappings: indexMappings(mappings),
  });
}

/**
 * Build the directory from untrusted configuration values, or refuse all of them.
 * The directory shares no value with its input, so later changes to the input have no effect.
 */
export function createDirectory(
  instances: unknown,
  mappings: unknown,
): Result.Result<Directory, DirectoryRejected> {
  const installed = decodeInstances(instances);
  if (Result.isFailure(installed)) {
    return rejectDirectory("Invalid");
  }

  const configured = decodeMappings(mappings);
  if (Result.isFailure(configured)) {
    return rejectDirectory("Invalid");
  }

  return assembleDirectory(installed.success, configured.success);
}

/** Receive the outcome of matching a reference or one of its addresses. */
type Selection = Result.Result<SelectedRepository, ReferenceRejected>;

/** Receive the two parts of an untrusted address, spelled exactly as written. */
type Address = {
  /** Supply the web origin or the SSH host name. */
  readonly host: string;

  /** List the path segments below that origin or host. */
  readonly segments: readonly string[];
};

/** Refuse a reference, naming only the category of its fault. */
function rejectReference(reason: ReferenceRejected["reason"]) {
  return Result.fail(
    new ReferenceRejected({
      reason,
    }),
  );
}

/** Match a character that a URL parser would decode, drop or treat as the end of the path. */
const unsafeCharacter = /[\s\p{Cc}%\\?#]/u;

/** Match a web address, capturing the origin and the path. */
const webForm = /^(https?:\/\/[^/]+)\/(.+)$/u;

/** Match Git's short SSH address, capturing the host name and the path. */
const shortSshForm = /^git@([^:/]+):(.+)$/u;

/** Match a full SSH address, capturing the host name and the path. */
const fullSshForm = /^ssh:\/\/git@([^/]+)\/(.+)$/u;

/** Accept a segment that names exactly one level of a path. */
function isPathSegment(segment: string) {
  return segmentPattern.test(segment);
}

/**
 * Split an untrusted address without normalizing it.
 * @param form Pattern that captures the host part first and the path second.
 * @param address Text exactly as the caller supplied it.
 * @returns Both parts as written, or nothing if the text has another form or an unsafe segment.
 */
function splitAddress(form: RegExp, address: string): Address | undefined {
  // Check before any parsing, because a parsed URL no longer shows what it was written as.
  if (unsafeCharacter.test(address)) {
    return undefined;
  }

  const match = form.exec(address);

  // An address of another form leaves an empty path, which the segment check refuses.
  const host = match?.[1] ?? "";

  const segments = (match?.[2] ?? "").split("/");

  if (!segments.every(isPathSegment)) {
    return undefined;
  }

  return {
    host,
    segments,
  };
}

/** Read a web address, or return nothing unless its origin has the canonical spelling. */
function readWebAddress(address: string) {
  const parts = splitAddress(webForm, address);
  if (!parts) {
    return undefined;
  }

  // User info or a spelled-out default port would vanish in a parsed origin, so refuse both here.
  return isWebOrigin(parts.host) ? parts : undefined;
}

/** Read either SSH form, or return nothing unless its host is a plain name without a port. */
function readSshAddress(address: string) {
  const parts = splitAddress(shortSshForm, address) ?? splitAddress(fullSshForm, address);
  if (!parts) {
    return undefined;
  }

  return isHostName(parts.host) ? parts : undefined;
}

/** Find the installation that serves exactly this web origin. */
function findByOrigin({ instances }: Directory, origin: string) {
  /** Compare complete origins, since a shared prefix can belong to another host. */
  function servesOrigin(instance: RepositoryInstance) {
    return instance.webOrigin === origin;
  }

  return [...instances.values()].find(servesOrigin);
}

/** Find the installation that lists exactly this SSH host. */
function findBySshHost({ instances }: Directory, host: string) {
  /** Compare complete host names, since a shared suffix can belong to another host. */
  function listsHost(instance: RepositoryInstance) {
    return instance.sshHosts.includes(host);
  }

  return [...instances.values()].find(listsHost);
}

/** Find the repository configured under exactly this path of an installation. */
function findMapping({ mappings }: Directory, instance: string, path: readonly string[]) {
  const key = repositoryKey(instance, path);

  /** Compare installation and path together, since two hosts can serve the same path. */
  function hasKey(mapping: RepositoryMapping) {
    return mappingKey(mapping) === key;
  }

  return [...mappings.values()].find(hasKey);
}

/** Select the repository at an exact path, or report the host or the path as unregistered. */
function selectPath(
  directory: Directory,
  instance:
    /** Supply the installation that the address belongs to. */
    | RepositoryInstance
    /** No configured installation has this address. */
    | undefined,
  path: readonly string[],
): Selection {
  if (!instance) {
    return rejectReference("Unregistered");
  }

  const mapping = findMapping(directory, instance.id, path);
  if (!mapping) {
    return rejectReference("Unregistered");
  }

  return Result.succeed({
    instance,
    mapping,
  });
}

/** Receive the form of a reference that uses a configured name. */
type AliasReference = Extract<RepositoryReference, Record<"kind", "alias">>;

/** Select the repository configured under a name, together with the requested change. */
function selectByAlias(directory: Directory, { alias, change }: AliasReference): Selection {
  const mapping = directory.mappings.get(alias);
  if (!mapping) {
    return rejectReference("Unregistered");
  }

  const instance = directory.instances.get(mapping.instance);
  if (!instance) {
    return rejectReference("Unregistered");
  }

  if (change === undefined) {
    return Result.succeed({
      instance,
      mapping,
    });
  }

  return Result.succeed({
    instance,
    mapping,
    change,
  });
}

/** Select the repository and the change that a web link names. */
function selectByLink(
  directory: Directory,
  url: string,
  readers: ReadonlyMap<string, ReadChange>,
): Selection {
  const address = readWebAddress(url);
  if (!address) {
    return rejectReference("Malformed");
  }

  const instance = findByOrigin(directory, address.host);
  if (!instance) {
    return rejectReference("Unregistered");
  }

  // Only the reader of this installation knows where its paths end and its pages begin.
  const change = readers.get(instance.id)?.(address.segments);
  if (!change) {
    return rejectReference("Malformed");
  }

  const target = selectPath(directory, instance, change.path);
  if (Result.isFailure(target)) {
    return target;
  }

  return Result.succeed({
    ...target.success,
    change: change.number,
  });
}

/** Select the repository that one address of a Git remote names. */
function selectByAddress(directory: Directory, address: string): Selection {
  // Git hosts serve one repository with and without this suffix, so drop it once before matching.
  const repository = address.replace(/\.git$/u, "");

  const web = readWebAddress(repository);
  if (web) {
    return selectPath(directory, findByOrigin(directory, web.host), web.segments);
  }

  const ssh = readSshAddress(repository);
  if (ssh) {
    return selectPath(directory, findBySshHost(directory, ssh.host), ssh.segments);
  }

  return rejectReference("Malformed");
}

/** Receive the form of a reference that uses the addresses of a Git remote. */
type RemoteReference = Extract<RepositoryReference, Record<"kind", "remote">>;

/** Select the repository that a remote fetches from, provided that it pushes nowhere else. */
function selectByRemote(directory: Directory, remote: RemoteReference): Selection {
  const fetched = selectByAddress(directory, remote.fetch);
  if (Result.isFailure(fetched)) {
    return fetched;
  }

  const { alias } = fetched.success.mapping;

  /** Match an address that selects another repository or none at all. */
  function leadsElsewhere(address: string) {
    const pushed = selectByAddress(directory, address);

    return Result.isFailure(pushed) || pushed.success.mapping.alias !== alias;
  }

  // Git pushes to every address, so one stray entry would publish to a target nobody authorized.
  if (remote.push.some(leadsElsewhere)) {
    return rejectReference("Conflict");
  }

  return fetched;
}

/** Select the repository that a decoded reference names in one of its three forms. */
function selectByForm(
  directory: Directory,
  reference: RepositoryReference,
  readers: ReadonlyMap<string, ReadChange>,
): Selection {
  if (reference.kind === "alias") {
    return selectByAlias(directory, reference);
  }

  if (reference.kind === "link") {
    return selectByLink(directory, reference.url, readers);
  }

  return selectByRemote(directory, reference);
}

/**
 * Match an untrusted reference to exactly one configured repository without contacting a host.
 * Readers are keyed by installation name. A refusal names its category and never the reference.
 */
export function parseReference(
  directory: Directory,
  reference: unknown,
  readers: ReadonlyMap<string, ReadChange>,
): Result.Result<SelectedRepository, ReferenceRejected> {
  // Decode before matching, because an empty push list would pass the comparison of the push
  // addresses.
  const decoded = decodeReference(reference);
  if (Result.isFailure(decoded)) {
    return rejectReference("Malformed");
  }

  return selectByForm(directory, decoded.success, readers);
}
