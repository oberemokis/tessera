import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join, resolve, win32 } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { Predicate } from "effect";
import { parse, type ParseError } from "jsonc-parser";
import { jsonDigest, sha256 } from "../digest.ts";
import { hasNodeCode } from "../node-error.ts";
import { readRegularFile } from "./regular-file.ts";
import {
  restrictionDigest,
  startupControls,
  type Control,
  type ControlEvidence,
  type Restriction,
} from "./restrictions.ts";

/** What Tessera approved for one restricted stage on OpenCode. */
export type RestrictedRoute = {
  /** Name the stage and the controls that it can run without. */
  restriction: Restriction;

  /** Identify the dedicated service. It is absent for a service that Tessera did not start. */
  service?: {
    /** Identify the process that Tessera started. */
    pid: number;

    /** Give the absolute directory with the compiled settings. */
    settings: string;

    /** Give the absolute data directory, which no other service uses. */
    data: string;

    /** Give the home directory whose personal settings may conflict. */
    home: string;
  };

  /** Give the SHA-256 digest of the exact bytes of the compiled `opencode.jsonc`. */
  settingsDigest: string;

  /** Name the agent that runs the stage. */
  agent: string;

  /** List the exact tools, for example only `read`. */
  tools: readonly string[];

  /** List the skills that the stage can load. */
  skills: readonly {
    /** Name the skill as the service lists it. */
    id: string;

    /** Give the SHA-256 digest of the skill content. */
    digest: string;
  }[];

  /** List the MCP servers that the stage can use. */
  servers: readonly {
    /** Name the server as the settings do. */
    name: string;

    /** Give the JSON digest of the server entry. */
    digest: string;
  }[];

  /** List the instruction files that the stage can load. */
  instructions: readonly {
    /** Give the path relative to the checkout. */
    path: string;

    /** Give the SHA-256 digest of the text. */
    digest: string;
  }[];

  /** Permit model calls that keep a session warm in the background. */
  warming: boolean;

  /** Name the variant of the model. Without a name only the variant `default` passes. */
  variant?: string;

  /**
   * Name each variable that a server needs besides those of every service, never its value. An
   * absent list means the same as an empty one.
   */
  variables?: readonly string[];
};

/** Explain a verdict with a stable code. */
export type Rule = ControlEvidence["rule"];

/** Name the kind of place that evidence comes from. */
export type Source = ControlEvidence["source"];

/** Pair each approved name with the digest of its content. */
export type Approvals = ReadonlyMap<string, string>;

/** Each rule has exactly one verdict. */
const verdicts: Readonly<Record<Rule, ControlEvidence["verdict"]>> = {
  Matched: "allow",
  Isolated: "allow",
  Differs: "deny",
  Unapproved: "deny",
  Unprovable: "unknown",
  Missing: "unknown",
};

/** Name one control that can act while the service starts. */
type StartupControl = (typeof startupControls)[number];

/**
 * Explain one control with the verdict that belongs to the rule.
 * @param control Judged control.
 * @param source Kind of place that the evidence comes from.
 * @param rule Code that explains the verdict.
 * @param digest Digest of the judged content. Omit it when no content was read.
 * @returns Evidence without a digest key when no digest is given.
 */
export function controlEvidence(
  control: Control,
  source: Source,
  rule: Rule,
  digest?: string,
): ControlEvidence {
  const evidence = {
    control,
    verdict: verdicts[rule],
    source,
    rule,
  };

  if (digest === undefined) {
    return evidence;
  }

  return {
    ...evidence,
    digest,
  };
}

/**
 * Explain every startup control with the same source and rule.
 * @param source Kind of place that the evidence comes from.
 * @param rule Code that explains each verdict.
 * @returns One item for plugins, mcp, hooks and warming, in this order.
 */
export function startupEvidence(source: Source, rule: Rule): ControlEvidence[] {
  /** Explain one startup control. */
  function explain(control: Control) {
    return controlEvidence(control, source, rule);
  }

  return startupControls.map(explain);
}

/** Mark one failure that an optional control does not excuse. */
function mandatoryItem(item: ControlEvidence): ControlEvidence {
  return {
    ...item,
    mandatory: true,
  };
}

/**
 * Mark failures that an optional control does not excuse.
 * @param evidence Evidence of failed controls.
 * @returns A copy of each item with the mark, in the given order.
 */
export function mandatoryItems(evidence: readonly ControlEvidence[]): ControlEvidence[] {
  return evidence.map(mandatoryItem);
}

/**
 * Explain that another process answers than the one that a call has judged before.
 * @returns One item for each startup control. No option excuses them, because the earlier judgement
 * says nothing about this process.
 */
export function otherProcessEvidence(): ControlEvidence[] {
  return mandatoryItems(startupEvidence("service", "Unprovable"));
}

/**
 * Mark failures that contradict the service of a route. A route that names a service promises its
 * exact process and settings, so no option covers another one. Without a service nothing was
 * promised, and the options of the stage still decide.
 * @param route Approved route.
 * @param evidence Evidence of failed controls.
 * @returns The evidence with the mark if the route names a service, otherwise unchanged.
 */
export function mandatoryForService(
  { service }: RestrictedRoute,
  evidence: readonly ControlEvidence[],
): readonly ControlEvidence[] {
  return service ? mandatoryItems(evidence) : evidence;
}

/**
 * Report a rule only when it is broken.
 * @param broken Whether the observation breaks the rule.
 * @param rule Code that explains the problem.
 * @returns The rule, or an empty list.
 */
export function brokenRule(broken: boolean, rule: Rule): Rule[] {
  return broken ? [rule] : [];
}

/**
 * Compare named content with its approval.
 * @param approved Approved names with their digests.
 * @param name Observed name.
 * @param digest Digest of the observed content.
 * @returns Nothing for approved content, otherwise the broken rule.
 */
export function approvalRules(approved: Approvals, name: string, digest: string): Rule[] {
  const expected = approved.get(name);

  if (expected === undefined) {
    return ["Unapproved"];
  }

  return brokenRule(expected !== digest, "Differs");
}

/** Pair one approved skill with its digest. */
function skillApproval({ id, digest }: RestrictedRoute["skills"][number]): [string, string] {
  return [id, digest];
}

/** Find the approved digest of a skill by its ID. */
export function approvedSkills({ skills }: RestrictedRoute): Approvals {
  return new Map(skills.map(skillApproval));
}

/** Pair one approved server with its digest. */
function serverApproval({ name, digest }: RestrictedRoute["servers"][number]): [string, string] {
  return [name, digest];
}

/** Find the approved digest of a server entry by its name. */
export function approvedServers({ servers }: RestrictedRoute): Approvals {
  return new Map(servers.map(serverApproval));
}

/** Pair one approved instruction with its digest. */
function instructionApproval({
  path,
  digest,
}: RestrictedRoute["instructions"][number]): [string, string] {
  return [path, digest];
}

/** Find the approved digest of an instruction by its path in the checkout. */
export function approvedInstructions({ instructions }: RestrictedRoute): Approvals {
  return new Map(instructions.map(instructionApproval));
}

/** Encode one approval without ambiguity, so that it can be sorted as text. */
function approvalText(approval: readonly [string, string]) {
  return JSON.stringify(approval);
}

/** List the approvals in code unit order, which depends on neither the route nor a locale. */
function sortedApprovals(approved: Approvals) {
  return [...approved].map(approvalText).sort();
}

/**
 * List names independently of their given order.
 * @param names Names in any order. One can repeat.
 * @returns Each name once in code unit order.
 */
function distinctSortedNames(names: readonly string[]) {
  return [...new Set(names)].sort();
}

/** Leave out the variant `default`, because a route without a name approves the same one. */
function digestedVariant({ variant }: RestrictedRoute) {
  return variant === "default" ? undefined : variant;
}

/** Leave out an empty list of variables, because an absent one approves the same. */
function digestedVariables({ variables = [] }: RestrictedRoute) {
  return variables.length > 0 ? distinctSortedNames(variables) : undefined;
}

/**
 * Identify what the route approves. A saved session belongs to one such digest.
 * @param route Approved route. The order of its lists does not count. Its service does not count
 * either, because the data directory belongs to the process like its ID.
 * @returns Lowercase SHA-256 hex. Two routes that approve the same have the same digest, whether
 * they name the variant `default` and an empty list of variables or leave them out. Such a route
 * keeps the digest that it had before these keys existed.
 */
export function routeDigest(route: RestrictedRoute): string {
  const { restriction, settingsDigest, agent, tools, warming } = route;

  return jsonDigest({
    restriction: restrictionDigest(restriction),
    settingsDigest,
    agent,
    tools: [...tools].sort(),
    skills: sortedApprovals(approvedSkills(route)),
    servers: sortedApprovals(approvedServers(route)),
    instructions: sortedApprovals(approvedInstructions(route)),
    warming,
    // JSON leaves an undefined key out, so a route without these two keeps its earlier digest.
    variant: digestedVariant(route),
    variables: digestedVariables(route),
  });
}

/** The variable that a service needs on macOS and Linux. It finds an MCP server by its name. */
const unixVariables: ReadonlySet<string> = new Set(["PATH"]);

/**
 * The variables that a program needs on Windows to find the system and its shell.
 * A parent process adds each of them by itself when it is absent, and none holds a credential.
 * `TEMP`, `USERPROFILE`, `HOMEDRIVE` and `HOMEPATH` belong to them too, but the service gets its
 * own.
 */
const windowsVariables: ReadonlySet<string> = new Set([
  "COMSPEC",
  "LOGONSERVER",
  "PATH",
  "PATHEXT",
  "SYSTEMDRIVE",
  "SYSTEMROOT",
  "USERDOMAIN",
  "USERNAME",
  "WINDIR",
]);

/** Name the places of one dedicated service and the variables that it gets besides them. */
type ServicePlaces = {
  /** Give the absolute directory with the compiled settings. */
  readonly settings: string;

  /** Give the absolute data directory, which no other service uses. */
  readonly data: string;

  /** Give the absolute private home directory. */
  readonly home: string;

  /** Name each approved variable that a server needs. */
  readonly variables: readonly string[];
};

/**
 * Locate the temporary files of a service, which would otherwise lie in a place that others share.
 * @param data Absolute data directory of the service.
 * @returns The path of the directory, whether or not it exists.
 */
export function temporaryDirectory(data: string): string {
  return join(data, "tmp");
}

/**
 * Name the private temporary directory under each variable with which programs look for it.
 * @param data Absolute data directory of the service.
 * @returns The same path under the names that Unix and Windows programs read.
 */
function temporaryVariables(data: string) {
  const temporary = temporaryDirectory(data);

  return {
    TMPDIR: temporary,
    TMP: temporary,
    TEMP: temporary,
  };
}

/**
 * Name the private home under each variable with which Windows programs look for it.
 * @param home Absolute private home directory in the spelling of Windows.
 * @returns The whole path, its drive or share without a separator at the end, and the rest of it.
 */
function windowsHome(home: string) {
  const { root } = win32.parse(home);

  // The separator after the drive belongs to the path.
  const drive = root.replace(/[\\/]$/u, "");

  return {
    USERPROFILE: home,
    HOMEDRIVE: drive,
    HOMEPATH: home.slice(drive.length),
  };
}

/** Set what a service needs only on Windows. */
function windowsOwnVariables(home: string) {
  return {
    ...windowsHome(home),
    // Without it Windows starts an MCP server that is named without a path from the checkout before
    // it reads `PATH`, as observed on `windows-2025` with OpenCode 2.5.1.
    NoDefaultCurrentDirectoryInExePath: "1",
  };
}

/** Set what keeps a service on its own places and settings. */
function ownVariables({ settings, data, home }: ServicePlaces, platform: NodeJS.Platform) {
  const platformVariables = platform === "win32" ? windowsOwnVariables(home) : {};

  return {
    HOME: home,
    ...platformVariables,
    ...temporaryVariables(data),
    XDG_DATA_HOME: data,
    XDG_CACHE_HOME: join(data, "cache"),
    XDG_STATE_HOME: join(data, "state"),
    OPENCODE_CONFIG_DIR: settings,
    OPENCODE_CONFIG_PROJECT_DISABLE: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    // Without a watcher the service never reloads its settings: what a gate judged stays loaded.
    OPENCODE_FILEWATCHER_DISABLE: "1",
  };
}

/** Spell a name in upper case, so that two spellings of one variable compare equal. */
function upperCaseName(name: string) {
  return name.toUpperCase();
}

/**
 * Refuse a name that begins with `OPENCODE_` and one that the service sets itself, nothing more.
 * Any OpenCode variable can decide what the service loads, and a later version can add another, so
 * the prefix alone counts.
 */
function requireForeignNames(variables: readonly string[], own: object) {
  // Windows spells one of these names in mixed case.
  const ownNames = new Set(Object.keys(own).map(upperCaseName));

  /** The service sets this variable itself or can read it as a setting, under any spelling. */
  function belongsToService(name: string) {
    const upperName = upperCaseName(name);

    return upperName.startsWith("OPENCODE_") || ownNames.has(upperName);
  }

  if (variables.some(belongsToService)) {
    throw new Error("A named variable belongs to the service itself");
  }
}

/**
 * Spell the name of a variable as a platform compares it.
 * @param name Name in any spelling.
 * @param platform Platform of the process that reads the variable.
 * @returns The name in upper case on Windows, which reads a variable under every spelling, and
 * otherwise the name itself.
 */
export function comparedName(name: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? name.toUpperCase() : name;
}

/**
 * Read one variable under every spelling that means it.
 * @param environment Environment to read. A plain object can hold several spellings.
 * @param name Name of the variable.
 * @param platform Platform whose comparison of names counts.
 * @returns Each value that is set. The list is empty when the variable is absent or undefined.
 */
export function variableValues(
  environment: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform,
): string[] {
  const compared = comparedName(name, platform);

  /** Take the value of a spelling that means the variable. */
  function matchingValue([spelling, value]: [string, string | undefined]) {
    const isMatch = value !== undefined && comparedName(spelling, platform) === compared;

    return isMatch ? [value] : [];
  }

  return Object.entries(environment).flatMap(matchingValue);
}

/** Refuse a named variable without a value. A server would fail only later and without a reason. */
function requireValues(
  environment: NodeJS.ProcessEnv,
  variables: readonly string[],
  platform: NodeJS.Platform,
) {
  /** No spelling of the name has a value. */
  function isAbsent(name: string) {
    return variableValues(environment, name, platform).length === 0;
  }

  if (variables.some(isAbsent)) {
    throw new Error("A named variable has no value");
  }
}

/** Copy the variables that the platform needs and those that the route names. */
function passedVariables(
  environment: NodeJS.ProcessEnv,
  variables: readonly string[],
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const needed = platform === "win32" ? windowsVariables : unixVariables;

  /** The route names the variable. */
  function isNamed(compared: string) {
    /** Both spellings mean the same variable. */
    function isSame(name: string) {
      return comparedName(name, platform) === compared;
    }

    return variables.some(isSame);
  }

  /** The platform needs the variable, or the route names it. */
  function isPassed([name]: readonly [string, unknown]) {
    const compared = comparedName(name, platform);

    return needed.has(compared) || isNamed(compared);
  }

  return Object.fromEntries(Object.entries(environment).filter(isPassed));
}

/**
 * Prepare the environment for the process of a dedicated service. It starts empty, because the MCP
 * servers and commands of the service inherit its variables. OpenCode 2.5.1 removes only its two
 * password variables for them, as observed on macOS for the shell tool and MCP servers. Another
 * process of the same user can still find the password in the environment of the service.
 * @param environment Given environment, which stays unchanged.
 * @param places Places of the service and the names of the variables that a server needs.
 * @param platform Platform of the service. Any other than Windows counts as Unix.
 * @returns The variables that the platform needs, the named ones and those of the service itself. It
 * holds no password. `TMPDIR`, `TMP` and `TEMP` name `tmp` in the data directory on every platform.
 * This function does not create that directory. On Windows `NoDefaultCurrentDirectoryInExePath`
 * keeps the search for programs out of the working directory.
 * @throws An `Error` without the name when a named variable begins with `OPENCODE_`, is one that
 * this function sets under any spelling, or is absent or undefined in the given environment.
 */
export function restrictedEnvironment(
  environment: NodeJS.ProcessEnv,
  places: ServicePlaces,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const { variables } = places;

  const own = ownVariables(places, platform);

  requireForeignNames(variables, own);

  requireValues(environment, variables, platform);

  return {
    ...passedVariables(environment, variables, platform),
    ...own,
  };
}

/** Name the file in the data directory that identifies the start of the service. */
export const startRecordName = "tessera-service.json";

/** Describe one start without the value of any variable. */
type StartRecord = {
  /** Identify the process that was started. */
  readonly pid: number;

  /** Give the real path of the checkout that the process was started for. A link could change. */
  readonly checkout: string;

  /** Give the settings directory of that process. */
  readonly settings: string;

  /** Give the data directory of that process. A copied record names another one. */
  readonly data: string;

  /** Give the home directory of that process. */
  readonly home: string;

  /** Give the SHA-256 digest of the compiled file that the process read at its start. */
  readonly settingsDigest: string;

  /** Name each approved variable. */
  readonly variables: readonly string[];
};

/**
 * Describe the start of a dedicated service as its data directory records it.
 * @param start Process, real checkout, places, settings digest and variable names of the start. The
 * names can have any order.
 * @returns The content of the record with its names in code unit order. It holds no value of a
 * variable.
 */
export function startRecord({
  pid,
  checkout,
  settings,
  data,
  home,
  settingsDigest,
  variables,
}: StartRecord): StartRecord {
  return {
    pid,
    checkout,
    settings,
    data,
    home,
    settingsDigest,
    variables: distinctSortedNames(variables),
  };
}

/**
 * Read one nested value of a settings document.
 * @param document Decoded JSON of any shape.
 * @param path Keys from the outermost object to the value.
 * @returns The value, or undefined when a level is absent or is not an object.
 */
export function settingAt(document: unknown, ...path: readonly string[]): unknown {
  let value = document;

  for (const key of path) {
    value = Predicate.isObject(value) ? value[key] : undefined;
  }

  return value;
}

/** List the named members of a value. A list has its positions as names, so none is overlooked. */
function namedEntries(value: unknown): [string, unknown][] {
  return Object.entries(value ?? {});
}

/**
 * The rules know what each of these top-level keys can do.
 * `skills` and `instructions` are absent on purpose. They list extra paths or URLs that the service
 * reads or fetches before a gate can judge the result.
 */
const knownKeys: ReadonlySet<string> = new Set([
  "$schema",
  "model",
  "default_agent",
  "agents",
  "permissions",
  "policies",
  "providers",
  "mcp",
  "plugins",
  "plugin",
  "automations",
  "lsp",
  "formatter",
  "warming",
  "compaction",
  "share",
  "snapshots",
  "update",
]);

/** The rules cannot judge the effect of this key. */
function isUnknownKey(key: string) {
  return !knownKeys.has(key);
}

/** The rules cannot tell what the document as a whole can start. */
function isUnprovable(document: unknown) {
  return !Predicate.isObject(document) || Object.keys(document).some(isUnknownKey);
}

/** The service would load the package of this provider or model from outside its own build. */
function namesForeignPackage([, entry]: readonly [string, unknown]) {
  const source = settingAt(entry, "package");

  // Without a package a provider keeps the one that OpenCode ships. A model keeps its provider's.
  if (source === undefined) {
    return false;
  }

  return typeof source !== "string" || !source.startsWith("@opencode/ai/providers/");
}

/** The provider or one of its models brings its own code. */
function loadsForeignPackage(provider: readonly [string, unknown]) {
  const [, entry] = provider;

  return (
    namesForeignPackage(provider) ||
    namedEntries(settingAt(entry, "models")).some(namesForeignPackage)
  );
}

/** Refuse listed plugins and foreign provider packages. */
function pluginRules(document: unknown): Rule[] {
  /** The list under this key names at least one plugin. */
  function listsPlugins(key: string) {
    return namedEntries(settingAt(document, key)).length > 0;
  }

  /** At least one provider brings its own code. */
  function hasForeignProvider() {
    return namedEntries(settingAt(document, "providers")).some(loadsForeignPackage);
  }

  return brokenRule(["plugins", "plugin"].some(listsPlugins) || hasForeignProvider(), "Unapproved");
}

/** The key lies beside the list of servers. In the old form it names a server itself. */
function isBesideServers([key]: readonly [string, unknown]) {
  return key !== "servers";
}

/** Something other than the list of servers is set for MCP. */
function hasOldServers(document: unknown) {
  return namedEntries(settingAt(document, "mcp")).some(isBesideServers);
}

/** Compare each configured server with the approved ones and refuse the old form. */
function serverRules(route: RestrictedRoute, document: unknown): Rule[] {
  const approved = approvedServers(route);

  /** Compare one server entry by its digest. */
  function entryRules([name, entry]: readonly [string, unknown]) {
    return approvalRules(approved, name, jsonDigest(entry));
  }

  return [
    ...brokenRule(hasOldServers(document), "Unapproved"),
    ...namedEntries(settingAt(document, "mcp", "servers")).flatMap(entryRules),
  ];
}

/** Require the only value that switches a setting off. */
function switchedOffRules(document: unknown, key: string, off: unknown): Rule[] {
  const value = settingAt(document, key);

  // The default may enable an absent setting.
  if (value === undefined) {
    return ["Unprovable"];
  }

  return brokenRule(value !== off, "Unapproved");
}

/** Require commands and updates to be switched off, and refuse automatic sharing. */
function hookRules(document: unknown): Rule[] {
  /** Judge one setting that can run commands. */
  function commandRules(key: string) {
    return switchedOffRules(document, key, false);
  }

  return [
    ...["automations", "lsp", "formatter"].flatMap(commandRules),
    // An update replaces the program that Tessera trusts.
    ...switchedOffRules(document, "update", "disable"),
    ...brokenRule(settingAt(document, "share") === "auto", "Unapproved"),
  ];
}

/** Any value except an absent one and false switches warming on. */
function isEnabled(value: unknown) {
  return value !== undefined && value !== false;
}

/** The provider or model keeps its cache warm. */
function warmsCache([, entry]: readonly [string, unknown]) {
  return isEnabled(settingAt(entry, "settings", "cache", "warming"));
}

/** The provider or one of its models keeps its cache warm. */
function warmsProvider(provider: readonly [string, unknown]) {
  const [, entry] = provider;

  return warmsCache(provider) || namedEntries(settingAt(entry, "models")).some(warmsCache);
}

/** Refuse warming at every level unless the route permits it. */
function warmingRules(route: RestrictedRoute, document: unknown): Rule[] {
  if (route.warming) {
    return [];
  }

  /** The document switches warming on for the service, a provider or a model. */
  function enablesWarming() {
    return (
      isEnabled(settingAt(document, "warming")) ||
      namedEntries(settingAt(document, "providers")).some(warmsProvider)
    );
  }

  return brokenRule(enablesWarming(), "Unapproved");
}

/** Collect the broken rules of each startup control. */
function documentRules(
  route: RestrictedRoute,
  document: unknown,
): Readonly<Record<StartupControl, readonly Rule[]>> {
  return {
    plugins: pluginRules(document),
    mcp: serverRules(route, document),
    hooks: hookRules(document),
    warming: warmingRules(route, document),
  };
}

/**
 * Judge one document and mark each item with the digest of its file, if there is one.
 * A control without a broken rule gets the item that the caller supplies for it.
 */
function judgeDocument(
  route: RestrictedRoute,
  document: unknown,
  explainUnbroken: (control: StartupControl) => ControlEvidence,
  digest?: string,
): ControlEvidence[] {
  const shape = brokenRule(isUnprovable(document), "Unprovable");

  const rules = documentRules(route, document);

  /** Explain one control by each of its broken rules once, or as unbroken. */
  function judgeControl(control: StartupControl) {
    const broken = new Set([...shape, ...rules[control]]);

    /** Explain the control with one of its broken rules. */
    function explain(rule: Rule) {
      return controlEvidence(control, "settings", rule, digest);
    }

    return broken.size > 0 ? [...broken].map(explain) : [explainUnbroken(control)];
  }

  return startupControls.flatMap(judgeControl);
}

/** Accept a control of a document whose bytes need no approval. */
function matchedSetting(control: StartupControl) {
  return controlEvidence(control, "settings", "Matched");
}

/**
 * Judge one settings document. It is either the compiled file or the copy that the service reports.
 * @param route Approved route.
 * @param document Decoded settings of any shape.
 * @returns Evidence from the settings for plugins, mcp, hooks and warming, in this order.
 */
export function documentEvidence(route: RestrictedRoute, document: unknown): ControlEvidence[] {
  return judgeDocument(route, document, matchedSetting);
}

/** Hold what one read of a settings file gave. */
type SettingsFile = {
  /** The decoded value, or undefined when the content cannot be read or decoded. */
  readonly document: unknown;

  /** Identify the exact bytes that were decoded. */
  readonly digest:
    /** Lowercase SHA-256 hex of the file. */
    | string
    /** No bytes were read. */
    | undefined;
};

/** Decode JSON with comments and trailing commas, returning undefined for malformed text. */
function decodeSettings(text: string): unknown {
  const errors: ParseError[] = [];

  const value: unknown = parse(text, errors, {
    allowTrailingComma: true,
  });

  return errors.length === 0 ? value : undefined;
}

/** Describe a file that exists but gives neither a document nor a digest. */
const unreadableFile: SettingsFile = {
  document: undefined,
  digest: undefined,
};

/** Read a settings file once, so that its digest belongs to the judged content. */
function readSettings(path: string):
  /** The file exists, even if its content is unreadable. */
  | SettingsFile
  /** There is no such file. */
  | undefined {
  try {
    const bytes = readRegularFile(path);

    return {
      document: decodeSettings(bytes.toString("utf8")),
      digest: sha256(bytes),
    };
  } catch (error) {
    // The error can name the path, so only the fact of the failure leaves this function.
    return hasNodeCode(error, "ENOENT") ? undefined : unreadableFile;
  }
}

/** The entry exists or cannot be ruled out. */
function mayExist(path: string) {
  try {
    lstatSync(path);

    return true;
  } catch (error) {
    return !hasNodeCode(error, "ENOENT");
  }
}

/** Describe a setting that a service would load besides the compiled ones. */
type Conflict = {
  /** Name the control that the setting changes. */
  readonly control: Control;

  /** Identify the settings file. */
  readonly digest:
    /** Lowercase SHA-256 hex of the file. */
    | string
    /** The entry conflicts by its presence, or its content is unreadable. */
    | undefined;
};

/** Map each key of a settings file to the control that it sets. */
type KeyControls = Readonly<Record<string, Control>>;

/** Describe what can conflict in one kind of directory. */
type FolderLayout = {
  /** Map the name of each settings file to its keys. */
  readonly documents: Readonly<Record<string, KeyControls>>;

  /** Map each entry whose presence alone is a conflict to its control. */
  readonly entries: KeyControls;
};

/** Locate one directory of a place. */
type Folder = {
  /** Give the path of the checkout, ancestor or home. It never leaves this module. */
  readonly root: string;

  /** Give the path relative to the root. It is empty for the root itself. */
  readonly path: string;

  /** Describe what can conflict there. */
  readonly layout: FolderLayout;
};

/** Collect the directories that share one source. */
type Place = {
  /** Name the kind of place. */
  readonly source: Source;

  /** List its directories. */
  readonly folders: readonly Folder[];
};

/** Name the control that each key of an OpenCode settings file sets. */
const settingControls: KeyControls = {
  plugins: "plugins",
  plugin: "plugins",
  mcp: "mcp",
  warming: "warming",
  automations: "hooks",
  lsp: "hooks",
  formatter: "hooks",
  commands: "hooks",
  agents: "agent",
  default_agent: "agent",
  model: "model",
  // A provider decides where the calls of its models go.
  providers: "model",
  compaction: "compaction",
  permissions: "tools",
  instructions: "instructions",
  skills: "skills",
};

/** OpenCode reads both names in every directory that it searches. */
const settingsDocuments: FolderLayout["documents"] = {
  "opencode.json": settingControls,
  "opencode.jsonc": settingControls,
};

/** Name the control of each file that a service can load by its name. */
const fileControls: KeyControls = {
  ".mcp.json": "mcp",
  "AGENTS.md": "instructions",
  "CLAUDE.md": "instructions",
};

/** Name the control of each directory that a service searches for definitions. */
const directoryControls: KeyControls = {
  plugin: "plugins",
  plugins: "plugins",
  agent: "agent",
  agents: "agent",
  // OpenCode loads a mode as an agent.
  mode: "agent",
  modes: "agent",
  // A command can run shell text.
  command: "hooks",
  commands: "hooks",
  skill: "skills",
  skills: "skills",
};

/** Describe the checkout and each directory above it. */
const checkoutLayout: FolderLayout = {
  documents: settingsDocuments,
  entries: fileControls,
};

/** Describe a directory that holds only OpenCode settings. */
const openCodeLayout: FolderLayout = {
  documents: settingsDocuments,
  entries: {
    ...fileControls,
    ...directoryControls,
  },
};

/** Describe a directory of Claude Code, which OpenCode can also read. */
const claudeLayout: FolderLayout = {
  documents: {
    "settings.json": {
      hooks: "hooks",
    },
  },
  entries: {
    ...fileControls,
    skills: "skills",
  },
};

/** Name the only file that may lie in the compiled directory. */
const compiledName = "opencode.jsonc";

/** Name the controls that each known entry of the compiled directory changes without approval. */
const compiledEntries: ReadonlyMap<string, readonly Control[]> = new Map<
  string,
  readonly Control[]
>([
  [compiledName, []],
  ["plugin", ["plugins"]],
  ["plugins", ["plugins"]],
  ["command", ["hooks"]],
  ["commands", ["hooks"]],
  ["opencode.json", startupControls],
  [".mcp.json", ["mcp"]],
]);

/** List the controls that a document sets. An unreadable one can set each startup control. */
function controlsSetBy(document: unknown, controls: KeyControls): readonly Control[] {
  if (!Predicate.isObject(document)) {
    return startupControls;
  }

  const keys = Object.keys(document);

  /** Select the control of a key that the document holds, whatever its value. */
  function controlOf([key, control]: readonly [string, Control]) {
    return keys.includes(key) ? [control] : [];
  }

  return Object.entries(controls).flatMap(controlOf);
}

/**
 * Require that no link inside a root leads to an entry. The root itself can lie behind a link.
 * @param root Directory that contains the entry.
 * @param path Path of the entry relative to the root.
 * @returns False also when the root or the entry cannot be resolved.
 */
export function isWithoutLinks(root: string, path: string): boolean {
  const place = realPath(root);

  return place !== undefined && realPath(join(root, path)) === join(place, path);
}

/** Read a settings file of one place. A file behind a link inside the place is unreadable. */
function readPlaceSettings(root: string, path: string) {
  const file = readSettings(join(root, path));

  if (!file) {
    return undefined;
  }

  // Even the digest would tell something about a file from elsewhere.
  return isWithoutLinks(root, path) ? file : unreadableFile;
}

/** Describe the conflicts of one settings file in a place. A missing file has none. */
function documentConflicts(root: string, path: string, controls: KeyControls): Conflict[] {
  const file = readPlaceSettings(root, path);

  if (!file) {
    return [];
  }

  const { document, digest } = file;

  /** Describe the conflict of one control under the digest of the file. */
  function toConflict(control: Control): Conflict {
    return {
      control,
      digest,
    };
  }

  return controlsSetBy(document, controls).map(toConflict);
}

/** Describe the conflict of an entry that counts by its presence. */
function presenceConflict(control: Control): Conflict {
  return {
    control,
    digest: undefined,
  };
}

/** Describe an entry that conflicts with this control by its presence. */
function entryConflicts(path: string, control: Control): Conflict[] {
  return mayExist(path) ? [presenceConflict(control)] : [];
}

/** Describe every conflict in one directory. */
function folderConflicts({ root, path, layout }: Folder): Conflict[] {
  /** Judge one settings file by its keys. */
  function fromDocument([name, controls]: readonly [string, KeyControls]) {
    return documentConflicts(root, join(path, name), controls);
  }

  /** Judge one entry by its presence. */
  function fromEntry([name, control]: readonly [string, Control]) {
    return entryConflicts(join(root, path, name), control);
  }

  return [
    ...Object.entries(layout.documents).flatMap(fromDocument),
    ...Object.entries(layout.entries).flatMap(fromEntry),
  ];
}

/** Keep each pair of a control and a document once, in the order of discovery. */
function uniqueConflicts(conflicts: readonly Conflict[]) {
  const unique = new Map<string, Conflict>();

  for (const conflict of conflicts) {
    unique.set(`${conflict.control} ${conflict.digest ?? ""}`, conflict);
  }

  return [...unique.values()];
}

/** Explain each distinct conflict of one source with the same rule. */
function conflictEvidence(conflicts: readonly Conflict[], source: Source, rule: Rule) {
  /** Explain one conflict without its path. */
  function explain({ control, digest }: Conflict) {
    return controlEvidence(control, source, rule, digest);
  }

  return uniqueConflicts(conflicts).map(explain);
}

/** Name the controls that an entry can change. The rules know nothing about any other name. */
function changedControls(name: string): readonly Control[] {
  return compiledEntries.get(name) ?? startupControls;
}

/** List the controls that anything beside the compiled file can change. */
function extraControls(settings: string): readonly Control[] {
  // A relative path can name another directory for the service than for Tessera.
  if (!isAbsolute(settings)) {
    return startupControls;
  }

  try {
    return readdirSync(settings).flatMap(changedControls);
  } catch {
    // An unlisted directory can hold any entry. The error can name the path, so it stays here.
    return startupControls;
  }
}

/** Require the approved bytes, because the other rules judge no address, model or agent text. */
function exactEvidence(control: Control, settingsDigest: string, digest?: string): ControlEvidence {
  const rule = digest === settingsDigest ? "Matched" : "Differs";

  return controlEvidence(control, "settings", rule, digest);
}

/**
 * Read the compiled settings that the route approves.
 * @param route Approved route with the digest of the compiled file.
 * @returns The decoded settings, or undefined unless the file has exactly the approved bytes. A
 * route without a service has no such file.
 */
export function approvedDocument({ service, settingsDigest }: RestrictedRoute): unknown {
  if (!service) {
    return undefined;
  }

  const file = readSettings(join(service.settings, compiledName));

  return file?.digest === settingsDigest ? file.document : undefined;
}

/**
 * Identify the compiled file in a settings directory.
 * @param settings Absolute settings directory.
 * @returns Lowercase SHA-256 hex of its bytes, or undefined when the file is missing or unreadable.
 */
export function compiledDigest(settings: string):
  /** The digest of the present bytes. */
  | string
  /** No bytes were read. */
  | undefined {
  return readSettings(join(settings, compiledName))?.digest;
}

/** Judge the compiled settings and whatever else lies in their directory. */
function compiledEvidence(route: RestrictedRoute, settings: string): ControlEvidence[] {
  const file = readSettings(join(settings, compiledName));

  const digest = file?.digest;

  /** Compare the bytes for a control whose settings break no rule. */
  function judgeBytes(control: StartupControl) {
    return exactEvidence(control, route.settingsDigest, digest);
  }

  const evidence = judgeDocument(route, file?.document, judgeBytes, digest);

  // No optional control excuses a file that nobody approved. Such a file gives no matched item, so
  // the mark reaches only failures.
  const isApproved = digest === route.settingsDigest;

  return [
    ...(isApproved ? evidence : mandatoryItems(evidence)),
    ...conflictEvidence(extraControls(settings).map(presenceConflict), "settings", "Unapproved"),
  ];
}

/**
 * Describe the start that a service must have had to serve a checkout.
 * @param route Approved route with the settings digest and the variable names.
 * @param service Process and places that the route names.
 * @param directory Checkout that the service would open. It can lead through links.
 * @returns The expected record, or undefined when the checkout has no real path.
 */
function expectedRecord(
  { settingsDigest, variables = [] }: RestrictedRoute,
  { pid, settings, data, home }: NonNullable<RestrictedRoute["service"]>,
  directory: string,
):
  /** The record that a start for this checkout has written. */
  | StartRecord
  /** The checkout is missing or cannot be reached. */
  | undefined {
  const checkout = realPath(directory);

  if (checkout === undefined) {
    return undefined;
  }

  return startRecord({
    pid,
    checkout,
    settings,
    data,
    home,
    settingsDigest,
    variables,
  });
}

/**
 * Require the record of the start that the route names. Without it, the data directory can belong
 * to another service, whose accounts and settings say nothing about this one. The digest in the
 * record also shows a service that started before the approved settings were written. The checkout
 * in it shows a service whose places were kept apart from another project only.
 */
function recordEvidence(
  route: RestrictedRoute,
  service: NonNullable<RestrictedRoute["service"]>,
  directory: string,
): ControlEvidence[] {
  const record = readPlaceSettings(service.data, startRecordName);

  const expected = expectedRecord(route, service, directory);

  // An unresolved checkout proves nothing, even if the record spells the same path.
  const isRecorded = expected !== undefined && isDeepStrictEqual(record?.document, expected);

  return isRecorded ? [] : mandatoryItems(startupEvidence("service", "Differs"));
}

/** Find at least one row. The caller supplies a fixed table with an optional condition. */
function hasRow(database: DatabaseSync, rows: string) {
  return database.prepare(`SELECT 1 FROM ${rows} LIMIT 1`).all().length > 0;
}

/** An organization is saved. OpenCode loads its settings when a project opens. */
function hasOrganization(database: DatabaseSync) {
  return hasRow(database, "kv WHERE key GLOB 'wellknown:*'");
}

/** A login to OpenCode Console is saved. OpenCode loads its settings when a project opens. */
function hasConsoleLogin(database: DatabaseSync) {
  return hasRow(database, "credential WHERE integration_id = 'opencode'");
}

/** An account of OpenCode Console is saved, which can select settings in the same way. */
function hasAccount(database: DatabaseSync) {
  /** The table has any row. */
  function isFilled(table: string) {
    return hasRow(database, table);
  }

  return ["account", "account_state", "control_account"].some(isFilled);
}

/** The database names at least one source of settings. */
function hasSource(database: DatabaseSync) {
  return hasOrganization(database) || hasConsoleLogin(database) || hasAccount(database);
}

/** The database answers every question and names no source of settings. */
function isWithoutSources(path: string) {
  try {
    const database = new DatabaseSync(path, {
      readOnly: true,
    });

    try {
      return !hasSource(database);
    } finally {
      database.close();
    }
  } catch {
    // The error can name the path, so only the fact of the failure leaves this function.
    return false;
  }
}

/** A file of old logins exists. OpenCode imports it into a new database. */
function hasOldLogins(directory: string) {
  return mayExist(join(directory, "auth.json"));
}

/**
 * Prove no startup control while an account can add settings to the service.
 * OpenCode loads settings from an organization or OpenCode Console when a project opens, so its
 * data directory must prove their absence before that.
 */
function accountEvidence(data: string): ControlEvidence[] {
  const directory = join(data, "opencode");

  // A relative path can name another directory for the service than for Tessera.
  const isProven =
    isAbsolute(data) &&
    !hasOldLogins(directory) &&
    isWithoutSources(join(directory, "opencode.db"));

  return isProven ? [] : startupEvidence("account", "Unprovable");
}

/**
 * Resolve every link in a path without repeating the path in an error.
 * @param path Path of an entry that may be missing.
 * @returns The real path, or undefined when it cannot be resolved.
 */
export function realPath(path: string):
  /** The path without any link. */
  | string
  /** The entry is missing or cannot be reached. */
  | undefined {
  try {
    // The native call also spells each name as the disk does, so one place has only one path.
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}

/**
 * List the directories that contain a path.
 * @param path Absolute path.
 * @returns Its parent directories, from the nearest one to the root.
 */
export function directoriesAbove(path: string): string[] {
  const parent = dirname(path);

  return parent === path ? [] : [parent, ...directoriesAbove(parent)];
}

/** Locate the settings of the checkout or of one directory above it. */
function directoryFolders(directory: string): Folder[] {
  return [
    {
      root: directory,
      path: "",
      layout: checkoutLayout,
    },
    {
      root: directory,
      path: ".opencode",
      layout: openCodeLayout,
    },
    {
      root: directory,
      path: ".claude",
      layout: claudeLayout,
    },
  ];
}

/** Locate the personal settings in a home directory. */
function personalPlace(home: string): Place {
  return {
    source: "personal",
    folders: [
      {
        root: home,
        path: join(".config", "opencode"),
        layout: openCodeLayout,
      },
      {
        root: home,
        path: ".opencode",
        layout: openCodeLayout,
      },
      {
        root: home,
        path: ".claude",
        layout: claudeLayout,
      },
    ],
  };
}

/**
 * Match the content of a `HEAD` that names a branch or a commit. Git knows only a lower-case
 * `ref:`.
 */
const headPattern = /^(?:ref: refs\/\S+|[0-9a-fA-F]{40}|[0-9a-fA-F]{64})\n?$/;

/** The directory has every entry that Git requires of a repository. */
function hasRepositoryEntries(path: string) {
  /** The entry can be reached. */
  function isPresent(name: string) {
    return realPath(join(path, name)) !== undefined;
  }

  return ["HEAD", "objects", "refs"].every(isPresent);
}

/** The directory holds what makes it a repository. An unreadable `HEAD` throws. */
function isRepository(path: string) {
  return (
    hasRepositoryEntries(path) &&
    headPattern.test(readRegularFile(join(path, "HEAD")).toString("utf8"))
  );
}

/** The directory has a `.git` file, or a `.git` directory that is a repository. */
function isRepositoryRoot(directory: string) {
  const path = join(directory, ".git");

  try {
    return !statSync(path).isDirectory() || isRepository(path);
  } catch {
    // The error can name the path, so only the fact of the failure leaves this function.
    return false;
  }
}

/**
 * Require the checkout to be the root of its own repository. OpenCode resolves relative paths from
 * that root, so below it a service would read another directory than the one that Tessera judged.
 * OpenCode 2.5.1 passes over a `.git` directory that is no repository and takes the parent one.
 * A linked worktree has a `.git` file, which counts like the directory of a main checkout.
 */
function repositoryEvidence(directory: string): ControlEvidence[] {
  return isRepositoryRoot(directory)
    ? []
    : mandatoryItems(startupEvidence("worktree", "Unprovable"));
}

/** Locate the settings above the real checkout and in it. */
function checkoutPlaces(directory: string): Place[] {
  const checkout = realPath(directory) ?? resolve(directory);

  return [
    {
      source: "ancestor",
      folders: directoriesAbove(checkout).flatMap(directoryFolders),
    },
    {
      source: "worktree",
      folders: directoryFolders(checkout),
    },
  ];
}

/** Explain the conflicts of several places with the same rule, in the given order. */
function placeEvidence(places: readonly Place[], rule: Rule): ControlEvidence[] {
  /** Explain the conflicts of one place. */
  function explainPlace({ source, folders }: Place) {
    return conflictEvidence(folders.flatMap(folderConflicts), source, rule);
  }

  return places.flatMap(explainPlace);
}

/**
 * List the places where OpenCode looks for the settings of a machine.
 * @param platform Platform of the machine. Any other than macOS and Windows counts as Linux.
 * @param user Name of the user with managed preferences. Only macOS uses it.
 * @param windowsDirectory Absolute path of the Windows directory. Only Windows uses its drive.
 * @returns Absolute paths: the directory, then the preferences of the user, then the shared ones.
 */
export function systemSettings(
  platform: NodeJS.Platform,
  user: string,
  windowsDirectory: string,
): readonly string[] {
  if (platform === "darwin") {
    return [
      "/Library/Application Support/opencode",
      `/Library/Managed Preferences/${user}/ai.opencode.managed.plist`,
      "/Library/Managed Preferences/ai.opencode.managed.plist",
    ];
  }

  if (platform === "win32") {
    const { root } = win32.parse(windowsDirectory);

    return [win32.join(root, "ProgramData", "opencode")];
  }

  return ["/etc/opencode"];
}

/** Locate the settings of this machine from its platform, user and environment. */
function currentSystemSettings() {
  const { platform, env } = process;

  // Only macOS needs the name, and the lookup throws for a process without an account entry.
  const user = platform === "darwin" ? userInfo().username : "";

  return systemSettings(platform, user, env.SystemRoot ?? "C:\\Windows");
}

/**
 * Prove no startup control while the machine has settings of its own.
 * The presence alone counts, whatever the entry holds. These settings belong to the administrator,
 * OpenCode has no switch for them, and the managed preferences are a binary file.
 */
function systemEvidence(paths: readonly string[]): ControlEvidence[] {
  return paths.some(mayExist) ? startupEvidence("system", "Unprovable") : [];
}

/**
 * Judge the controls that must hold before a project opens. Reads files and contacts nothing.
 * @param route Approved route.
 * @param directory Checkout that the service would open. A link to it counts as the same checkout.
 * The service of the route must have been started for exactly this one.
 * @param pid Process that answers at the address of the service.
 * @param system Absolute paths of the machine settings. Omit them to use those of this machine.
 * @returns Evidence from the compiled settings, the record of the start and the data directory, or
 * from a service that Tessera did not start, then from the machine, then from the repository of the
 * checkout and the places around it.
 */
export function activationEvidence(
  route: RestrictedRoute,
  directory: string,
  pid: number,
  system: readonly string[] = currentSystemSettings(),
): ControlEvidence[] {
  const { service } = route;

  const places = checkoutPlaces(directory);

  // Another process reads its own settings, so whatever it finds near the checkout counts.
  if (service?.pid !== pid) {
    return [
      ...mandatoryForService(route, startupEvidence("service", "Unprovable")),
      ...systemEvidence(system),
      ...repositoryEvidence(directory),
      ...placeEvidence(places, "Unapproved"),
    ];
  }

  return [
    ...compiledEvidence(route, service.settings),
    ...recordEvidence(route, service, directory),
    ...accountEvidence(service.data),
    // A dedicated service loads these too, so they block instead of counting as isolated.
    ...systemEvidence(system),
    ...repositoryEvidence(directory),
    ...placeEvidence([personalPlace(service.home), ...places], "Isolated"),
  ];
}
