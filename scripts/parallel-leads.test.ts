import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { sha256 } from "../digest.ts";

/** An unbound lead must never delegate from the controller checkout. */
function expectNativeRoles(controller: string, lead: string) {
  expect(controller).toContain('{ action: "subagent", resource: "tessera-lead", effect: allow }');
  expect(lead).toContain("mode: subagent");
  expect(lead).toContain('{ action: "*", resource: "*", effect: deny }');
  expect(lead).not.toContain("effect: allow");
}

/** Check the actual checked-in grants independently of the fake CLI. */
function nativeRoles() {
  const agents = new URL("../.opencode/agents/", import.meta.url);

  expectNativeRoles(
    readFileSync(new URL("tessera-orchestrator.md", agents), "utf8")
      .split("\n---\n")[0]
      ?.split('resource: "tessera-delivery"')[0] ?? "",
    readFileSync(new URL("tessera-lead.md", agents), "utf8"),
  );
}

test("the controller delegates to a subagent lead without standing grants", nativeRoles);

// Each scenario creates multiple real Git checkouts and starts isolated CLI processes.
const worktreeTimeout = {
  timeout: 30_000,
};

/** Exercise the CLI and real detached worktrees with only the provider process replaced. */
function fixture(cleanup: (release: () => void) => void, withProfile = true) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tessera leads ")));

  /** Delete only this fixture, including its private worktrees. */
  function release() {
    rmSync(root, {
      recursive: true,
      force: true,
    });
  }

  cleanup(release);

  /** Use a local identity and avoid the developer's signing and hook settings. */
  function git(...args: string[]) {
    return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd: root,
      encoding: "utf8",
      env: {
        HOME: root,
        PATH: "/usr/bin:/bin",
        GIT_CONFIG_NOSYSTEM: "1",
        // `worktree add` needs one too. Without it Git asks DNS for a host name, up to 5 seconds.
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.org",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.org",
      },
    }).trim();
  }

  git("init", "-q");
  writeFileSync(join(root, ".gitignore"), ".handoff/\n.worktrees/\n");

  if (withProfile) {
    mkdirSync(join(root, ".opencode/agents"), {
      recursive: true,
    });

    for (const role of ["lead", "planner", "architect", "tester", "implementer"]) {
      writeFileSync(
        join(root, `.opencode/agents/tessera-${role}.md`),
        "---\nmode: subagent\n---\nLead",
      );
    }
  }

  mkdirSync(join(root, "scripts"));
  writeFileSync(join(root, "scripts/parallel-check.ts"), "// test checks");
  writeFileSync(
    join(root, "package.json"),
    '{"scripts":{"check:parallel":"bun scripts/parallel-check.ts"}}',
  );
  git("add", ".");
  git("commit", "-qm", "base", "--no-gpg-sign");

  const base = git("rev-parse", "HEAD");
  const bin = join(root, "bin");

  mkdirSync(bin);
  mkdirSync(join(root, ".handoff"));

  // This transport has no model or run endpoint. Every mutation is visible to the test.
  writeFileSync(
    join(bin, "opencode"),
    `#!/bin/sh
set -eu
case "$PATH" in *bun-node-*) exit 7 ;; esac
test -z "\${NODE-}\${npm_node_execpath-}"
exec "${process.execPath}" "$HOME/server.mjs" "$@"
`,
    {
      mode: 0o700,
    },
  );
  copyFileSync(new URL("./fixtures/lead-service.mjs", import.meta.url), join(root, "server.mjs"));

  const controller = "ses_controller";
  const statePath = join(root, "state.json");
  const initial = {
    ses_controller: {
      id: controller,
      agent: "tessera-orchestrator",
      title: "controller",
      location: {
        directory: root,
      },
    },
    active: {},
  };
  writeFileSync(statePath, JSON.stringify(initial));

  /** Inspect persisted server observations without reissuing commands. */
  function sessions(): Record<string, Session> {
    return JSON.parse(readFileSync(statePath, "utf8"));
  }

  /** Simulate a changed service observation between controller turns. */
  function alter(id: string, fields: Record<string, unknown>) {
    const current = sessions();
    writeFileSync(
      statePath,
      JSON.stringify({
        ...current,
        [id]: {
          ...current[id],
          ...fields,
        },
      }),
    );
  }

  /** Replace the grant manifest only after the previous writer stopped. */
  function packet(name: string, role = "implementer", edit = [name + ".ts"], read: string[] = []) {
    const cwd = join(root, ".worktrees", name);
    const bytes = JSON.stringify({
      turn: role + "-1",
      role: "tessera-" + role,
      edit,
      read,
    });

    writeFileSync(join(cwd, ".handoff/turn.json"), bytes);

    return {
      cwd,
      arg: `${name}:${base}:${sha256(bytes)}`,
      log: join(root, ".handoff", `${name}-${sha256(bytes)}`, "binding.json"),
    };
  }

  /** Prepare a unique packet under the named checkout. */
  function turn(name: string) {
    const cwd = join(root, ".worktrees", name);
    git("worktree", "add", "-q", "--detach", cwd, base);
    mkdirSync(join(cwd, ".handoff"));

    return packet(name);
  }

  /** Keep the process environment independent of any configured provider. */
  function run(action: string, ...args: string[]) {
    const script = fileURLToPath(new URL("./parallel-leads.ts", import.meta.url));

    // `bun run leads` puts this directory first and names it twice more. OpenCode must not inherit it.
    const link = join(root, "bun-node-501-9749a871a");

    let owner: string | undefined = controller;
    if (existsSync(join(root, "no-owner"))) {
      owner = undefined;
    }

    if (existsSync(join(root, "foreign-owner"))) {
      owner = "ses_other";
    }

    return spawnSync(process.execPath, [script, action, controller, ...args], {
      cwd: root,
      encoding: "utf8",
      env: {
        PATH: `${link}:${bin}:/usr/bin:/bin`,
        OPENCODE_SESSION_ID: owner,
        NODE: link,
        npm_node_execpath: link,
        HOME: root,
      },
      timeout: 15_000,
    });
  }

  return {
    api: turn("lead-api-1"),
    core: turn("lead-core-2"),
    run,
    root,
    turn,
    sessions,
    alter,
    packet,
  };
}

/** Captured results of an isolated launcher invocation. */
type RunResult = ReturnType<ReturnType<typeof fixture>["run"]>;

/** Only the fields checked by this local service fixture. */
type Session = {
  /** Exact service identity used for native dispatch. */
  id: string;
  /** Profile selected at registration. */
  agent: string;
  /** Original route restored by the owner after a native override. */
  model?: unknown;
  /** Direct caller for a nested session. */
  parentID: string;
  /** Visible lead or stage identifier. */
  title: string;
  /** Location reported by the service after any move. */
  location: {
    /** Canonical local checkout. */
    directory: string;
  };
  /** Session overrides in evaluation order. */
  permissions: Array<{
    /** Tool name or blanket rule. */
    action: string;
    /** Assigned path or role. */
    resource: string;
    /** Decision when this is the last matching rule. */
    effect: string;
  }>;
};

/** Locate a role by title without assuming server-generated identifiers. */
function byTitle(state: Record<string, Session>, title: string) {
  for (const session of Object.values(state)) {
    if (session.title === title) {
      return session;
    }
  }

  throw Error(`Missing session: ${title}`);
}

/** Evaluate these exact-file grants with OpenCode's ordered override semantics. */
function allowed(session: Session, action: string, resource: string) {
  let allow = false;

  /** This route generates literal paths and the blanket default deny. */
  function matches(rule: Session["permissions"][number]) {
    return (
      (rule.action === "*" || rule.action === action) &&
      (rule.resource === "*" || rule.resource === resource)
    );
  }

  for (const rule of session.permissions) {
    if (matches(rule)) {
      allow = rule.effect === "allow";
    }
  }

  return allow;
}

/** Require a successful process with no hidden transport errors. */
function expectSuccess(result: RunResult) {
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
}

/** Check the literal instruction rules, including both project skill patterns. */
function expectInstructions(session: Session) {
  for (const resource of [
    "AGENTS.md",
    ".opencode/handbook.md",
    ".agents/skills/tessera-*/SKILL.md",
    ".agents/skills/tessera-*/references/*.md",
  ]) {
    expect(allowed(session, "read", resource)).toBe(true);
    expect(allowed(session, "edit", resource)).toBe(false);
  }
}

/** Both sessions need the packet input independently of any edit permission. */
function expectReadOnlyInput(state: Record<string, Session>) {
  for (const title of ["lead-api-1", "api-1-tester-1"]) {
    const session = byTitle(state, title);
    expect(allowed(session, "read", "unassigned.ts")).toBe(false);
    expect(allowed(session, "read", "package.json")).toBe(true);
    expect(allowed(session, "edit", "package.json")).toBe(false);
  }
}

/** Prove the topology and both sides of the worktree boundary. */
function expectPair(state: Record<string, Session>, name: string, peer: string) {
  const lead = byTitle(state, name);
  const writer = byTitle(state, `${name.slice(5)}-implementer-1`);
  const own = `${name}.ts`;
  const other = `../${peer}/${peer}.ts`;

  expectInstructions(lead);
  expectInstructions(writer);
  expect(allowed(lead, "read", own)).toBe(true);

  expect(lead.agent).toBe("tessera-lead");
  expect(lead.parentID).toBe("ses_controller");
  expect(writer.agent).toBe("tessera-implementer");
  expect(writer.parentID).toBe(lead.id);
  expect(allowed(lead, "subagent", "tessera-implementer")).toBe(true);
  expect(allowed(lead, "subagent", "tessera-tester")).toBe(false);
  expect(allowed(lead, "edit", own)).toBe(false);
  expect(allowed(writer, "edit", own)).toBe(true);
  expect(allowed(writer, "read", own)).toBe(true);
  expect(allowed(writer, "edit", other)).toBe(false);
  expect(allowed(writer, "read", other)).toBe(false);
  expect(allowed(writer, "edit", "../../" + own)).toBe(false);
  expect(lead.location.directory).toBe(
    join(byTitle(state, "controller").location.directory, ".worktrees", name),
  );
  expect(writer.location.directory).toBe(lead.location.directory);
  expect(allowed(writer, "edit", "unassigned.ts")).toBe(false);
  expect(allowed(writer, "lean-ctx_ctx_read", "*")).toBe(false);
  expect(allowed(writer, "shell", "*")).toBe(false);
  expect(allowed(writer, "subagent", "tessera-implementer")).toBe(false);
}

/** Compare each dispatch record with the independent checkout and server observations. */
function expectDispatch(
  result: RunResult,
  state: Record<string, Session>,
  assignments: readonly string[],
) {
  /** The CLI prints one JSON record per line in argument order. */
  function decode(line: string): unknown {
    return JSON.parse(line);
  }

  /** Reconstruct the controller's handoff from the requested turn and actual parent links. */
  function expected(arg: string) {
    const [lead = "", base, digest] = arg.split(":");
    const writer = byTitle(state, lead.slice(5) + "-implementer-1");
    const parent = byTitle(state, lead);

    return {
      controller: parent.parentID,
      worktree: writer.location.directory,
      lead,
      leadID: writer.parentID,
      role: writer.agent,
      title: writer.title,
      childID: writer.id,
      base,
      digest,
      resumed: false,
    };
  }

  /** Parse the entire output to catch missing, reordered or duplicate records. */
  function records() {
    return result.stdout.trim().split("\n").map(decode);
  }

  /** Match the argument order independently of the launcher. */
  function expectedRecords() {
    return assignments.map(expected);
  }

  expect(records()).toEqual(expectedRecords());
}

/** Verify no duplicate pair was created during read-only recovery. */
function expectSamePairs(before: Record<string, Session>, after: Record<string, Session>) {
  expectSameState(after, before);
  expect(Object.keys(after)).toHaveLength(6);
}

test(
  "two leads own independent children under one controller across verification",
  worktreeTimeout,
  /** The controller sees both children only after complete registration. */
  function nested({ onTestFinished }) {
    const { api, core, run, sessions } = fixture(onTestFinished);
    const prepared = run("prepare", api.arg, core.arg);

    expectSuccess(prepared);
    const before = sessions();
    expectDispatch(prepared, before, [api.arg, core.arg]);
    expectPair(before, "lead-api-1", "lead-core-2");
    expectPair(before, "lead-core-2", "lead-api-1");

    const checked = run("verify", api.arg, core.arg);
    expectSuccess(checked);
    expectDispatch(checked, before, [api.arg, core.arg]);
    expectSamePairs(before, sessions());
  },
);

/** A denied batch must not issue even one partial child grant. */
function expectRefusal(result: RunResult, diagnostic: string, root: string, log: string) {
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(diagnostic);
  expect(result.stderr).not.toContain("PRIVATE METADATA");
  expect(Object.keys(JSON.parse(readFileSync(join(root, "state.json"), "utf8")))).toHaveLength(2);
  expect(existsSync(dirname(log))).toBe(false);
}

test(
  "a base without the lead profile cannot use an inherited agent",
  worktreeTimeout,
  /** Even a successful debug lookup cannot replace the checked-in role. */
  function missingProfile({ onTestFinished }) {
    const { api, core, root, run } = fixture(onTestFinished, false);
    const result = run("prepare", api.arg, core.arg);

    expectRefusal(result, "Missing parallel support", root, api.log);
  },
);

test(
  "an unavailable effective role prevents the entire round",
  worktreeTimeout,
  /** Profile discovery can fail independently of the files in Git. */
  function missingRole({ onTestFinished }) {
    const { api, core, root, run } = fixture(onTestFinished);

    writeFileSync(join(root, "primary"), "");
    const result = run("prepare", api.arg, core.arg);

    expectRefusal(result, "Invalid effective lead", root, api.log);
  },
);

test(
  "a moved checkout cannot impersonate the registered worktree",
  worktreeTimeout,
  /** HEAD and the shared Git directory still match after a filesystem rename. */
  function unregistered({ onTestFinished }) {
    const { api, core, run, root } = fixture(onTestFinished);

    renameSync(core.cwd, join(root, ".worktrees/lead-docs-2"));

    const rejected = run("prepare", api.arg, core.arg.replace("lead-core-2", "lead-docs-2"));

    expectRefusal(rejected, "registered worktree", root, api.log);
  },
);

test(
  "a copied Git pointer cannot bind two registered lead paths to one index",
  worktreeTimeout,
  /** Both worktrees remain listed and have the same base and Git common directory. */
  function copiedPointer({ onTestFinished }) {
    const { api, core, root, run } = fixture(onTestFinished);
    copyFileSync(join(api.cwd, ".git"), join(core.cwd, ".git"));

    const rejected = run("prepare", api.arg, core.arg);

    expectRefusal(rejected, "Mismatched worktree", root, api.log);
  },
);

test(
  "an output hard-linked to a sibling worktree cannot receive a grant",
  worktreeTimeout,
  /** A canonical path alone cannot establish that the inode belongs to this worktree. */
  function linkedOutput({ onTestFinished }) {
    const { api, core, root, run } = fixture(onTestFinished);
    const file = join(api.cwd, "lead-api-1.ts");
    writeFileSync(file, "original");
    linkSync(file, join(core.cwd, "lead-core-2.ts"));

    const rejected = run("prepare", api.arg, core.arg);

    expectRefusal(rejected, "Expected an unaliased file", root, api.log);
  },
);

test(
  "a stale packet, wrong base or ambiguous lead stops the entire turn before dispatch",
  worktreeTimeout,
  /** The valid first assignment must never start while its sibling is invalid. */
  function preflight({ onTestFinished }) {
    const { api, core, run, root } = fixture(onTestFinished);

    const stale = core.arg.replace(/:[a-f0-9]{40}:/u, `:${"0".repeat(40)}:`);

    expectRefusal(run("prepare", api.arg, api.arg), "Duplicate issue", root, api.log);
    expectRefusal(run("prepare", api.arg, stale), "detached worktree", root, api.log);
    expectRefusal(
      run("prepare", api.arg, `../${core.arg}`),
      "Expected lead-module-number",
      root,
      api.log,
    );

    writeFileSync(join(core.cwd, ".handoff/turn.json"), "changed");

    const rejected = run("prepare", api.arg, core.arg);

    expectRefusal(rejected, "Invalid turn packet", root, api.log);
  },
);

/** A failed request must not hand the controller an incomplete dispatch list. */
function expectStopped(result: RunResult, diagnostic: string) {
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain(diagnostic);
}

/** A dormant or revoked session must deny every action. */
function expectDenied(session: Session | undefined) {
  expect(session?.permissions).toEqual([
    {
      action: "*",
      resource: "*",
      effect: "deny",
    },
  ]);
}

/** No specialist may be created until the lead reaches its worktree. */
function expectNoGrants(state: Record<string, Session>, name: string) {
  expectDenied(byTitle(state, name));
  expect(Object.keys(state)).toHaveLength(3);
}

test(
  "a move acknowledgement without the assigned worktree cannot enable a lead or create its writer",
  worktreeTimeout,
  /** A queued move leaves the lead dormant until its location is confirmed. */
  function unchangedDirectory({ onTestFinished }) {
    const { api, root, run, sessions } = fixture(onTestFinished);
    writeFileSync(join(root, "ignore-move"), "");

    expectStopped(run("prepare", api.arg), "Unverified subagent binding");
    expectNoGrants(sessions(), "lead-api-1");
  },
);

/** Never change either grant while ownership of even one session is in doubt. */
function expectSameState(actual: Record<string, Session>, previous: Record<string, Session>) {
  expect(actual).toEqual(previous);
}

test(
  "a moved lead or specialist, foreign parent or running writer blocks handoff",
  worktreeTimeout,
  /** Check each live identity independently of the local receipt. */
  function moved({ onTestFinished }) {
    const { api, core, alter, run, sessions } = fixture(onTestFinished);
    expectSuccess(run("prepare", api.arg));
    const lead = byTitle(sessions(), "lead-api-1");
    const writer = byTitle(sessions(), "api-1-implementer-1");

    for (const id of [lead.id, writer.id]) {
      alter(id, {
        location: {
          directory: core.cwd,
        },
      });
      expectStopped(run("verify", api.arg), "Unverified subagent binding");

      const moved = sessions();
      expectStopped(run("release", api.arg), "Unverified subagent binding");
      expectSameState(sessions(), moved);

      alter(id, {
        location: {
          directory: api.cwd,
        },
      });
    }

    alter(writer.id, {
      parentID: "ses_elsewhere",
    });
    const foreign = sessions();
    expectStopped(run("release", api.arg), "Unverified subagent binding");
    expectSameState(sessions(), foreign);

    alter(writer.id, {
      parentID: lead.id,
    });
    alter("active", {
      [writer.id]: {
        type: "running",
      },
    });
    expectStopped(run("release", api.arg), "Busy subagent");
    expectPair(sessions(), "lead-api-1", "lead-core-2");
  },
);

/** A failed lock acquisition must leave the other controller's lock in place. */
function expectLocked(result: RunResult, lock: string, root: string, log: string) {
  expectRefusal(result, "EEXIST", root, log);
  expect(existsSync(lock)).toBe(true);
  expect(existsSync(join(root, ".handoff/active-leads/1"))).toBe(false);
}

test(
  "an existing controller lock prevents reservation and survives the refusal",
  worktreeTimeout,
  /** A concurrent caller cannot enter the critical section or remove its guard. */
  function concurrentController({ onTestFinished }) {
    const { api, root, run } = fixture(onTestFinished);
    const lock = join(root, ".handoff/leads.lock");
    mkdirSync(lock);

    const result = run("prepare", api.arg);

    expectLocked(result, lock, root, api.log);
  },
);

/** Neither an active issue nor a consumed attempt may remain for a fresh sibling. */
function expectUnreserved(root: string, log: string) {
  expect(existsSync(join(root, ".handoff/active-leads/1"))).toBe(false);
  expect(existsSync(dirname(log))).toBe(false);
}

test(
  "a consumed final turn leaves the first assignment untouched",
  worktreeTimeout,
  /** Validate all local receipts before granting any of the fresh assignments. */
  function consumedSibling({ onTestFinished }) {
    const { api, core, root, run, sessions } = fixture(onTestFinished);
    expectSuccess(run("prepare", core.arg));
    expectSuccess(run("release", core.arg));
    const prior = sessions();

    const result = run("prepare", api.arg, core.arg);

    expectStopped(result, "consumed turn");
    expectSameState(sessions(), prior);
    expectUnreserved(root, api.log);
    expectSuccess(run("prepare", api.arg));
  },
);

for (const role of ["planner", "architect", "tester"]) {
  test(
    `the ${role} cannot receive a production edit through a session override`,
    worktreeTimeout,
    /** Session rules override profile grants, so reject this before registration. */
    function forbiddenEdit({ onTestFinished }) {
      const { packet, root, run } = fixture(onTestFinished);
      const turn = packet("lead-api-1", role, ["a.ts"]);

      const result = run("prepare", turn.arg);

      expectRefusal(result, "Forbidden specialist edit", root, turn.log);
      expectUnreserved(root, turn.log);
    },
  );
}

test(
  "an assignment cannot traverse links, write a sibling, expand the role or grant a wildcard",
  worktreeTimeout,
  /** Reject the whole batch before granting the valid first assignment. */
  function escape({ onTestFinished }) {
    const { api, core, root, packet, run } = fixture(onTestFinished);
    symlinkSync(api.cwd, join(core.cwd, "alias"));

    for (const [file, diagnostic] of [
      ["alias/target.ts", "Linked assignment path"],
      ["../lead-api-1/target.ts", "Invalid assignment path"],
      ["src/*.ts", "Invalid assignment path"],
      [".git/index.ts", "Invalid assignment path"],
      ["AGENTS.md", "Forbidden specialist edit"],
      ["scripts/parallel-check.ts", "Forbidden specialist edit"],
      ["docs/tasks/backlog.json", "Forbidden specialist edit"],
      ["sample.test.ts", "Forbidden specialist edit"],
    ] as const) {
      const bad = packet("lead-core-2", "implementer", [file]);
      expectRefusal(run("prepare", api.arg, bad.arg), diagnostic, root, api.log);
    }
  },
);

/** Both previous grants must be revoked before the next stage. */
function expectNextStage(state: Record<string, Session>, leadID: string, writerID: string) {
  const lead = byTitle(state, "lead-api-1");
  const old = byTitle(state, "api-1-implementer-1");
  const tester = byTitle(state, "api-1-tester-1");

  expectInstructions(lead);
  expectInstructions(tester);

  expect(lead.id).toBe(leadID);
  expect(tester.parentID).toBe(leadID);
  expect(tester.id).not.toBe(writerID);
  expect(allowed(old, "edit", "lead-api-1.ts")).toBe(false);
  expect(allowed(lead, "subagent", "tessera-implementer")).toBe(false);
  expect(allowed(lead, "subagent", "tessera-tester")).toBe(true);
  expect(allowed(tester, "edit", "file.test.ts")).toBe(true);
  expect(allowed(tester, "edit", "lead-api-1.ts")).toBe(false);
}

test(
  "only a released lead with its original ID can change stages in its worktree",
  worktreeTimeout,
  /** Keep the lead and replace the specialist at a verified stage boundary. */
  function resume({ onTestFinished }) {
    const { api, packet, run, sessions } = fixture(onTestFinished);
    expectSuccess(run("prepare", api.arg));
    const lead = byTitle(sessions(), "lead-api-1");
    const writer = byTitle(sessions(), "api-1-implementer-1");

    expectStopped(run("prepare", api.arg), "Reconcile active issue");
    expectSuccess(run("release", api.arg));
    expectStopped(run("prepare", api.arg), "consumed turn");
    const next = packet("lead-api-1", "tester", ["file.test.ts"], ["package.json"]);

    expectStopped(run("prepare", next.arg + ":ses_peer"), "Unverified lead session");
    expectSuccess(run("prepare", next.arg + ":" + lead.id));
    const resumed = sessions();
    expectNextStage(resumed, lead.id, writer.id);
    expectReadOnlyInput(resumed);
  },
);

test(
  "an unrecorded child blocks release and a busy previous writer blocks the next stage",
  worktreeTimeout,
  /** Reconcile descendants and their activity before allowing another writer. */
  function unexpectedChildren({ onTestFinished }) {
    const { api, root, alter, packet, run, sessions } = fixture(onTestFinished);
    expectSuccess(run("prepare", api.arg));
    const lead = byTitle(sessions(), "lead-api-1");
    const writer = byTitle(sessions(), "api-1-implementer-1");

    alter("ses_extra", {
      ...writer,
      id: "ses_extra",
      parentID: lead.id,
      permissions: lead.permissions,
    });

    expectStopped(run("release", api.arg), "Unexpected subagent family");
    expectQuarantine(sessions(), root, api.log);
    expectExtraUntouched(sessions(), lead.permissions);
    expectStopped(run("prepare", api.arg), "Reconcile active issue");

    alter("ses_extra", {
      parentID: writer.id,
    });
    expectStopped(run("release", api.arg), "Unexpected subagent family");

    alter("ses_extra", {
      parentID: "ses_elsewhere",
    });
    expectSuccess(run("release", api.arg));
    alter("active", {
      [writer.id]: {
        type: "running",
      },
    });

    const next = packet("lead-api-1", "tester", ["file.test.ts"]);
    expectStopped(run("prepare", next.arg + ":" + lead.id), "Busy subagent");
  },
);

test(
  "only the calling controller may reserve a worktree",
  worktreeTimeout,
  /** Fail closed when the caller cannot prove its identity. */
  function wrongController({ onTestFinished }) {
    const { root, run, api } = fixture(onTestFinished);
    writeFileSync(join(root, "no-owner"), "");
    expectRefusal(run("prepare", api.arg), "Controller session mismatch", root, api.log);
    writeFileSync(join(root, "foreign-owner"), "");
    expectRefusal(run("prepare", api.arg), "Controller session mismatch", root, api.log);
  },
);

test(
  "an assigned package edit does not prevent revocation if the check command is intact",
  worktreeTimeout,
  /** Keep a dependency update compatible with release. */
  function packageChange({ onTestFinished }) {
    const { packet, run } = fixture(onTestFinished);
    const turn = packet("lead-api-1", "implementer", ["package.json"]);
    expectSuccess(run("prepare", turn.arg));

    const path = join(turn.cwd, "package.json");
    writeFileSync(path, readFileSync(path, "utf8").replace("{", '{"version":"1.0.0",'));

    expectSuccess(run("release", turn.arg));
  },
);

test(
  "a fourth pair waits for release across invocations",
  worktreeTimeout,
  /** Count reservations across independent controller commands. */
  function capacity({ onTestFinished }) {
    const { api, core, turn, run } = fixture(onTestFinished);
    const third = turn("lead-cli-3");
    const fourth = turn("lead-docs-4");

    expectSuccess(run("prepare", api.arg, core.arg, third.arg));
    expectStopped(run("prepare", fourth.arg), "At most three reserved lead pairs");
    expectSuccess(run("release", core.arg));
    expectSuccess(run("prepare", fourth.arg));
  },
);

test(
  "lost creation replies leave a durable reservation and no repeat dispatch",
  worktreeTimeout,
  /** A lost response must preserve intent without granting write access. */
  function uncertain({ onTestFinished }) {
    const { api, root, run, sessions } = fixture(onTestFinished);

    writeFileSync(join(root, "lost"), "");
    expectStopped(run("prepare", api.arg), "OpenCode request failed");
    expectStopped(run("prepare", api.arg), "Reconcile active issue");
    expectDormant(sessions(), api.log);
  },
);

/** The observed server IDs must match the intent even when the response was lost. */
function expectDormant(state: Record<string, Session>, file: string) {
  const binding = JSON.parse(readFileSync(file, "utf8"));
  const child = byTitle(state, "api-1-implementer-1");
  expect(child.id).toBe(binding.childID);
  expect(child.parentID).toBe(binding.leadID);
  expect(allowed(child, "edit", "lead-api-1.ts")).toBe(false);
}

test(
  "a failed profile lookup keeps private diagnostics out of the handoff",
  worktreeTimeout,
  /** Suppress all unrelated service diagnostics. */
  function privateFailure({ onTestFinished }) {
    const { api, root, run } = fixture(onTestFinished);

    writeFileSync(join(root, "disabled"), "");
    expectRefusal(run("prepare", api.arg), "OpenCode request failed", root, api.log);
  },
);

/** The durable reservation must survive even when both known grants were revoked. */
function expectQuarantine(state: Record<string, Session>, root: string, log: string) {
  const receipt = readFileSync(log, "utf8");
  const binding = JSON.parse(receipt);

  // Titles can change or collide during profile drift. Only trust the reserved IDs.
  expectDenied(state[binding.leadID]);
  expectDenied(state[binding.childID]);
  expect(readFileSync(join(root, ".handoff/active-leads/1"), "utf8")).toBe(receipt);
}

/** The controller cannot vouch for a third identity based on a title alone. */
function expectExtraUntouched(state: Record<string, Session>, grants: Session["permissions"]) {
  expect(state.ses_extra?.permissions).toEqual(grants);
}

/** A failed profile check must leave an audit marker even after acknowledgement. */
function expectProfileBlocked(result: RunResult, marker: string) {
  expectStopped(result, "Unverified subagent binding");
  expect(result.stderr).toContain("Owner audit required");
  expect(existsSync(marker)).toBe(true);
}

/** Closure frees the reservation without restoring grants or erasing either audit. */
function expectAuditedClosure(state: Record<string, Session>, root: string, receipt: string) {
  expectRevoked(state);
  expect(existsSync(join(root, ".handoff/active-leads/1"))).toBe(false);
  expect(existsSync(join(receipt, "audited-1"))).toBe(true);
  expect(existsSync(join(receipt, "audited-2"))).toBe(true);
}

for (const field of ["model", "agent", "title"] as const) {
  test(
    `a changed ${field} must be restored before audited release`,
    worktreeTimeout,
    /** Swapping a profile field leaves the original IDs, parents and worktree intact. */
    function profileDrift({ onTestFinished }) {
      const { api, root, run, alter, sessions } = fixture(onTestFinished);
      expectSuccess(run("prepare", api.arg));
      const original = sessions();

      const lead = byTitle(original, "lead-api-1");
      const writer = byTitle(original, "api-1-implementer-1");
      const [target, other] = field === "model" ? [writer, lead] : [lead, writer];
      alter(target.id, {
        [field]: other[field],
      });

      const receipt = dirname(api.log);
      const marker = join(receipt, "drift");
      const first = run("release", api.arg);
      expectProfileBlocked(first, marker);
      expectQuarantine(sessions(), root, api.log);
      expectStopped(run("reconcile", api.arg), "Unverified subagent binding");
      expectStopped(run("prepare", api.arg), "Reconcile active issue");

      // A premature acknowledgement must recreate the marker on the next release.
      renameSync(marker, join(receipt, "audited-1"));
      const retry = run("release", api.arg);
      expectProfileBlocked(retry, marker);
      expectQuarantine(sessions(), root, api.log);

      // Restore only the recorded field. The owner never reinstates live grants.
      alter(target.id, {
        [field]: target[field],
      });
      expectStopped(run("release", api.arg), "Owner audit required");
      expectQuarantine(sessions(), root, api.log);

      renameSync(marker, join(receipt, "audited-2"));
      expectSuccess(run("release", api.arg));
      expectAuditedClosure(sessions(), root, receipt);
      expectStopped(run("prepare", api.arg), "consumed turn");
    },
  );
}

/** A released pair has no remaining read, write or delegation grants. */
function expectRevoked(state: Record<string, Session>) {
  for (const title of ["lead-api-1", "api-1-implementer-1"]) {
    expectDenied(byTitle(state, title));
  }
}

test(
  "an interrupted move leaves the untouched sibling free and the original pair recoverable",
  worktreeTimeout,
  /** A failed first pair must not consume the next pair's attempt. */
  function partialBatch({ onTestFinished }) {
    const { api, core, root, run, sessions } = fixture(onTestFinished);
    const fault = join(root, "ignore-move");
    writeFileSync(fault, "");
    expectStopped(run("prepare", api.arg, core.arg), "Unverified subagent binding");
    expectNoGrants(sessions(), "lead-api-1");
    rmSync(fault);

    expectSuccess(run("prepare", core.arg));
    expectSuccess(run("reconcile", api.arg));
    expectRevoked(sessions());
    expectPair(sessions(), "lead-core-2", "lead-api-1");
  },
);

for (const fault of ["reject-lead", "reject-child", "lost"]) {
  test(
    `recovery after ${fault} closes the recorded IDs and admits a fresh turn`,
    worktreeTimeout,
    /** Complete the dormant registration without changing the recorded IDs. */
    function interruptedRegistration({ onTestFinished }) {
      const { api, root, run, sessions, packet } = fixture(onTestFinished);
      const flag = join(root, fault);
      writeFileSync(flag, "");
      expectStopped(run("prepare", api.arg), "OpenCode request failed");
      rmSync(flag);

      expectSuccess(run("reconcile", api.arg));
      expectDormant(sessions(), api.log);
      expectRevoked(sessions());
      expectStopped(run("prepare", api.arg), "consumed turn");

      const lead = byTitle(sessions(), "lead-api-1");
      const writer = byTitle(sessions(), "api-1-implementer-1");
      const next = packet("lead-api-1", "tester", ["file.test.ts"]);
      expectSuccess(run("prepare", next.arg + ":" + lead.id));
      expectNextStage(sessions(), lead.id, writer.id);
    },
  );
}

test(
  "release resumes after one revocation and verifies the second before freeing the slot",
  worktreeTimeout,
  /** First lose a write, then acknowledge it without actually revoking the grant. */
  function interruptedRelease({ onTestFinished }) {
    const { api, root, run, sessions } = fixture(onTestFinished);
    expectSuccess(run("prepare", api.arg));

    const failure = join(root, "fail-child-patch");
    writeFileSync(failure, "");
    expectStopped(run("release", api.arg), "OpenCode request failed");
    rmSync(failure);

    const ignored = join(root, "ignore-patch");
    writeFileSync(ignored, "");
    expectStopped(run("release", api.arg), "Unverified subagent binding");
    expectStopped(run("prepare", api.arg), "Reconcile active issue");
    rmSync(ignored);

    expectSuccess(run("release", api.arg));
    expectRevoked(sessions());
  },
);

/** Drift must be visible even when the subsequent revocation fails. */
function expectInterruptedAudit(result: RunResult, marker: string) {
  expectStopped(result, "OpenCode request failed");
  expect(result.stderr).toContain("Owner audit required");
  expect(existsSync(marker)).toBe(true);
}

test(
  "permission drift survives an interrupted revoke and every automatic retry",
  worktreeTimeout,
  /** Fail after the service has overwritten the only live evidence of drift. */
  function interruptedDrift({ onTestFinished }) {
    const { api, root, run, sessions, alter } = fixture(onTestFinished);
    expectSuccess(run("prepare", api.arg));
    const lead = byTitle(sessions(), "lead-api-1");
    const writer = byTitle(sessions(), "api-1-implementer-1");
    alter(lead.id, {
      permissions: [...lead.permissions, ...writer.permissions],
    });

    const marker = join(dirname(api.log), "drift");
    const fault = join(root, "fail-child-patch");
    writeFileSync(fault, "");
    const first = run("release", api.arg);

    expectInterruptedAudit(first, marker);
    expectDenied(byTitle(sessions(), "lead-api-1"));
    rmSync(fault);

    expectStopped(run("release", api.arg), "Owner audit required");
    expectQuarantine(sessions(), root, api.log);
    expectStopped(run("reconcile", api.arg), "Owner audit required");
    expectQuarantine(sessions(), root, api.log);

    // Even exact live grants cannot clear the recorded incident.
    alter(lead.id, lead);
    alter(writer.id, writer);
    expectStopped(run("verify", api.arg), "Owner audit required");
    expectStopped(run("release", api.arg), "Owner audit required");
    expectQuarantine(sessions(), root, api.log);

    // The owner preserves the marker after investigating the mismatch.
    renameSync(marker, join(dirname(api.log), "audited-1"));
    expectSuccess(run("release", api.arg));
    expectStopped(run("prepare", api.arg), "consumed turn");
  },
);

test(
  "release permits deletion of an input that was also assigned for editing",
  worktreeTimeout,
  /** The original manifest must suffice for revocation after a legitimate edit. */
  function removedInput({ onTestFinished }) {
    const { api, packet, run, sessions } = fixture(onTestFinished);
    const file = "obsolete.ts";
    writeFileSync(join(api.cwd, file), "obsolete");
    const turn = packet("lead-api-1", "implementer", [file], [file]);
    expectSuccess(run("prepare", turn.arg));

    rmSync(join(api.cwd, file));

    expectSuccess(run("release", turn.arg));
    expectRevoked(sessions());
  },
);

test(
  "a missing grant readback keeps an incompletely prepared pair out of dispatch",
  worktreeTimeout,
  /** A successful HTTP status alone cannot confirm the ordered overrides. */
  function ignoredPatch({ onTestFinished }) {
    const { api, root, run, sessions } = fixture(onTestFinished);
    writeFileSync(join(root, "ignore-patch"), "");
    expectStopped(run("prepare", api.arg), "Unverified subagent binding");
    expectRevoked(sessions());

    expectSuccess(run("release", api.arg));
    expectStopped(run("prepare", api.arg), "consumed turn");
  },
);

test(
  "a changed live lead grant or restored former writer grant blocks a new dispatch",
  worktreeTimeout,
  /** Isolate the direct lookup and the historical family check. */
  function grantDrift({ onTestFinished }) {
    const { api, root, run, sessions, alter, packet } = fixture(onTestFinished);
    expectSuccess(run("prepare", api.arg));
    const lead = byTitle(sessions(), "lead-api-1");
    const writer = byTitle(sessions(), "api-1-implementer-1");

    alter(lead.id, {
      permissions: [...lead.permissions, ...writer.permissions],
    });
    expectStopped(run("verify", api.arg), "Unverified subagent binding");
    expectStopped(run("reconcile", api.arg), "Unverified subagent binding");
    expectQuarantine(sessions(), root, api.log);

    expectStopped(run("release", api.arg), "Owner audit required");
    const receipt = dirname(api.log);
    renameSync(join(receipt, "drift"), join(receipt, "audited-1"));
    expectSuccess(run("release", api.arg));

    alter(writer.id, writer);
    const next = packet("lead-api-1", "tester", ["file.test.ts"]);
    expectStopped(run("prepare", next.arg + ":" + lead.id), "Unexpected specialist permissions");
  },
);

test(
  "a different controller profile or inherited delegation grant cannot prepare a lead",
  worktreeTimeout,
  /** The caller environment alone does not establish controller authority. */
  function wrongRole({ onTestFinished }) {
    const { api, run, root, alter } = fixture(onTestFinished);
    alter("ses_controller", {
      agent: "build",
    });
    expectRefusal(run("prepare", api.arg), "Unverified controller", root, api.log);

    alter("ses_controller", {
      agent: "tessera-orchestrator",
      permissions: [
        {
          action: "subagent",
          resource: "*",
          effect: "allow",
        },
      ],
    });
    expectRefusal(run("prepare", api.arg), "Unverified controller", root, api.log);
  },
);

test(
  "a foreign controller's outstanding reservation blocks the entire checkout",
  worktreeTimeout,
  /** Separate invocations share one reservation ledger. */
  function otherOwner({ onTestFinished }) {
    const { api, run, root } = fixture(onTestFinished);
    const active = join(root, ".handoff/active-leads");
    mkdirSync(active);
    const foreign = {
      controller: "ses_other",
    };
    writeFileSync(join(active, "9"), JSON.stringify(foreign));

    expectRefusal(run("prepare", api.arg), "Foreign controller", root, api.log);
  },
);

for (const fault of [
  "changed-model",
  "changed-prompt",
  "open-lead",
  "late-allow",
  "changed-root",
]) {
  test(
    `profile override ${fault} invalidates the effective lead`,
    worktreeTimeout,
    /** The checked-in profile cannot vouch for a different resolved agent. */
    function effectiveProfile({ onTestFinished }) {
      const { api, run, root } = fixture(onTestFinished);
      writeFileSync(join(root, fault), "");

      expectRefusal(run("prepare", api.arg), "Invalid effective lead", root, api.log);
    },
  );
}

for (const [flag, diagnostic] of [
  ["changed-specialist", "Invalid effective implementer"],
  ["changed-worktree", "Invalid effective lead"],
] as const) {
  test(
    `rejects ${flag} even when the controller sees a valid lead`,
    worktreeTimeout,
    /** Vary a single profile or location independently of the controller. */
    function isolatedOverride({ onTestFinished }) {
      const { api, root, run } = fixture(onTestFinished);
      writeFileSync(join(root, flag), "");

      expectRefusal(run("prepare", api.arg), diagnostic, root, api.log);
    },
  );
}

test(
  "a failure in the second pair returns no dispatch list and preserves the first release",
  worktreeTimeout,
  /** A live first pair must still be discoverable and revocable after a batch failure. */
  function lateFailure({ onTestFinished }) {
    const { api, core, root, run, sessions } = fixture(onTestFinished);
    const fault = join(root, "reject-core");
    writeFileSync(fault, "");

    expectStopped(run("prepare", api.arg, core.arg), "OpenCode request failed");
    expectPair(sessions(), "lead-api-1", "lead-core-2");

    expectSuccess(run("release", api.arg));
    expectRevoked(sessions());
    rmSync(fault);
    expectSuccess(run("reconcile", core.arg));
  },
);

/** Leave exactly the durable prefix that existed at the selected interruption. */
function interruptReservation(log: string, root: string, last: string) {
  const { leadID } = JSON.parse(readFileSync(log, "utf8"));
  const history = join(root, ".handoff", leadID);
  rmSync(join(history, "implementer-1"));

  if (last === "history") {
    return;
  }

  if (!existsSync(join(history, "planner-1"))) {
    rmSync(history, {
      recursive: true,
    });
  }

  if (last === "binding") {
    return;
  }

  rmSync(log);

  if (last === "active") {
    rmSync(dirname(log), {
      recursive: true,
    });
  }
}

for (const stage of ["new", "resumed"]) {
  const prefixes =
    stage === "new"
      ? ["active", "directory", "binding", "history"]
      : ["active", "directory", "binding"];

  for (const prefix of prefixes) {
    test(
      `reconciles a ${stage} lead interrupted after writing ${prefix}`,
      worktreeTimeout,
      /** Rebuild the remaining records and consume the attempt without granting access. */
      function incompleteReservation({ onTestFinished }) {
        const { root, run, sessions, packet } = fixture(onTestFinished);
        let suffix = "";
        if (stage === "resumed") {
          const first = packet("lead-api-1", "planner", []);
          expectSuccess(run("prepare", first.arg));
          expectSuccess(run("release", first.arg));
          suffix = ":" + byTitle(sessions(), "lead-api-1").id;
        }

        const turn = packet("lead-api-1");
        const flag = join(root, suffix ? "reject-child" : "reject-lead");
        writeFileSync(flag, "");
        expectStopped(run("prepare", turn.arg + suffix), "OpenCode request failed");
        rmSync(flag);
        interruptReservation(turn.log, root, prefix);

        expectSuccess(run("reconcile", turn.arg + suffix));
        expectDormant(sessions(), turn.log);
        expectRevoked(sessions());
        expectStopped(run("prepare", turn.arg + suffix), "consumed turn");

        const lead = byTitle(sessions(), "lead-api-1");
        const writer = byTitle(sessions(), "api-1-implementer-1");
        const next = packet("lead-api-1", "tester", ["file.test.ts"]);
        expectSuccess(run("prepare", next.arg + ":" + lead.id));
        expectNextStage(sessions(), lead.id, writer.id);
      },
    );
  }
}

/** Reconciliation must preserve a conflicting record without reaching the service. */
function expectConflict(state: Record<string, Session>, file: string) {
  expect(Object.keys(state)).toHaveLength(2);
  expect(readFileSync(file, "utf8")).toBe("other");
}

test(
  "an incomplete turn cannot replace a conflicting local binding",
  worktreeTimeout,
  /** Active ownership alone does not permit overwriting the attempt history. */
  function conflictingReceipt({ onTestFinished }) {
    const { api, root, run, sessions } = fixture(onTestFinished);
    const flag = join(root, "reject-lead");
    writeFileSync(flag, "");
    expectStopped(run("prepare", api.arg), "OpenCode request failed");
    rmSync(flag);

    writeFileSync(api.log, "other");
    expectStopped(run("reconcile", api.arg), "Unverified handoff receipt");
    expectConflict(sessions(), api.log);
  },
);
