import { lstatSync, realpathSync, type Stats } from "node:fs";
import { join } from "node:path";

/** The only specialist roles a controller can bind to a lead. */
type Specialist =
  /** Read-only contract review before an implementation. */
  | "tessera-architect"
  /** Read-only issue decomposition. */
  | "tessera-planner"
  /** Writer for assigned regression tests only. */
  | "tessera-tester"
  /** Writer for assigned production files only. */
  | "tessera-implementer";

/** Limit a handoff to the four supported specialist roles. */
function specialist(role: unknown): role is Specialist {
  return (
    role === "tessera-architect" ||
    role === "tessera-planner" ||
    role === "tessera-tester" ||
    role === "tessera-implementer"
  );
}

/** Narrow external records before reading any field.
 * @param value Untrusted packet, receipt or service response.
 * @returns Whether the value is a non-null, non-array object. Its fields remain unvalidated.
 */
export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Forbid directories, hidden segments, wildcard syntax and credential or tool settings. */
function permittedFile(path: unknown): path is string {
  return (
    typeof path === "string" &&
    /^(?:[a-zA-Z0-9_-][a-zA-Z0-9._-]*\/)*(?:[a-zA-Z0-9_-][a-zA-Z0-9._-]*\.(?:ts|mjs|md|json|sql|yaml)|bun\.lock)$/u.test(
      path,
    ) &&
    !/(?:^|\/)node_modules\/|\.env|credentials\.json|opencode\.json/iu.test(path)
  );
}

/** Restrict session overrides to files the selected role can already edit. */
function writable(role: Specialist, path: string) {
  if (role === "tessera-tester") {
    return path.endsWith(".test.ts") && !/^docs\/tasks\//iu.test(path);
  }

  return (
    role === "tessera-implementer" &&
    path.toLowerCase() !== "scripts/parallel-check.ts" &&
    /\.(?:ts|mjs|md|json|sql)$/u.test(path) &&
    !/(?:\.test\.ts|AGENTS\.md)$|^docs\/(?:tasks\/|PLAN\.md$|reports\.json$)/iu.test(path)
  );
}

/** Return whether a file exists, rejecting linked or invalid path segments. */
function verifyPath(cwd: string, path: string) {
  let current = cwd;

  for (const part of path.split("/")) {
    current = join(current, part);
    const info = lstatSync(current, {
      throwIfNoEntry: false,
    });

    if (!info) {
      return false;
    }

    if (realpathSync(current) !== current) {
      throw Error("Linked assignment path");
    }

    if (current === join(cwd, path)) {
      if (!singleFile(info)) {
        throw Error("Expected an unaliased file");
      }
    } else if (!info.isDirectory()) {
      throw Error("Expected a directory");
    }
  }

  return true;
}

/** A hard link can update another checkout without changing the path. */
function singleFile(info: Stats) {
  return info.isFile() && info.nlink === 1;
}

/** Validate literal grants even when revoking access after a deletion. */
function fileList(value: unknown, writer?: Specialist) {
  if (!Array.isArray(value)) {
    throw Error("Expected a file list");
  }

  const paths: string[] = [];

  for (const path of value) {
    if (!permittedFile(path)) {
      throw Error("Invalid assignment path");
    }

    if (writer) {
      if (!writable(writer, path)) {
        throw Error("Forbidden specialist edit");
      }
    }

    paths.push(path);
  }

  return paths;
}

/** Strip the common prefix from a validated project profile.
 * @param role Full Tessera agent name.
 * @returns Role used in human-readable turn titles and diagnostics.
 */
export function roleName(role: string) {
  return role.slice("tessera-".length);
}

/** Keep child titles unique and recognizable within the issue. */
function validTurn(turn: unknown, role: Specialist): turn is string {
  return (
    typeof turn === "string" &&
    /^[a-z]+-[1-9]\d*$/u.test(turn) &&
    turn.startsWith(roleName(role) + "-")
  );
}

/** Decode the private, digest-bound authorization for one specialist. */
export function grants(packet: unknown) {
  if (!record(packet)) {
    throw Error("Invalid grant manifest");
  }

  const { role, turn } = packet;
  if (!specialist(role)) {
    throw Error("Invalid specialist");
  }

  if (!validTurn(turn, role)) {
    throw Error("Invalid turn identifier");
  }

  const read = fileList(packet.read);
  const edit = fileList(packet.edit, role);

  return {
    role,
    turn,
    read,
    edit,
  };
}

/** Only dispatch depends on current inputs. A legitimate edit may remove them. */
export function verifyFiles(cwd: string, grant: ReturnType<typeof grants>) {
  for (const path of grant.read) {
    if (!verifyPath(cwd, path)) {
      throw Error("Missing assigned input");
    }
  }

  for (const path of grant.edit) {
    verifyPath(cwd, path);
  }
}

/** A session override is applied after the agent profile in OpenCode 2.6.7. */
type Rule = {
  /** Tool name or the default wildcard. */
  action: string;
  /** Worktree-relative path, role or default wildcard. */
  resource: string;
  /** Decision when this is the last matching override. */
  effect: "allow" | "deny";
};

/** Start and end a turn with no tools. */
export const disabled: Rule[] = [
  {
    action: "*",
    resource: "*",
    effect: "deny",
  },
];

/** Explicit allowances follow the blanket deny. */
function allow(action: string, resource: string): Rule {
  return {
    action,
    resource,
    effect: "allow",
  };
}

/** Both sessions resolve these exact paths relative to their verified worktree. */
export function permissions(grant: ReturnType<typeof grants>) {
  const reads = [
    ...disabled,
    allow("read", "AGENTS.md"),
    allow("read", ".opencode/handbook.md"),
    allow("read", ".agents/skills/tessera-*/SKILL.md"),
    allow("read", ".agents/skills/tessera-*/references/*.md"),
  ];

  for (const path of new Set([...grant.read, ...grant.edit])) {
    reads.push(allow("read", path));
  }

  const child = [...reads];

  for (const path of grant.edit) {
    child.push(allow("edit", path));
  }

  return {
    lead: [...reads, allow("subagent", grant.role)],
    child,
  };
}

/** Build the route used for architecture and implementation. */
function opus() {
  return {
    id: "opus",
    providerID: "claude-agent",
    variant: "xhigh",
  };
}

/** Build the route used for lead coordination, planning and tests. */
function sonnet() {
  return {
    id: "sonnet",
    providerID: "claude-agent",
    variant: "high",
  };
}

/** These two specialist profiles require the higher reasoning tier. */
function requiresOpus(role: string) {
  return role === "tessera-architect" || role === "tessera-implementer";
}

/** Select the checked-in model before native dispatch. */
export function model(role: string) {
  if (requiresOpus(role)) {
    return opus();
  }

  return sonnet();
}
