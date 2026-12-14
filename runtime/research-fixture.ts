import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Schema as S } from "effect";
import { fingerprint, type ReadProfile, scopeId } from "./read-profile.ts";
import type { Scenario } from "./service-fixture.ts";

const peer = fileURLToPath(new URL("./source-fixture.ts", import.meta.url));
const tools = S.Struct({ tools: S.Array(S.Struct({ function: S.Struct({ name: S.String }) })) });
const reader = "YouTrack_get_issue";
const definition = {
  name: reader,
  description: "get_issue synthetic",
  inputSchema: {
    type: "object",
    properties: { key: { type: "string" }, scope: { type: "string" } },
    required: ["key", "scope"],
  },
};

/** Profiles use identical selectors and server names across accounts. */
export function profile(account = "alice", key = "T-1"): ReadProfile {
  return {
    alias: "issues",
    server: "YouTrack",
    tool: "get_issue",
    access: { instance: "issues", account, project: "T", revision: "v1" },
    contract: fingerprint(definition),
    query: { key },
  };
}

function checkout(home: string, directory: string, project: string) {
  function git(...args: string[]) {
    execFileSync("git", args, {
      cwd: directory,
      env: { HOME: home, PATH: process.env.PATH },
      stdio: "ignore",
    });
  }

  mkdirSync(directory, { recursive: true });
  git("init", "-q");
  writeFileSync(join(directory, ".gitignore"), "opencode.jsonc\n.worktrees\n");
  writeFileSync(join(directory, "name"), project);
  git("add", ".gitignore", "name");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "init");

  function worktree(name: string) {
    const tree = join(directory, ".worktrees", name);

    git("worktree", "add", "--detach", tree);
    assert(!existsSync(join(tree, "opencode.jsonc")));

    return tree;
  }

  return worktree;
}

function nativePolicy(mode: string) {
  const permissions = [{ action: "*", resource: "*", effect: "allow" }];

  if (mode === "denied" || mode === "case-only allow")
    permissions.push({ action: "YouTrack_*", resource: "*", effect: "deny" });

  if (mode === "case-only allow")
    permissions.push({ action: "youtrack_get_issue", resource: "*", effect: "allow" });

  if (mode === "case-folded deny")
    permissions.push({ action: "youtrack_*", resource: "*", effect: "deny" });

  const requireApproval = {
    action: "experimental.tool.auto",
    resource: `${reader}:*`,
    effect: "deny",
  };

  return { permissions, policies: mode === "manual" ? [requireApproval] : [] };
}

function configure(
  directory: string,
  credential: string,
  audit: string,
  mode: string,
  defaults: object = {},
) {
  const command = [process.execPath, peer, credential, audit, mode];
  const YouTrack = {
    type: "local",
    command,
    disabled: mode === "offline",
    codemode: mode === "code",
  };

  writeFileSync(
    join(directory, "opencode.jsonc"),
    JSON.stringify({ ...defaults, mcp: { servers: { YouTrack } } }),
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
  const log = () => join(home, "audit");
  const account = (name: string) => writeFileSync(join(home, "left"), `fixture-${name}`);

  function setup(root: string, directory: string, model: object) {
    home = root;
    const worktree = checkout(home, directory, "one");
    const left = worktree("left");
    tree = worktree("right");
    other = join(home, "peer");
    checkout(home, other, "two");

    const global = join(home, "config", "opencode");
    mkdirSync(global, { recursive: true });
    writeFileSync(log(), "");
    writeFileSync(join(home, "right"), "fixture-bob");
    account("alice");

    configure(global, join(home, "right"), log(), "native", { ...model, ...nativePolicy(mode) });
    configure(left, join(home, "left"), log(), mode);
    configure(other, join(home, "right"), log(), "code");

    return left;
  }

  function respond(body: string) {
    assert(!/fixture-(alice|bob)/u.test(body));
    const input = S.decodeUnknownSync(tools)(JSON.parse(body));

    offered.push(input.tools.map((tool) => tool.function.name));
    visible.push(body.match(/private-\w+/gu) ?? []);

    const call = next;
    next = undefined;

    return call;
  }

  function invoke(name: string, input: object) {
    next = { name, arguments: JSON.stringify(input) };
  }

  function request(read: ReadProfile, overrides: object = {}) {
    invoke(reader, { ...read.query, scope: scopeId(read.access), ...overrides });
  }

  function calls() {
    return readFileSync(log(), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line): unknown => JSON.parse(line));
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
    tree: () => tree,
    other: () => other,
  };
}
