import { basename, dirname, isAbsolute, join, relative, resolve, sep, type posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Schema as S } from "effect";
import { sha256 } from "../digest.ts";
import { hasNodeCode } from "../node-error.ts";
import {
  approvalRules,
  approvedInstructions,
  approvedServers,
  approvedSkills,
  brokenRule,
  controlEvidence,
  directoriesAbove,
  documentEvidence,
  realPath,
  settingAt,
  startupEvidence,
  type Approvals,
  type RestrictedRoute,
  type Rule,
  type Source,
} from "./opencode-settings.ts";
import { readRegularFile } from "./regular-file.ts";
import { Control, type ControlEvidence } from "./restrictions.ts";

/** Identify one model of one provider. */
type Model = {
  /** Name the model within its provider. */
  id: string;

  /** Name the provider. */
  providerID: string;
};

/** What the service reported for the opened project and, later, for the session. */
export type Observed = {
  /** List every loaded settings document and directory. */
  config: readonly {
    /** Tell what the entry is. */
    type:
      /** One settings file or a remote document. */
      | "document"
      /** One directory that the service searches. */
      | "directory";

    /** Give the absolute path. A remote document has none. */
    path?: string;

    /** Give the settings of a document as the service understood them. */
    info?: unknown;
  }[];

  /** Give the decoded approved settings. They are absent if the file differs from the approval. */
  approved?: unknown;

  /** List the active plugins. */
  plugins: readonly {
    /** Name the plugin, if it has a name. */
    id?: string;

    /** Describe the origin of its code. */
    source: {
      /** Name the kind of origin. OpenCode ships only `builtin`. */
      type: string;
    };
  }[];

  /** List the configured MCP servers. */
  servers: readonly {
    /** Name the server as the settings do. */
    name: string;

    /** Describe its connection. */
    status: {
      /** Name the state of the connection, for example `connected`. */
      status: string;
    };
  }[];

  /** List the native grants that answer a later ask by themselves. */
  saved: readonly {
    /** Name the granted action. */
    action: string;

    /** Name the granted resource or pattern. */
    resource: string;
  }[];

  /** List the skills that the service can load. */
  skills: readonly {
    /** Name the skill. */
    id: string;

    /** Give the skill body. */
    content: string;
  }[];

  /** Describe the effective agent, if the service knows it. */
  agent?: {
    /** Name the agent. */
    id: string;

    /** Give the model that the agent fixes, if any. */
    model?: Model;
  };

  /** Describe the session once it exists. */
  session?: {
    /** Name the agent of the session. */
    agent?: string;

    /** Give the model of the session. */
    model?: Model;

    /** Identify the parent of a child session. */
    parentID?: string;

    /** Describe the origin of a forked session. */
    fork?: unknown;

    /** List the session rules in their order. */
    permissions?: readonly {
      /** Name the action, or `*` for every action. */
      action: string;

      /** Name the resource, or `*` for every resource. */
      resource: string;

      /** Name the answer of the rule. */
      effect: string;
    }[];
  };

  /** Describe the context that the session sends to the model. */
  context?: {
    /** Tell where the context comes from. Only `live` describes the running session. */
    source: string;

    /** List the parts of the context. */
    parts: readonly {
      /** Name the role of the part, for example `tools`. */
      slot: string;

      /** Name the native origin of the part. */
      wire: string;

      /** Name the part. It is the path of an instruction. */
      title: string;

      /** Give the content of the part. */
      text?: string;
    }[];
  };
};

/** One loaded settings document or directory. */
type ConfigEntry = Observed["config"][number];

/** One part of the context of the session. */
type ContextPart = NonNullable<Observed["context"]>["parts"][number];

/** One rule that a restricted session starts with. */
type SessionRule = {
  /** Name the action, or `*` for every action. */
  action: string;

  /** Cover every resource, because each single read is judged later. */
  resource: string;

  /** Choose the native answer. */
  effect:
    /** Refuse without a question. */
    | "deny"
    /** Wait for the answer of Tessera. */
    | "ask";
};

/** One native request that waits for an answer. */
type ReadRequest = {
  /** Name the action that the service asks about. */
  action: string;

  /** List the resources of the action. */
  resources: readonly string[];

  /** Give native details of the request. */
  metadata?: {
    /** Hold one detail of any shape. */
    readonly [key: string]: unknown;
  };

  /** Describe who asks. */
  source?: {
    /** Name the kind of the asking part. */
    type: string;
  };
};

/**
 * Build the session rules of a restricted stage.
 * @param route Approved route.
 * @returns Everything denied, then one ask for each approved tool in the given order.
 */
export function sessionPermissions(route: RestrictedRoute): SessionRule[] {
  /** Ask before each use of one approved tool. */
  function askFor(tool: string): SessionRule {
    return {
      action: tool,
      resource: "*",
      effect: "ask",
    };
  }

  return [
    {
      action: "*",
      resource: "*",
      effect: "deny",
    },
    ...route.tools.map(askFor),
  ];
}

/** Explain one control with each of the given rules. */
function explain(control: Control, source: Source, rules: readonly Rule[]) {
  /** Explain the control with one rule. */
  function explainRule(rule: Rule) {
    return controlEvidence(control, source, rule);
  }

  return rules.map(explainRule);
}

/** Borrow the path rules of one platform from `node:path`. */
type PathStyle = Pick<
  typeof posix,
  /** Recognize a path that starts at a root or a drive. */
  | "isAbsolute"
  /** Lead from one path to another. */
  | "relative"
  /** Separate the segments of a path. */
  | "sep"
>;

/** Follow the path rules of this platform. */
const platformStyle: PathStyle = {
  isAbsolute,
  relative,
  sep,
};

/**
 * Tell whether a path is a directory itself or lies below it. Compares the text only.
 * @param directory Absolute path of the directory.
 * @param path Absolute path to judge.
 * @param style Path rules to follow. Omit them to use those of this platform.
 * @returns False also for a path on another drive.
 */
export function isWithin(
  directory: string,
  path: string,
  style: PathStyle = platformStyle,
): boolean {
  const way = style.relative(directory, path);

  // No relative path leads to another drive, so the answer is absolute there.
  return !style.isAbsolute(way) && way.split(style.sep)[0] !== "..";
}

/** The entry is the compiled directory or lies in it. */
function isCompiled({ service }: RestrictedRoute, { path }: ConfigEntry) {
  return service !== undefined && path !== undefined && isWithin(service.settings, path);
}

/** Find the directory that an entry applies to. Settings in `.opencode` apply to its parent. */
function holdingDirectory(path: string) {
  const parent = dirname(path);

  return basename(parent) === ".opencode" ? dirname(parent) : parent;
}

/** Name the kind of place that holds an entry outside the compiled directory. */
function entrySource(directory: string, { path }: ConfigEntry): Source {
  if (path === undefined) {
    return "service";
  }

  if (isWithin(directory, path)) {
    return "worktree";
  }

  return isWithin(holdingDirectory(path), directory) ? "ancestor" : "personal";
}

/** The evidence names a problem instead of a match. */
function isProblem({ verdict }: ControlEvidence) {
  return verdict !== "allow";
}

/** The service has loaded exactly the approved settings. Without approved ones nothing matches. */
function isApprovedDocument(document: unknown, approved: unknown) {
  return approved !== undefined && isDeepStrictEqual(document, approved);
}

/** Name the problems of one compiled document as the service has loaded it. */
function documentProblems(
  route: RestrictedRoute,
  document: unknown,
  approved: unknown,
): ControlEvidence[] {
  // The default may shorten a session, so only an explicit false proves the control.
  const compacts = settingAt(document, "compaction", "auto") !== false;

  return [
    ...documentEvidence(route, document).filter(isProblem),
    // The other rules judge no address, model or agent text.
    ...(isApprovedDocument(document, approved) ? [] : startupEvidence("settings", "Differs")),
    ...explain("compaction", "settings", brokenRule(compacts, "Unprovable")),
  ];
}

/** Name the problems of every loaded settings entry. */
function settingsProblems(
  route: RestrictedRoute,
  directory: string,
  { config, approved }: Observed,
): ControlEvidence[] {
  /** The entry holds the compiled settings. */
  function isCompiledDocument(entry: ConfigEntry) {
    return entry.type === "document" && isCompiled(route, entry);
  }

  /** Refuse a foreign entry and judge the content of a compiled document. */
  function judgeEntry(entry: ConfigEntry): ControlEvidence[] {
    if (!isCompiled(route, entry)) {
      return startupEvidence(entrySource(directory, entry), "Unapproved");
    }

    return isCompiledDocument(entry) ? documentProblems(route, entry.info, approved) : [];
  }

  /** Report each control that only a compiled document can prove. */
  function missingDocument() {
    return [
      ...startupEvidence("settings", "Missing"),
      ...explain("compaction", "settings", ["Missing"]),
    ];
  }

  return [
    ...(config.some(isCompiledDocument) ? [] : missingDocument()),
    ...config.flatMap(judgeEntry),
  ];
}

/** Refuse each plugin that OpenCode does not ship. */
function pluginProblems({ plugins }: Observed) {
  /** Judge one plugin by the origin of its code. */
  function judgePlugin({ source }: Observed["plugins"][number]) {
    return brokenRule(source.type !== "builtin", "Unapproved");
  }

  return explain("plugins", "connections", plugins.flatMap(judgePlugin));
}

/** Refuse each unnamed server and require a connection to each approved one. */
function serverProblems(route: RestrictedRoute, { servers }: Observed) {
  const approved = approvedServers(route);

  /** Refuse an unnamed server even if its connection failed, because it can be tried again. */
  function judgeServer({ name, status }: Observed["servers"][number]) {
    return brokenRule(!approved.has(name) && status.status !== "disabled", "Unapproved");
  }

  /** Require one approved server to be usable. */
  function requireServer(name: string) {
    /** This is the server, and it answers. */
    function isConnected(server: Observed["servers"][number]) {
      return server.name === name && server.status.status === "connected";
    }

    return brokenRule(!servers.some(isConnected), "Missing");
  }

  return explain("mcp", "connections", [
    ...servers.flatMap(judgeServer),
    ...[...approved.keys()].flatMap(requireServer),
  ]);
}

/** Refuse each saved grant, because it answers an ask in place of Tessera. */
function grantProblems({ saved }: Observed) {
  /** Refuse one grant whatever it covers. */
  function refuseGrant(): Rule {
    return "Unapproved";
  }

  return explain("grants", "grants", saved.map(refuseGrant));
}

/** Compare an agent with the approved one. An answer without a name proves nothing. */
function agentRules(approved: string, observed?: string): Rule[] {
  return observed === undefined ? ["Missing"] : brokenRule(observed !== approved, "Differs");
}

/** Require the approved agent from the service and from the session. */
function agentProblems(route: RestrictedRoute, { agent, session }: Observed) {
  return [
    ...explain("agent", "agent", agentRules(route.agent, agent?.id)),
    ...explain("agent", "session", agentRules(route.agent, session?.agent)),
  ];
}

/** Compare a model with the approved one. An answer without a model proves nothing. */
function modelRules(approved: Model, observed?: Model): Rule[] {
  if (!observed) {
    return ["Missing"];
  }

  const differs = observed.id !== approved.id || observed.providerID !== approved.providerID;

  return brokenRule(differs, "Differs");
}

/** Require the approved model from the session and from an agent that fixes one. */
function modelProblems(model: Model, { agent, session }: Observed) {
  // An agent without its own model runs with the one of the session.
  const fixed = agent?.model ?? model;

  return [
    ...explain("model", "agent", modelRules(model, fixed)),
    ...explain("model", "session", modelRules(model, session?.model)),
  ];
}

/** The service states a value. It can write an absent one as null. */
function isStated(value: unknown) {
  return value !== undefined && value !== null;
}

/** The session belongs to another session or copies one. */
function isDerived({ parentID, fork }: NonNullable<Observed["session"]>) {
  return isStated(parentID) || isStated(fork);
}

/** Require a session of its own with exactly the rules of the route. */
function sessionProblems(route: RestrictedRoute, { session }: Observed) {
  if (!session) {
    return [
      ...explain("tools", "session", ["Missing"]),
      ...explain("children", "session", ["Missing"]),
    ];
  }

  const differs = !isDeepStrictEqual(session.permissions, sessionPermissions(route));

  return [
    ...explain("tools", "session", brokenRule(differs, "Differs")),
    ...explain("children", "session", brokenRule(isDerived(session), "Unapproved")),
  ];
}

/** Decode JSON, returning undefined for malformed text. */
function decodeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Read the name of one offered tool. The list holds either names or whole definitions. */
function toolNames(entry: unknown): string[] {
  const name = typeof entry === "string" ? entry : settingAt(entry, "name");

  return typeof name === "string" ? [name] : [];
}

/** Read the name of every tool that has one. */
function listedNames(entries: readonly unknown[]) {
  return entries.flatMap(toolNames);
}

/** Read the tool names from the text of a context part. */
function statedTools(text: string):
  /** The names of all tools. */
  | string[]
  /** The text does not name every tool. */
  | undefined {
  const entries = decodeJson(text);

  if (!Array.isArray(entries)) {
    return undefined;
  }

  const names = listedNames(entries);

  // An entry without a name could be any tool.
  return names.length === entries.length ? names : undefined;
}

/** The part lists the offered tools. */
function isToolPart({ slot }: ContextPart) {
  return slot === "tools";
}

/** Select the lists of offered tools. A context normally has one. */
function toolParts(parts: readonly ContextPart[]) {
  return parts.filter(isToolPart);
}

/** List the tools that the live session offers. */
function offeredTools({ context }: Observed):
  /** The names of all tools. */
  | string[]
  /** No live context states them. */
  | undefined {
  if (context?.source !== "live") {
    return undefined;
  }

  const parts = toolParts(context.parts);

  // Two lists could contradict each other.
  const text = parts.length === 1 ? parts[0]?.text : undefined;

  return text === undefined ? undefined : statedTools(text);
}

/** Refuse each of these tools that the route does not approve. */
function unapprovedRules({ tools }: RestrictedRoute, offered: readonly string[]) {
  /** Judge one offered tool. */
  function judgeTool(name: string) {
    return brokenRule(!tools.includes(name), "Unapproved");
  }

  return offered.flatMap(judgeTool);
}

/** Refuse each offered tool that starts a child, whether the route approves it or not. */
function childRules({ tools }: RestrictedRoute, children: readonly string[]) {
  /** Judge one offered tool that starts a child. */
  function judgeChildTool(name: string): Rule {
    // A child has its own agent and permissions, and nothing proves that they are not wider.
    // OpenCode bounds neither its time nor its cost nor its depth, so approval is not enough.
    return tools.includes(name) ? "Unprovable" : "Unapproved";
  }

  return children.map(judgeChildTool);
}

/** Require each approved tool among the offered ones. */
function absentToolRules({ tools }: RestrictedRoute, offered: readonly string[]) {
  /** Judge one approved tool. */
  function requireTool(name: string) {
    return brokenRule(!offered.includes(name), "Missing");
  }

  return tools.flatMap(requireTool);
}

/** Select the offered tools with one of these names. */
function offeredAmong(offered: readonly string[], names: readonly string[]) {
  /** The name belongs to the requested ones. */
  function isRequested(name: string) {
    return names.includes(name);
  }

  return offered.filter(isRequested);
}

/** Compare each listed skill with its approval and require each approved one. */
function skillRules(route: RestrictedRoute, skills: Observed["skills"]) {
  const approved = approvedSkills(route);

  /** Judge one listed skill by its body. */
  function judgeSkill({ id, content }: Observed["skills"][number]) {
    return approvalRules(approved, id, sha256(content));
  }

  /** Require one approved skill in the list. */
  function requireSkill(id: string) {
    /** The listed skill has the approved ID. */
    function hasId(skill: Observed["skills"][number]) {
      return skill.id === id;
    }

    return brokenRule(!skills.some(hasId), "Missing");
  }

  return [...skills.flatMap(judgeSkill), ...[...approved.keys()].flatMap(requireSkill)];
}

/** Name the problems of every control that depends on the offered tools. */
function offeredProblems(route: RestrictedRoute, observed: Observed): ControlEvidence[] {
  const offered = offeredTools(observed);

  if (!offered) {
    return [
      ...explain("tools", "context", ["Missing"]),
      ...explain("children", "context", ["Missing"]),
      ...explain("shell", "context", ["Missing"]),
      ...explain("skills", "context", ["Missing"]),
    ];
  }

  const children = offeredAmong(offered, ["subagent"]);

  const commands = offeredAmong(offered, ["shell", "execute"]);

  // No skill can load without this tool.
  const skills = offered.includes("skill") ? skillRules(route, observed.skills) : [];

  return [
    ...explain("tools", "context", unapprovedRules(route, offered)),
    ...explain("tools", "context", absentToolRules(route, offered)),
    ...explain("children", "context", childRules(route, children)),
    ...explain("shell", "context", unapprovedRules(route, commands)),
    ...explain("skills", "context", skills),
  ];
}

/** The part holds an instruction file that the service loads by itself. */
function isInstructionPart({ wire }: ContextPart) {
  return wire.includes("core/instructions") || wire.includes("core/cwd-instructions");
}

/** Compare each loaded instruction with its approval. */
function instructionProblems(
  route: RestrictedRoute,
  directory: string,
  { context }: Observed,
): ControlEvidence[] {
  if (context?.source !== "live") {
    return explain("instructions", "context", ["Missing"]);
  }

  const approved = approvedInstructions(route);

  /** Judge one instruction by its path in the checkout and its text. */
  function judgePart({ title, text }: ContextPart) {
    // The service can name the file by an absolute path.
    const path = relative(directory, resolve(directory, title));

    // An absent text gets no digest, so it never equals an approved one.
    return approvalRules(approved, path, text === undefined ? "" : sha256(text));
  }

  return explain(
    "instructions",
    "context",
    context.parts.filter(isInstructionPart).flatMap(judgePart),
  );
}

/** Name the source that proves each control when no source names a problem. */
const matchedSources: Readonly<Record<Control, Source>> = {
  agent: "agent",
  model: "session",
  tools: "context",
  children: "session",
  shell: "context",
  plugins: "connections",
  mcp: "connections",
  skills: "context",
  instructions: "context",
  hooks: "settings",
  grants: "grants",
  warming: "settings",
  compaction: "settings",
};

/** Select the problems of one control in their given order. */
function problemsOf(control: Control, problems: readonly ControlEvidence[]) {
  /** The problem concerns the requested control. */
  function concernsControl(problem: ControlEvidence) {
    return problem.control === control;
  }

  return problems.filter(concernsControl);
}

/**
 * Judge every control of the stage from the answers of the service. Pure: paths are compared as
 * given, so the caller supplies real paths.
 * @param route Approved route.
 * @param model Approved model.
 * @param directory Checkout that the service opened.
 * @param observed Answers of the service, and the approved settings to compare them with.
 * @returns For each control either all of its problems or one match, in the order of the controls.
 */
export function effectiveEvidence(
  route: RestrictedRoute,
  model: Model,
  directory: string,
  observed: Observed,
): ControlEvidence[] {
  const problems = [
    ...settingsProblems(route, directory, observed),
    ...pluginProblems(observed),
    ...serverProblems(route, observed),
    ...grantProblems(observed),
    ...agentProblems(route, observed),
    ...modelProblems(model, observed),
    ...sessionProblems(route, observed),
    ...offeredProblems(route, observed),
    ...instructionProblems(route, directory, observed),
  ];

  /** Report the problems of one control, or a match if there is none. */
  function judgeControl(control: Control) {
    const found = problemsOf(control, problems);

    return found.length > 0 ? found : explain(control, matchedSources[control], ["Matched"]);
  }

  return Control.literals.flatMap(judgeControl);
}

/** The request is a plain read by a tool that the route approves. */
function isApprovedRead({ tools }: RestrictedRoute, request: ReadRequest) {
  const { action, metadata, source } = request;

  return (
    action === "read" &&
    tools.includes(action) &&
    source?.type === "tool" &&
    metadata?.required === undefined
  );
}

/** Return the only resource of a request, unless it is a pattern. */
function singleResource(resources: readonly string[]):
  /** The path of one file or directory. */
  | string
  /** The request names no resource, several ones or a pattern. */
  | undefined {
  const resource = resources.length === 1 ? resources[0] : undefined;

  return resource?.includes("*") ? undefined : resource;
}

/** The name belongs to Git or can hold secrets. */
function isProtectedName(segment: string) {
  // macOS opens the same file for a name in any letter case.
  const name = segment.toLowerCase();

  if (name === ".env.example") {
    return false;
  }

  return [".git", ".env", ".envrc"].includes(name) || name.startsWith(".env.");
}

/** At least one segment of the path is protected. */
function hasProtectedName(path: string) {
  return path.split(sep).some(isProtectedName);
}

/** The path has no entry, or a file in place of a directory. */
function isAbsent(error: unknown) {
  return hasNodeCode(error, "ENOENT") || hasNodeCode(error, "ENOTDIR");
}

/** Describe one path to a requested entry. */
type Entry = {
  /** Give the absolute path of the checkout. */
  readonly checkout: string;

  /** Give the absolute path of the entry in this checkout. */
  readonly path: string;
};

/** A read of the path adds only approved instructions to the session. */
function loadsApprovedInstructions(route: RestrictedRoute, { checkout, path }: Entry) {
  const approved = approvedInstructions(route);

  /** A read does not load the instructions at the root of the checkout. */
  function isBelowRoot(directory: string) {
    return directory !== checkout && isWithin(checkout, directory);
  }

  /** The directory has no instructions, or the route approves their present content. */
  function hasApprovedContent(directory: string) {
    const file = join(directory, "AGENTS.md");

    try {
      const digest = sha256(readRegularFile(file));

      return approvalRules(approved, relative(checkout, file), digest).length === 0;
    } catch (error) {
      // An unreadable file can still reach the model through the service.
      return isAbsent(error);
    }
  }

  // The path itself counts, because a read can also list a directory.
  return [path, ...directoriesAbove(path)].filter(isBelowRoot).every(hasApprovedContent);
}

/** Find the requested place in the directory before any link counts. A path outside has none. */
function requestedEntry(directory: string, resource: string) {
  const checkout = resolve(directory);

  const path = resolve(checkout, resource);

  return isWithin(checkout, path)
    ? {
        checkout,
        path,
      }
    : undefined;
}

/** Resolve every link and return the entry only if it exists inside the real checkout. */
function resolveEntry(requested: Entry) {
  const checkout = realPath(requested.checkout);

  if (checkout === undefined) {
    return undefined;
  }

  const path = realPath(requested.path);

  if (path === undefined) {
    return undefined;
  }

  return isWithin(checkout, path)
    ? {
        checkout,
        path,
      }
    : undefined;
}

/** The entry has no protected name in the checkout and only approved instructions above it. */
function isPermittedEntry(route: RestrictedRoute, entry: Entry) {
  const { checkout, path } = entry;

  // A protected name above the checkout tells nothing about the entry.
  return !hasProtectedName(relative(checkout, path)) && loadsApprovedInstructions(route, entry);
}

/** The resource is an existing, unprotected entry of the checkout with approved instructions. */
function isReadable(route: RestrictedRoute, directory: string, resource: string) {
  const requested = requestedEntry(directory, resource);

  if (!requested) {
    return false;
  }

  const real = resolveEntry(requested);

  if (!real) {
    return false;
  }

  // The service asks with the name of a link only, so the name and its target both count.
  return isPermittedEntry(route, requested) && isPermittedEntry(route, real);
}

/**
 * Answer one waiting native request. Reads the file system to resolve links.
 * @param route Approved route.
 * @param directory Checkout that the service opened.
 * @param request Native request as the service reports it.
 * @returns `once` for a plain read of one permitted entry, otherwise `reject`.
 */
export function decideRead(
  route: RestrictedRoute,
  directory: string,
  request: ReadRequest,
):
  /** Permit only this request. */
  | "once"
  /** Refuse this request. */
  | "reject" {
  if (!isApprovedRead(route, request)) {
    return "reject";
  }

  const resource = singleResource(request.resources);

  if (resource === undefined) {
    return "reject";
  }

  return isReadable(route, directory, resource) ? "once" : "reject";
}

/** Recognize a completed read in the history. No other completed call can be permitted. */
const completedRead = S.Struct({
  /** Only a tool call has this type. */
  type: S.Literal("tool"),

  /** Name the tool. */
  name: S.Literal("read"),

  /** Describe the progress of the call. */
  state: S.Struct({
    /** The call has had its effect. */
    status: S.Literal("completed"),

    /** Hold the arguments of the call. */
    input: S.Struct({
      /** Give the path as the model wrote it. */
      path: S.String,
    }),
  }),
});

/** Tell whether a part of a message has the form of a completed read. */
const isCompletedRead = S.is(completedRead);

/** Build the request with which a tool asks for the place of a path in the directory. */
function placeRequest(directory: string, path: string): ReadRequest {
  return {
    action: "read",
    // The service asks with a relative path, but the model can also write an absolute one.
    resources: [relative(directory, resolve(directory, path))],
    source: {
      type: "tool",
    },
  };
}

/**
 * Judge a finished session by its tool calls. Another client can answer a waiting request, so only
 * the history shows what had an effect. Reads the file system to resolve links.
 * @param route Approved route.
 * @param directory Checkout that the service opened.
 * @param messages Session messages of any shape.
 * @returns True if every call failed or was a read that the route permits now.
 */
export function hasPermittedCalls(
  route: RestrictedRoute,
  directory: string,
  messages: readonly unknown[],
): boolean {
  /** The part is no tool call, or the call had no effect, or it was a permitted read. */
  function isPermittedPart(part: unknown) {
    if (settingAt(part, "type") !== "tool") {
      return true;
    }

    if (settingAt(part, "state", "status") === "error") {
      return true;
    }

    // An unfinished call or one in another form can still have had an effect.
    if (!isCompletedRead(part)) {
      return false;
    }

    return decideRead(route, directory, placeRequest(directory, part.state.input.path)) === "once";
  }

  /** The message is no reply of the model, or each of its parts is permitted. */
  function isPermittedMessage(message: unknown) {
    if (settingAt(message, "type") !== "assistant") {
      return true;
    }

    const parts = settingAt(message, "content");

    return Array.isArray(parts) && parts.every(isPermittedPart);
  }

  return messages.every(isPermittedMessage);
}

/** Recognize a message with which the service shows instructions. Any client can add one. */
const instructionMessage = S.Struct({
  /** Neither a prompt nor a reply has this type. */
  type: S.Literal("synthetic"),

  /** Give the path and the content of each file. */
  text: S.String,

  /** Hold the native details of the message. */
  metadata: S.Struct({
    /** Describe the shown files. */
    instruction: S.Struct({
      /** List the absolute paths in the order of the text. */
      paths: S.NonEmptyArray(S.String),
    }),
  }),
});

/** Tell whether a message has the form of shown instructions. */
const isInstructionMessage = S.is(instructionMessage);

/** Find the approved digest of each instruction by its absolute path in the checkout. */
function instructionDigests(route: RestrictedRoute, directory: string): Approvals {
  /** Locate one instruction, unless its path leaves the checkout. */
  function locate([name, digest]: readonly [string, string]): [string, string][] {
    const path = join(directory, name);

    return isWithin(directory, path) ? [[path, digest]] : [];
  }

  return new Map([...approvedInstructions(route)].flatMap(locate));
}

/** Build the line that the service writes before the content of a file. */
function instructionHeading(path: string) {
  return `Instructions from: ${path}\n`;
}

/** Find the end of a content, which is the heading of the next file or the end of the text. */
function contentEnd(text: string, start: number, next?: string) {
  return next === undefined ? text.length : text.indexOf(`\n\n${instructionHeading(next)}`, start);
}

/** The text consists of exactly the approved content of these files, in this order. */
function showsApprovedContent(text: string, paths: readonly string[], approved: Approvals) {
  let offset = 0;

  for (const [index, path] of paths.entries()) {
    const heading = instructionHeading(path);

    const start = offset + heading.length;

    const end = contentEnd(text, start, paths[index + 1]);

    if (!text.startsWith(heading, offset)) {
      return false;
    }

    // A missing heading of the next file gives -1.
    if (end < start) {
      return false;
    }

    // A content can itself end with blank lines, so only its digest proves the cut.
    if (approved.get(path) !== sha256(text.slice(start, end))) {
      return false;
    }

    offset = end + "\n\n".length;
  }

  return true;
}

/** List the files that a message shows, or nothing unless it shows only approved content. */
function approvedPaths(message: unknown, approved: Approvals): readonly string[] {
  if (!isInstructionMessage(message)) {
    return [];
  }

  const { paths } = message.metadata.instruction;

  return showsApprovedContent(message.text, paths, approved) ? paths : [];
}

/** At least one file repeats within the list or was shown before. */
function repeatsFile(paths: readonly string[], shown: ReadonlySet<string>) {
  /** An earlier message has shown the file. */
  function wasShown(path: string) {
    return shown.has(path);
  }

  return new Set(paths).size !== paths.length || paths.some(wasShown);
}

/**
 * Drop the messages with which the service shows the instructions beside a read file.
 * It never reads the disk: the content of each part must have the approved digest.
 * @param route Approval with the digest of each instruction.
 * @param directory Real path of the leased checkout.
 * @param messages Session messages in observation order.
 * @returns The messages without those that show approved instructions for the first time.
 */
export function withoutLoadedInstructions(
  route: RestrictedRoute,
  directory: string,
  messages: readonly unknown[],
): readonly unknown[] {
  const approved = instructionDigests(route, directory);

  const shown = new Set<string>();

  const others: unknown[] = [];

  for (const message of messages) {
    const paths = approvedPaths(message, approved);

    if (paths.length === 0) {
      others.push(message);

      continue;
    }

    // The service shows each file once, so a repeat is the work of another client.
    if (repeatsFile(paths, shown)) {
      others.push(message);

      continue;
    }

    for (const path of paths) {
      shown.add(path);
    }
  }

  return others;
}
