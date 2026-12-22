import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { sha256 } from "../digest.ts";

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

    writeFileSync(join(root, ".opencode/agents/tessera-lead.md"), "---\nmode: primary\n---\nLead");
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

  // Each fake waits for its sibling to start. A serial launcher cannot pass.
  writeFileSync(
    join(bin, "opencode"),
    `#!/bin/sh
set -eu
name=$(basename "$PWD")
if [ ! -d "../../.handoff/leads.lock" ]; then exit 8; fi
case "$PATH:\${NODE-}:\${npm_node_execpath-}" in *bun-node-*) exit 16 ;; esac
case "$1" in
  debug)
    if [ -f .handoff/broken ]; then echo "unrelated data" >&2; exit 1; fi
    if [ -f .handoff/disabled ]; then echo '[]'; exit; fi
    echo '[{"name":"tessera-lead","mode":"primary","system":"Lead","model":{"id":"sonnet","providerID":"claude-agent","variant":"high"}}]'
    exit ;;
  session)
    test "$2" = list
    printf '[{"id":"ses_existing","title":"lead-core-2","directory":"%s"},{"id":"ses_other","title":"lead-api-1","directory":"%s"},{"id":"ses_moved","title":"lead-core-2","directory":"/elsewhere"}]\\n' "$PWD" "$PWD"
    exit ;;
  run) ;;
  *) exit 15 ;;
esac
touch "../../$name.started"
if [ -f "../../four" ]; then
  case "$name" in
    lead-docs-3)
      test ! -f ../../lead-test-4.started
      if [ -f ../../fail ]; then exit 6; fi
      if [ -f ../../drift ]; then echo changed > ../lead-test-4/.handoff/turn.md; fi
      touch ../../released.started
      exit 0 ;;
    lead-test-4) test -f ../../released.started; exit 0 ;;
    *) if [ -f ../../fail ]; then exit 6; fi
       if [ -f ../../drift ]; then peer=released; else peer=lead-test-4; fi ;;
  esac
elif [ "$name" = lead-api-1 ]; then peer=lead-core-2; else peer=lead-api-1; fi
n=0
while [ ! -f "../../$peer.started" ]; do
  n=$((n+1))
  if [ "$n" -gt 250 ]; then exit 9; fi
  sleep 0.02
done
printf '%s\\n' "$PWD" "$@"
if [ "$name" = lead-core-2 ] && [ ! -f "../../four" ]; then exit 7; fi
`,
    {
      mode: 0o700,
    },
  );

  /** Prepare a unique packet under the named checkout. */
  function turn(name: string) {
    const cwd = join(root, ".worktrees", name);
    const packet = `Assigned turn for ${name}`;

    git("worktree", "add", "-q", "--detach", cwd, base);
    mkdirSync(join(cwd, ".handoff"));
    writeFileSync(join(cwd, ".handoff/turn.md"), packet);

    return {
      cwd,
      arg: `${name}:${base}:${sha256(packet)}`,
      log: join(root, ".handoff", `${name}-${sha256(packet)}`, "events.jsonl"),
    };
  }

  /** Keep the process environment independent of any configured provider. */
  function run(...args: string[]) {
    const script = fileURLToPath(new URL("./parallel-leads.ts", import.meta.url));

    // `bun run leads` puts this directory first and names it twice more. OpenCode must not inherit it.
    const link = join(root, "bun-node-501-9749a871a");

    return spawnSync(process.execPath, [script, ...args], {
      cwd: root,
      encoding: "utf8",
      env: {
        PATH: `${link}:${bin}:/usr/bin:/bin`,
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
  };
}

/** Captured results of an isolated launcher invocation. */
type RunResult = ReturnType<ReturnType<typeof fixture>["run"]>;

/** Check that no provider started and the packet is still available. */
function expectRefusal(
  result: RunResult,
  diagnostic: string,
  root: string,
  log: string,
  lead = "lead-api-1",
) {
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(diagnostic);
  expect(existsSync(join(root, `${lead}.started`))).toBe(false);
  expect(existsSync(dirname(log))).toBe(false);
}

test(
  "a base without the lead profile cannot use an inherited agent",
  worktreeTimeout,
  /** Even a successful debug lookup cannot replace the checked-in role. */
  function missingProfile({ onTestFinished }) {
    const { api, core, root, run } = fixture(onTestFinished, false);
    const result = run(api.arg, core.arg);

    expectRefusal(result, "Missing parallel support", root, api.log);
  },
);

test(
  "an unavailable effective role prevents the entire round",
  worktreeTimeout,
  /** Profile discovery can fail independently of the files in Git. */
  function missingRole({ onTestFinished }) {
    const { api, core, root, run } = fixture(onTestFinished);

    writeFileSync(join(core.cwd, ".handoff/disabled"), "");
    const result = run(api.arg, core.arg);

    expectRefusal(result, "Invalid effective lead", root, api.log);
  },
);

test(
  "only an existing primary session with the assigned title and directory can resume",
  worktreeTimeout,
  /** A missing session would otherwise be silently created by OpenCode. */
  function wrongSession({ onTestFinished }) {
    const { api, core, root, run } = fixture(onTestFinished);

    for (const id of ["ses_missing", "ses_other", "ses_moved"]) {
      const result = run(api.arg, `${core.arg}:${id}`);

      expectRefusal(result, "Unverified session", root, api.log);
    }
  },
);

/** Keep the first two turns running until the fourth process starts. */
function fourTurns(cleanup: Parameters<typeof fixture>[0]) {
  const { api, core, root, turn, run } = fixture(cleanup);
  const docs = turn("lead-docs-3");
  const last = turn("lead-test-4");

  writeFileSync(join(root, "four"), "");

  return {
    root,
    last,
    run,
    args: [api.arg, core.arg, docs.arg, last.arg],
  };
}

/** A free slot must be reused before the two waiting siblings can complete. */
function expectRefill(result: RunResult, code: number, completed: number) {
  expect(result.status).toBe(code);
  expect(result.stdout.match(/: exit 0/gu)).toHaveLength(completed);
}

test(
  "the fourth turn starts after one successful exit while two siblings still run",
  worktreeTimeout,
  /** The fake checks that the third process released its slot. */
  function refill({ onTestFinished }) {
    const { run, args } = fourTurns(onTestFinished);
    const result = run(...args);

    expectRefill(result, 0, 4);
  },
);

test(
  "a failed turn stops queued work without consuming its packet",
  worktreeTimeout,
  /** No sibling may dispatch a pending turn after a failure. */
  function stopRefill({ onTestFinished }) {
    const { run, args, root, last } = fourTurns(onTestFinished);

    writeFileSync(join(root, "fail"), "");
    const result = run(...args);

    expectRefusal(result, "Reconcile", root, last.log, "lead-test-4");
  },
);

test(
  "a changed fourth packet is refused after the first slot opens",
  worktreeTimeout,
  /** A sibling changes the waiting packet after the initial validation. */
  function queuedDrift({ onTestFinished }) {
    const { run, args, root, last } = fourTurns(onTestFinished);

    writeFileSync(join(root, "drift"), "");
    const result = run(...args);

    expectRefusal(result, "Invalid turn packet", root, last.log, "lead-test-4");
  },
);

test(
  "a failed OpenCode lookup keeps raw metadata private",
  worktreeTimeout,
  /** An unsuccessful CLI can include unrelated session data in both streams. */
  function failedLookup({ onTestFinished }) {
    const { api, core, root, run } = fixture(onTestFinished);

    writeFileSync(join(core.cwd, ".handoff/broken"), "");
    const result = run(api.arg, core.arg);

    expectPrivateFailure(result.stderr, "unrelated data");
    expectRefusal(result, "OpenCode lookup failed", root, api.log);
  },
);

/** Only the launcher's diagnostic belongs on the console. */
function expectPrivateFailure(actual: string, privateText: string) {
  expect(actual).not.toContain(privateText);
}

/** Both child outcomes must survive the failing exit. */
function expectOutcomes(result: RunResult, status: number, lines: readonly string[]) {
  expect(result.status).toBe(status);

  for (const line of lines) {
    expect(result.stdout).toContain(line);
  }
}

/** Each transcript belongs to its assigned checkout and session. */
function expectInvocation(log: string, cwd: string, flag: string, target: string) {
  expect(log).toContain(`${cwd}\nrun\n--agent\ntessera-lead\n${flag}\n${target}`);
}

/** An existing receipt must prevent another invocation. */
function expectReplay(result: RunResult, diagnostic: string) {
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain(diagnostic);
}

/** Leave an existing controller lock in place until its owner reconciles it. */
function expectLock(exists: boolean, expected: boolean) {
  expect(exists).toBe(expected);
}

test(
  "lead turns overlap in separate worktrees and keep independent outcomes without replay",
  worktreeTimeout,
  /** Check command arguments, captured evidence and a nonzero sibling exit. */
  function dispatch({ onTestFinished }) {
    const { api, core, run } = fixture(onTestFinished);
    const result = run(api.arg, `${core.arg}:ses_existing`);

    expectOutcomes(result, 1, ["lead-api-1: exit 0", "lead-core-2: exit 7"]);
    expectInvocation(readFileSync(api.log, "utf8"), api.cwd, "--title", "lead-api-1");
    expectInvocation(readFileSync(core.log, "utf8"), core.cwd, "--session", "ses_existing");

    const replay = run(api.arg);

    expectReplay(replay, "EEXIST");
  },
);

test(
  "an active or interrupted round blocks other packets without consuming them",
  worktreeTimeout,
  /** The controller must reconcile the previous processes before releasing the lock. */
  function competingRound({ onTestFinished }) {
    const { api, core, run, root } = fixture(onTestFinished);
    const lock = join(root, ".handoff/leads.lock");

    mkdirSync(lock);

    const blocked = run(api.arg, core.arg);

    expectRefusal(blocked, "leads.lock", root, api.log);
    expectLock(existsSync(lock), true);
  },
);

test(
  "a replay in the last slot leaves earlier packets available",
  worktreeTimeout,
  /** No new receipt may be consumed until every assignment passes preflight. */
  function replayInBatch({ onTestFinished }) {
    const { api, core, run, root } = fixture(onTestFinished);

    mkdirSync(dirname(core.log));

    const result = run(api.arg, core.arg);

    expectRefusal(result, "EEXIST", root, api.log);
  },
);

test(
  "a moved checkout cannot impersonate the registered worktree",
  worktreeTimeout,
  /** HEAD and the shared Git directory still match after a filesystem rename. */
  function unregistered({ onTestFinished }) {
    const { api, core, run, root } = fixture(onTestFinished);

    renameSync(core.cwd, join(root, ".worktrees/lead-docs-2"));

    const rejected = run(api.arg, core.arg.replace("lead-core-2", "lead-docs-2"));

    expectRefusal(rejected, "registered worktree", root, api.log);
  },
);

test(
  "a stale packet, wrong base or ambiguous lead stops the entire turn before dispatch",
  worktreeTimeout,
  /** The valid first assignment must never start while its sibling is invalid. */
  function preflight({ onTestFinished }) {
    const { api, core, run, root } = fixture(onTestFinished);

    const stale = core.arg.replace(/:[a-f0-9]{40}:/u, `:${"0".repeat(40)}:`);

    expectRefusal(run(api.arg, api.arg), "Duplicate issue", root, api.log);
    expectRefusal(run(api.arg, stale), "detached worktree", root, api.log);
    expectRefusal(run(api.arg, `../${core.arg}`), "Expected lead-module-number", root, api.log);

    writeFileSync(join(core.cwd, ".handoff/turn.md"), "changed");

    const rejected = run(api.arg, core.arg);

    expectRefusal(rejected, "Invalid turn packet", root, api.log);
  },
);
