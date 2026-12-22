import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Schema as S } from "effect";
import { launchArguments } from "../launch.ts";
import { fingerprint, type ReadProfile, scopeId } from "./read-profile.ts";
import type { Scenario } from "./service-fixture.ts";

const peer = fileURLToPath(new URL("./source-fixture.ts", import.meta.url));

/** Supply a request object listing tools with named functions. */
const tools = S.Struct({
  /** Supply an array of tools, each describing a named function. */
  tools: S.Array(
    S.Struct({
      /** Supply an object containing the tool's function name. */
      function: S.Struct({
        /** Identify the action exposed to the fixture model. */
        name: S.String,
      }),
    }),
  ),
});

const reader = "YouTrack_get_issue";

/** Pin the expected issue tool contract independently of the mock server's advertisement. */
const definition = {
  /** Identify the reader using OpenCode's server-qualified tool name. */
  name: reader,
  /** Include the synthetic tool description in the contract fingerprint. */
  description: "get_issue synthetic",
  /** Describe the issue request as a JSON Schema object. */
  inputSchema: {
    /** Accept an object as the tool input. */
    type: "object",
    /** Describe each selector carried by the call. */
    properties: {
      /** Identify the issue within the bound project. */
      key: {
        /** Keep the issue key textual. */
        type: "string",
      },
      /** Bind the call to the account-specific access digest. */
      scope: {
        /** Represent the scope digest as text. */
        type: "string",
      },
    },
    /** Reject a call missing either selector. */
    required: ["key", "scope"],
  },
};

/** Profiles use identical selectors and server names across accounts. */
export function profile(account = "alice", key = "T-1"): ReadProfile {
  return {
    alias: "issues",
    server: "YouTrack",
    tool: "get_issue",
    access: {
      instance: "issues",
      account,
      project: "T",
      revision: "v1",
    },
    contract: fingerprint(definition),
    query: {
      key,
    },
  };
}

/** Initialize a Git repository and return a function for creating detached worktrees. */
function checkout(home: string, directory: string, project: string) {
  /** Run Git silently in the checkout directory and throw on failure. */
  function git(...args: string[]) {
    execFileSync("git", args, {
      cwd: directory,
      env: {
        HOME: home,
        PATH: process.env.PATH,
      },
      stdio: "ignore",
    });
  }

  mkdirSync(directory, {
    recursive: true,
  });

  git("init", "-q");

  writeFileSync(join(directory, ".gitignore"), "opencode.jsonc\n.worktrees\n");

  writeFileSync(join(directory, "name"), project);

  git("add", ".gitignore", "name");

  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "init");

  /** A detached worktree must not inherit the parent's local OpenCode configuration. */
  function expectWorktreeConfig(present: boolean, expected: boolean) {
    assert.equal(present, expected);
  }

  /** Create a detached worktree and return its path, failing if opencode.jsonc exists there. */
  function worktree(name: string) {
    const tree = join(directory, ".worktrees", name);

    git("worktree", "add", "--detach", tree);

    expectWorktreeConfig(existsSync(join(tree, "opencode.jsonc")), false);

    return tree;
  }

  return worktree;
}

/** Describe a native permission matching every resource for a single action. */
function nativePermission(action: string, effect: string) {
  return {
    action,
    resource: "*",
    effect,
  };
}

/** Choose ordered overrides; the case variants exercise native action matching. */
function nativeOverrides(mode: string) {
  if (mode === "case-only allow") {
    return [
      nativePermission("YouTrack_*", "deny"),
      nativePermission("youtrack_get_issue", "allow"),
    ];
  }

  if (mode === "denied") {
    return [nativePermission("YouTrack_*", "deny")];
  }

  if (mode === "case-folded deny") {
    return [nativePermission("youtrack_*", "deny")];
  }

  return [];
}

/** Reserve the reader's automatic authorization for a human decision. */
function approvalRule() {
  return {
    action: "experimental.tool.auto",
    resource: `${reader}:*`,
    effect: "deny",
  };
}

/** Apply the mode's overrides after the default permission, preserving native rule order. */
function nativePolicy(mode: string) {
  const permissions = [nativePermission("*", "allow"), ...nativeOverrides(mode)];

  const policies = mode === "manual" ? [approvalRule()] : [];

  return {
    permissions,
    policies,
  };
}

/** Write mode-specific YouTrack server settings, replacing any supplied MCP configuration. */
function configure(
  directory: string,
  credential: string,
  audit: string,
  mode: string,
  defaults: object = {},
) {
  const command = [process.execPath, ...launchArguments, peer, credential, audit, mode];

  const YouTrack = {
    type: "local",
    command,
    disabled: mode === "offline",
    codemode: mode === "code",
  };

  writeFileSync(
    join(directory, "opencode.jsonc"),
    JSON.stringify({
      ...defaults,
      mcp: {
        servers: {
          YouTrack,
        },
      },
    }),
  );
}

/** Two disposable repositories, an inherited profile and ignored worktree overrides. */
export function scenario(mode = "native") {
  let home = "";
  let tree = "";
  let other = "";
  let next: ReturnType<Scenario["respond"]>;

  const offered: string[][] = [];

  const visible: string[][] = [];

  /** Return the audit log path under the scenario's home directory. */
  const log = () => join(home, "audit");

  /** Write the named account's fixture credential for the left worktree. */
  const account = (name: string) => writeFileSync(join(home, "left"), `fixture-${name}`);

  /** Prepare two repositories, credentials, and server configurations, then return the left worktree path. */
  function setup(root: string, directory: string, model: object) {
    home = root;

    const worktree = checkout(home, directory, "one");

    const left = worktree("left");

    tree = worktree("right");

    other = join(home, "peer");

    checkout(home, other, "two");

    const global = join(home, "config", "opencode");

    mkdirSync(global, {
      recursive: true,
    });

    writeFileSync(log(), "");

    writeFileSync(join(home, "right"), "fixture-bob");

    account("alice");

    configure(global, join(home, "right"), log(), "native", {
      ...model,
      ...nativePolicy(mode),
    });

    configure(left, join(home, "left"), log(), mode);

    configure(other, join(home, "right"), log(), "code");

    return left;
  }

  /** Check for credential leakage without printing the private request body on failure. */
  function expectCredentialExposure(observed: boolean, expected: boolean) {
    assert.equal(observed, expected);
  }

  /** Reject fixture credentials, record tools and private markers, then consume any pending call. */
  function respond(body: string) {
    const exposesAccount = /fixture-(alice|bob)/u.test(body);

    expectCredentialExposure(exposesAccount, false);

    const input = S.decodeUnknownSync(tools)(JSON.parse(body));

    /** Return the function name from one offered tool. */
    function offeredFunctionName(tool: NonNullable<typeof input.tools>[number]) {
      return tool.function.name;
    }

    /** Preserve the tool names seen by the model. */
    function offeredFunctions() {
      return input.tools.map(offeredFunctionName);
    }

    offered.push(offeredFunctions());

    visible.push(body.match(/private-\w+/gu) ?? []);

    const call = next;

    next = undefined;

    return call;
  }

  /** Replace the pending tool call with the supplied name and JSON-encoded arguments. */
  function invoke(name: string, input: object) {
    next = {
      name,
      arguments: JSON.stringify(input),
    };
  }

  /** Queue an issue read using the profile query and scope, applying overrides last. */
  function request(read: ReadProfile, overrides: object = {}) {
    invoke(reader, {
      ...read.query,
      scope: scopeId(read.access),
      ...overrides,
    });
  }

  /** Return parsed calls from nonempty audit lines, failing on invalid JSON. */
  function calls() {
    /** Parse one audit line as JSON, throwing on invalid input. */
    function parseAuditEntry(line: string): unknown {
      return JSON.parse(line);
    }

    /** Skip the empty line after the last audit entry. */
    function hasAuditEntry(line: string) {
      return Boolean(line);
    }

    return readFileSync(log(), "utf8").split("\n").filter(hasAuditEntry).map(parseAuditEntry);
  }

  return {
    setup,
    respond,
    request,
    invoke,
    account,
    calls,
    offered,
    visible,

    /** Return the right worktree's path or an empty string before setup. */
    tree: () => tree,

    /** Return the second repository's path or an empty string before setup. */
    other: () => other,
  };
}
