import { spawnSync } from "node:child_process";
import { basename, delimiter } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { disabled, model, record, roleName } from "./lead-permissions.ts";

/** Decode metadata without copying provider output into errors or logs.
 * @param text UTF-8 CLI output or file contents.
 * @returns Parsed data for validation at the boundary.
 */
export function metadata(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw Error("Invalid parallel delivery metadata");
  }
}

/** Bun links `node` to itself in a directory with this prefix while it runs a package script. */
function isBunLink(directory: string) {
  return basename(directory).startsWith("bun-node-");
}

/** Tools that OpenCode starts in a worktree must not run on Bun, which would read its settings. */
function openCodeEnvironment(): NodeJS.ProcessEnv {
  /** Keep every directory that the developer chose. */
  function isChosen(directory: string) {
    return !isBunLink(directory);
  }

  return {
    ...process.env,
    PATH: (process.env.PATH ?? "").split(delimiter).filter(isChosen).join(delimiter),
    // Bun names the same link here, and a tool may start Node.js through it.
    NODE: undefined,
    npm_node_execpath: undefined,
  };
}

/** Discard raw diagnostics, which may contain unrelated sessions or private settings. */
function inspect(args: string[], cwd = process.cwd()) {
  const lookup = spawnSync("opencode", args, {
    cwd,
    env: openCodeEnvironment(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
  });

  if (lookup.status !== 0) {
    throw Error("OpenCode request failed; reconcile before retry");
  }

  return lookup.stdout;
}

/** OpenCode acknowledges moves and permission updates without a JSON body. */
function emptyReply(method: string, path: string) {
  return method === "PATCH" || path.endsWith("/move");
}

/** Never send a prompt: both dispatch edges belong to the native subagent tool. */
function request(method: string, path: string, body?: unknown) {
  const args = ["api", method, `/api/session${path}`];

  if (body) {
    args.push("--data", JSON.stringify(body));
  }

  const text = inspect(args);
  if (emptyReply(method, path)) {
    return;
  }

  const result = metadata(text);
  if (!record(result)) {
    throw Error("Invalid OpenCode reply");
  }

  return result.data;
}

/** A blanket deny supersedes earlier defaults. Later exceptions could reopen the role. */
function lockedLead(rules: unknown) {
  if (!Array.isArray(rules)) {
    return false;
  }

  let locked = false;
  for (const rule of rules) {
    if (!record(rule)) {
      return false;
    }

    if (rule.effect !== "deny") {
      locked = false;
    } else if (blanket(rule)) {
      locked = true;
    }
  }

  return locked;
}

/** Match a default rule, independent of narrower resource denials. */
function blanket(rule: Record<string, unknown>) {
  return rule.action === "*" && rule.resource === "*";
}

/** Find the exact profile with the dormant lead's fail-closed defaults. */
function hasProfile(agents: unknown[], name: string, prompt: string) {
  /** Match the worktree instructions and the configured route. */
  function matches(agent: unknown) {
    return (
      record(agent) &&
      agent.name === name &&
      agent.mode === "subagent" &&
      isDeepStrictEqual(agent.model, model(name)) &&
      typeof agent.system === "string" &&
      agent.system.trim() === prompt &&
      (name !== "tessera-lead" || lockedLead(agent.permissions))
    );
  }

  return agents.some(matches);
}

/** Fail closed if a provider, prompt or primary-only override replaced a subagent. */
export function verifyProfiles(cwd: string, profiles: ReadonlyMap<string, string>) {
  const agents = metadata(inspect(["debug", "agents"], cwd));
  if (!Array.isArray(agents)) {
    throw Error("Invalid agent list");
  }

  for (const [name, prompt] of profiles) {
    if (!hasProfile(agents, name, prompt)) {
      throw Error(`Invalid effective ${roleName(name)}`);
    }
  }
}

/** Only an unarchived, local controller can own a nested handoff. */
function located(value: unknown, root: string): value is Record<string, unknown> {
  return (
    record(value) &&
    record(value.location) &&
    value.location.directory === root &&
    value.location.machine === undefined &&
    value.location.workspaceID === undefined &&
    (!record(value.time) || value.time.archived === undefined)
  );
}

/** A lead accidentally created without an ID inherits the controller's session rules. */
function noInheritedGrants(rules: unknown) {
  return rules === undefined || exactCount(rules, 0);
}

/** Guard every operation against an accidental server or checkout change. */
export function verifyController(root: string, id: string) {
  const parent = request("GET", `/${id}`);

  /** Reject subagents and other top-level profiles. */
  function ownsCheckout(parent: unknown): parent is Record<string, unknown> {
    return (
      located(parent, root) &&
      parent.id === id &&
      parent.parentID === undefined &&
      parent.agent === "tessera-orchestrator"
    );
  }

  if (!ownsCheckout(parent)) {
    throw Error("Unverified controller");
  }

  return parent;
}

/** Require no session overrides for dispatch; the owner can still revoke after drift. */
export function verifyDispatcher(parent: Record<string, unknown>) {
  if (!noInheritedGrants(parent.permissions)) {
    throw Error("Unverified controller");
  }
}

/** Persisted relationship, role and grants expected on the OpenCode service. */
export type Child = {
  /** Reserved OpenCode ID passed to the native subagent tool. */
  id: string;
  /** Controller for a lead, or lead for a specialist. */
  parentID: string;
  /** Project profile registered for this stage. */
  agent: string;
  /** Issue or attempt name visible in the session tree. */
  title: string;
  /** Exact ordered overrides for the current phase. */
  permissions: typeof disabled;
};

/** Only mutate a recorded ID at its verified location under its original parent. */
function ownedSession(
  value: unknown,
  child: Child,
  directory: string,
): value is Record<string, unknown> {
  return located(value, directory) && value.id === child.id && value.parentID === child.parentID;
}

/** Check the response against the expected identity even after a successful create. */
function matchesChild(value: unknown, child: Child, directory: string) {
  return (
    ownedSession(value, child, directory) &&
    value.agent === child.agent &&
    value.title === child.title &&
    isDeepStrictEqual(value.model, model(child.agent)) &&
    isDeepStrictEqual(value.permissions, child.permissions)
  );
}

/** The service must confirm inactivity before a binding or grant can change. */
function activity() {
  const active = request("GET", "/active");
  if (!record(active)) {
    throw Error("Unknown OpenCode activity");
  }

  return active;
}

/** Read one session only after confirming the service reports it idle. */
function readIdle(id: string) {
  if (Object.hasOwn(activity(), id)) {
    throw Error("Busy subagent");
  }

  return request("GET", `/${id}`);
}

/** Reject a busy or foreign session independently of its mutable role and grants. */
function readOwned(directory: string, child: Child) {
  const current = readIdle(child.id);
  if (!ownedSession(current, child, directory)) {
    throw Error("Unverified subagent binding");
  }

  return current;
}

/** A previous release may have revoked just one session before losing the response. */
function expectedBeforeClose(value: unknown, child: Child, directory: string) {
  return matchesChild(value, child, directory) || matchesChild(value, inactive(child), directory);
}

/** Read back both sessions before trusting either permission update. */
function verifyRevocation(directory: string, lead: Child, child: Child) {
  const finalLead = readOwned(directory, lead);
  const finalChild = readOwned(directory, child);

  /** A denial alone cannot establish that the original roles and models survived. */
  function bothRevoked() {
    return matchesChild(finalLead, lead, directory) && matchesChild(finalChild, child, directory);
  }

  if (!bothRevoked()) {
    throw Error("Unverified subagent binding");
  }
}

/** Deny both idle, owned sessions even if their grants or profile have drifted.
 * @param directory Verified worktree shared only by this pair.
 * @param lead Session that can delegate to the specialist.
 * @param child Specialist recorded for the reserved turn.
 * @param recordDrift Persist the need for an audit before overwriting unexpected grants.
 * @throws If ownership, recording, revocation or either binding cannot be verified.
 */
export function revokePair(directory: string, lead: Child, child: Child, recordDrift: () => void) {
  const priorLead = readOwned(directory, lead);
  const priorChild = readOwned(directory, child);

  /** Either session can already be denied after an interrupted release. */
  function expectedPair() {
    return (
      expectedBeforeClose(priorLead, lead, directory) &&
      expectedBeforeClose(priorChild, child, directory)
    );
  }

  const intact = expectedPair();

  // A retry can only see the denial if we lose a reply after the first PATCH.
  if (!intact) {
    recordDrift();
  }

  const closedLead = inactive(lead);
  const closedChild = inactive(child);
  configure(closedLead);
  configure(closedChild);

  verifyRevocation(directory, closedLead, closedChild);

  if (!intact) {
    throw Error("Unverified subagent binding");
  }
}

/** Copy a session binding with every tool denied. */
export function inactive(session: Child): Child {
  return {
    ...session,
    permissions: disabled,
  };
}

/** Verify that every expected session is idle and still has its exact binding and grants. */
export function verifyIdle(directory: string, children: readonly Child[]) {
  for (const child of children) {
    if (!matchesChild(readIdle(child.id), child, directory)) {
      throw Error("Unverified subagent binding");
    }
  }
}

/** Reject both unexpected children and incomplete service responses. */
function exactCount(values: unknown, count: number): values is unknown[] {
  return Array.isArray(values) && values.length === count;
}

/** Request one extra result to detect unrecorded children without truncating the expected set. */
function descendants(id: string, count: number) {
  const values = request("GET", `?parentID=${id}&limit=${count + 1}`);

  if (!exactCount(values, count)) {
    throw Error("Unexpected subagent family");
  }

  return values;
}

/** Child identity after validating membership in this lead's history. */
type Member = Record<string, unknown> & {
  /** Recorded ID of a direct specialist. */
  id: string;
};

/** All earlier specialists must still be idle and revoked when a lead changes turns. */
export function verifyFamily(
  directory: string,
  lead: Child,
  expected: Set<string>,
  current?: Child,
) {
  const children = descendants(lead.id, expected.size);
  const active = activity();

  /** A sibling with the same title or worktree must never satisfy a recorded ID. */
  function belongs(value: unknown): value is Member {
    return (
      located(value, directory) &&
      value.parentID === lead.id &&
      typeof value.id === "string" &&
      expected.has(value.id)
    );
  }

  for (const child of children) {
    if (!belongs(child)) {
      throw Error("Unexpected subagent family");
    }

    if (Object.hasOwn(active, child.id)) {
      throw Error("Busy subagent");
    }

    const grants = child.id === current?.id ? current.permissions : disabled;
    if (!isDeepStrictEqual(child.permissions, grants)) {
      throw Error("Unexpected specialist permissions");
    }

    expected.delete(child.id);
  }

  if (current) {
    descendants(current.id, 0);
  }
}

/** OpenCode returns an existing ID unchanged. The caller must validate that result. */
function register(child: Child) {
  return request("POST", "", {
    ...child,
    model: model(child.agent),
  });
}

/** Create a dormant specialist under its verified parent, including during reconciliation. */
export function registerSpecialist(child: Child, directory: string) {
  const created = register(child);
  if (!matchesChild(created, child, directory)) {
    throw Error("Unexpected OpenCode registration");
  }
}

/** Register a new dormant lead at the controller root and move it to its checkout. */
export function placeLead(lead: Child, directory: string) {
  moveLead(register(lead), lead, directory);
}

/** Resume a dormant lead in place if its first move already took effect. */
export function recoverLead(lead: Child, directory: string) {
  const created = register(lead);
  if (matchesChild(created, lead, directory)) {
    verifyIdle(directory, [lead]);
    return;
  }

  moveLead(created, lead, directory);
}

/** Move only a dormant lead at the controller root with no existing specialists. */
function moveLead(created: unknown, lead: Child, directory: string) {
  const root = process.cwd();

  if (!matchesChild(created, lead, root)) {
    throw Error("Unexpected OpenCode registration");
  }

  verifyIdle(root, [lead]);
  descendants(lead.id, 0);

  request("POST", `/${lead.id}/move`, {
    directory,
  });

  // An accepted move may still be queued. No specialist may inherit the old directory.
  verifyIdle(directory, [lead]);
}

/** Change only the verified child's permission overlay. Always read it back. */
export function configure(child: Child) {
  request("PATCH", `/${child.id}`, {
    permissions: child.permissions,
  });
}
