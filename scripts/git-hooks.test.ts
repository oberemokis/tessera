import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test } from "vitest";

const project = fileURLToPath(new URL("..", import.meta.url));

/** Files that the hooks need in every clone. */
const shipped = [
  ".githooks/pre-commit",
  ".githooks/pre-push",
  ".oxfmtrc.json",
  ".oxlintrc.json",
  "bunfig.toml",
  "launch.ts",
  "scripts/check-staged.ts",
  "scripts/hook-settings.ts",
  "scripts/run-hook.ts",
  "scripts/setup-hooks.ts",
];

const clean = "export const value = 1;\n";

const unformatted = "export const  value = 1\n";

const unlinted = "debugger;\n";

/** Stands in for the long project check. It records each run and fails while a marker file exists. */
const projectCheck = `import { appendFileSync, existsSync } from "node:fs";

appendFileSync(process.env.HOOK_LOG, \`check git=\${process.env.GIT_DIR ?? "unset"}\\n\`);

process.exitCode = existsSync("fail") ? 1 : 0;
`;

/** Look for an executable in each PATH directory in order. */
function searchPath(name: string) {
  /** Point at the executable in one PATH directory. */
  function inDirectory(directory: string) {
    return join(directory, name);
  }

  return (process.env.PATH ?? "").split(delimiter).map(inDirectory).find(existsSync);
}

/** Find the executable that this test run already uses. */
function findExecutable(name: string) {
  const path = searchPath(name);
  if (!path) {
    throw Error(`${name} is not on PATH`);
  }

  return path;
}

/** Write an executable shell script. */
function writeScript(path: string, body: string) {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);

  chmodSync(path, 0o755);
}

/** Create a directory that disappears with the test. */
function temporaryDirectory() {
  // Git prints resolved paths, and the macOS temporary directory is a link.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tessera-hooks-")));

  onTestFinished(
    /** Delete every repository of this test. */
    function removeRepositories() {
      rmSync(root, {
        recursive: true,
        force: true,
      });
    },
  );

  return root;
}

/** Copy the hooks and the checkers' configuration into a new working tree. */
function installProject(directory: string) {
  for (const path of shipped) {
    mkdirSync(dirname(join(directory, path)), {
      recursive: true,
    });

    cpSync(join(project, path), join(directory, path));
  }

  // The executable bit is part of what Git delivers to a clone.
  chmodSync(join(directory, ".githooks/pre-commit"), 0o755);

  chmodSync(join(directory, ".githooks/pre-push"), 0o755);

  writeFileSync(join(directory, "check.mjs"), projectCheck);

  const manifest = {
    type: "module",
    scripts: {
      check: "node check.mjs",
    },
  };

  writeFileSync(join(directory, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  writeFileSync(join(directory, ".gitignore"), "node_modules/\nfail\n");
}

/** Link the two checkers, as an installation would provide them. */
function installCheckers(directory: string) {
  mkdirSync(join(directory, "node_modules"));

  for (const name of ["oxfmt", "oxlint"]) {
    symlinkSync(join(project, "node_modules", name), join(directory, "node_modules", name), "dir");
  }
}

/** Create the hooks that a developer had before setup, outside the repository. */
function installEarlierHooks(root: string) {
  const directory = join(root, "earlier");

  mkdirSync(directory);

  writeScript(join(directory, "pre-commit"), 'echo "earlier pre-commit" >> "$HOOK_LOG"');

  writeScript(join(directory, "commit-msg"), 'echo "earlier commit-msg" >> "$HOOK_LOG"');

  writeScript(join(directory, "pre-push"), 'echo "earlier pre-push $1 $(cat)" >> "$HOOK_LOG"');

  return directory;
}

/** Create a clone with a bare remote, earlier hooks and private Git settings. */
function repository() {
  const root = temporaryDirectory();

  const directory = join(root, "clone");

  const remote = join(root, "remote.git");

  const log = join(root, "log");

  writeFileSync(log, "");

  const environment: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: root,
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    HOOK_LOG: log,
  };

  /** Run a program in the clone and keep its result, whether or not it succeeds. */
  function run(program: string, args: readonly string[], options: RunOptions = {}) {
    const { status, stdout, stderr } = spawnSync(program, args, {
      cwd: options.directory ?? directory,
      encoding: "utf8",
      env: {
        ...environment,
        ...options.environment,
      },
    });

    return {
      status,
      stdout,
      stderr,
    };
  }

  /** Run a Git command that the scenario needs to succeed. */
  function git(...args: string[]) {
    const { status, stdout, stderr } = run("git", args);
    if (status !== 0) {
      throw Error(`git ${args.join(" ")} failed: ${stderr}`);
    }

    return stdout.trim();
  }

  /** Turn the hooks on or off through the documented command. */
  function configure(action: "setup" | "remove") {
    return run(process.execPath, ["scripts/setup-hooks.ts", action]);
  }

  /** Write one file in the working tree. */
  function write(path: string, content: string) {
    mkdirSync(dirname(join(directory, path)), {
      recursive: true,
    });

    writeFileSync(join(directory, path), content);
  }

  /** Stage exactly this content for a file. */
  function stage(path: string, content: string) {
    write(path, content);

    git("add", "--", path);
  }

  /** Read one entry for each hook or check that ran. */
  function readLog() {
    return readFileSync(log, "utf8").split("\n").filter(Boolean);
  }

  /** Read what the hooks recorded and start a new record. */
  function takeLog() {
    const lines = readLog();

    writeFileSync(log, "");

    return lines;
  }

  /** Capture everything that a blocked commit has to leave alone. */
  function snapshot() {
    return {
      head: git("rev-parse", "HEAD"),
      staged: git("ls-files", "--stage"),
      status: git("status", "--porcelain"),
      unstaged: git("diff"),
    };
  }

  mkdirSync(directory);

  run("git", ["init", "--quiet", "--bare", remote], {
    directory: root,
  });

  git("init", "--quiet", "--initial-branch=main");

  git("config", "--global", "user.name", "Test");

  git("config", "--global", "user.email", "test@example.invalid");

  git("config", "--global", "core.hooksPath", installEarlierHooks(root));

  git("remote", "add", "origin", remote);

  installProject(directory);

  installCheckers(directory);

  git("add", "--all");

  git("commit", "--quiet", "--no-verify", "--message", "base");

  git("push", "--quiet", "--no-verify", "origin", "main");

  takeLog();

  return {
    root,
    directory,
    remote,
    run,
    git,
    configure,
    write,
    stage,
    takeLog,
    snapshot,
  };
}

/** Changes to one program run. */
interface RunOptions {
  /** Working directory instead of the clone. */
  readonly directory?: string;
  /** Variables that replace or extend the private environment. */
  readonly environment?: NodeJS.ProcessEnv;
}

/** Create a clone whose hooks are on. */
function hookedRepository() {
  const clone = repository();

  expectSuccess(clone.configure("setup"));

  return clone;
}

/** Commit the index through the hooks. */
function commit({ run }: Pick<ReturnType<typeof repository>, "run">, ...args: string[]) {
  return run("git", ["commit", "--quiet", "--message", "change", ...args]);
}

/** Result of a program that a scenario ran. */
type Outcome = ReturnType<ReturnType<typeof repository>["run"]>;

/** Show the program's own message when it fails unexpectedly. */
function expectSuccess({ status, stderr }: Outcome) {
  expect(status, stderr).toBe(0);
}

/** Require a failure that names what the reader has to fix. */
function expectFailure({ status, stdout, stderr }: Outcome, reason: string) {
  expect(status).not.toBe(0);

  expect(`${stdout}${stderr}`).toContain(reason);
}

/** Require a message on standard error from a program that may still succeed. */
function expectNotice({ stderr }: Outcome, notice: string) {
  expect(stderr).toContain(notice);
}

/** Compare two observations of the same state. */
function expectSame(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Read the settings file of a clone. */
function settingsOf(directory: string) {
  return readFileSync(join(directory, ".git/config"), "utf8");
}

test(
  "set up twice and remove without changing earlier hooks or settings",
  /** Setup adds two hooks next to the existing ones, and removal restores the exact file. */
  function manageRegistration() {
    const clone = repository();

    const original = settingsOf(clone.directory);

    expectSuccess(clone.configure("setup"));

    const registered = settingsOf(clone.directory);

    expectSuccess(clone.configure("setup"));

    expectSame(settingsOf(clone.directory), registered);

    clone.stage("a.ts", clean);

    expectSuccess(commit(clone));

    // Each earlier hook runs once, and the push hook still receives the refs.
    expectSame(clone.takeLog(), ["earlier pre-commit", "earlier commit-msg"]);

    const head = clone.git("rev-parse", "HEAD");

    const before = clone.git("rev-parse", "HEAD~1");

    expectSuccess(clone.run("git", ["push", "--quiet", "origin", "main"]));

    expectSame(clone.takeLog(), [
      "check git=unset",
      `earlier pre-push origin refs/heads/main ${head} refs/heads/main ${before}`,
    ]);

    expectSuccess(clone.configure("remove"));

    expectSame(settingsOf(clone.directory), original);

    expectSuccess(clone.configure("remove"));

    clone.stage("b.ts", unformatted);

    expectSuccess(commit(clone));

    expectSame(clone.takeLog(), ["earlier pre-commit", "earlier commit-msg"]);
  },
  60000,
);

test(
  "refuse setup and removal when the hook names are already taken",
  /** A conflict in the second hook must stop setup before it writes the first one. */
  function refuseConflicts() {
    const clone = repository();

    clone.git("config", "--local", "hook.tessera-pre-push.command", "make push");

    const original = settingsOf(clone.directory);

    expectFailure(clone.configure("setup"), "hook.tessera-pre-push.command make push");

    expectFailure(clone.configure("remove"), "hook.tessera-pre-push.command make push");

    expectSame(settingsOf(clone.directory), original);
  },
  60000,
);

test(
  "refuse an unknown option instead of turning the hooks on",
  /** Somebody who asks for help must not change the clone. */
  function refuseUnknownOption() {
    const clone = repository();

    const original = settingsOf(clone.directory);

    const refused = clone.run(process.execPath, ["scripts/setup-hooks.ts", "setup", "--help"]);

    expectFailure(refused, "Unexpected argument: --help");

    expectSame(settingsOf(clone.directory), original);
  },
  60000,
);

test(
  "refuse setup when Git would not run the hooks",
  /** An older Git ignores configured hooks, so setup must not claim that they are on. */
  function refuseUnsupportedGit() {
    const clone = repository();

    const original = settingsOf(clone.directory);

    const tools = join(clone.root, "tools");

    mkdirSync(tools);

    // Git before 2.54 rejects the `list` subcommand.
    writeScript(
      join(tools, "git"),
      `case " $* " in *" hook list "*) exit 129 ;; esac\nexec "${findExecutable("git")}" "$@"`,
    );

    const refused = clone.run(process.execPath, ["scripts/setup-hooks.ts", "setup"], {
      environment: {
        PATH: `${tools}${delimiter}${process.env.PATH}`,
      },
    });

    expectFailure(refused, "Install Git 2.54 or newer");

    expectSame(settingsOf(clone.directory), original);
  },
  60000,
);

for (const [problem, content, reason] of [
  ["lint", unlinted, "no-debugger"],
  ["formatting", unformatted, "Format issues found"],
] as const) {
  test(
    `block a commit with bad staged ${problem} even if the working copy is clean`,
    /** The index decides, and a refusal changes neither the index nor the files. */
    function blockStagedProblem() {
      const clone = hookedRepository();

      clone.stage("a.ts", content);

      clone.write("a.ts", clean);

      const before = clone.snapshot();

      expectFailure(commit(clone), reason);

      expectSame(clone.snapshot(), before);

      expectSame(readFileSync(join(clone.directory, "a.ts"), "utf8"), clean);

      clone.git("add", "a.ts");

      expectSuccess(commit(clone));
    },
    60000,
  );
}

test(
  "accept valid staged content despite unrelated and partial unstaged edits",
  /** Unfinished work outside the commit stays exactly as it was. */
  function ignoreUnstagedEdits() {
    const clone = hookedRepository();

    clone.stage("other.ts", clean);

    expectSuccess(commit(clone));

    clone.stage("a.ts", clean);

    clone.write("a.ts", unlinted);

    clone.write("other.ts", unformatted);

    clone.write("untracked.ts", unlinted);

    const unstaged = clone.git("diff");

    expectSuccess(commit(clone));

    expectSame(clone.git("show", "HEAD:a.ts"), clean.trim());

    expectSame(clone.git("diff"), unstaged);

    expectSame(clone.git("diff", "--cached"), "");
  },
  60000,
);

test(
  "check additions and renames, and skip deletions, exclusions and empty commits",
  /** File names with spaces, brackets and leading dashes must reach the checkers unchanged. */
  function selectStagedFiles() {
    const clone = hookedRepository();

    clone.stage("a file [1].ts", clean);

    clone.stage("-dash.ts", clean);

    clone.stage("notes.md", "#  Excluded   from formatting\n");

    clone.write("node_modules/kept.ts", unlinted);

    clone.git("add", "--force", "node_modules/kept.ts");

    expectSuccess(commit(clone));

    clone.git("rm", "--quiet", "--", "-dash.ts");

    expectSuccess(commit(clone));

    clone.stage("only.md", "*  Excluded\n");

    expectSuccess(commit(clone));

    expectSuccess(commit(clone, "--allow-empty"));

    clone.git("mv", "a file [1].ts", "renamed [2].ts");

    clone.stage("renamed [2].ts", `${clean}\n${unlinted}`);

    expectFailure(commit(clone), "renamed [2].ts");
  },
  60000,
);

test(
  "check the content that `commit --all` and a commit by path would record",
  /** Git builds a separate index for both, so the default one would hide the problem. */
  function checkAlternativeIndexes() {
    const clone = hookedRepository();

    clone.stage("a.ts", clean);

    clone.stage("b.ts", clean);

    expectSuccess(commit(clone));

    clone.write("a.ts", unlinted);

    expectFailure(commit(clone, "--all"), "no-debugger");

    expectFailure(commit(clone, "--", "a.ts"), "no-debugger");

    clone.write("b.ts", `${clean}\nexport const other = 2;\n`);

    expectSuccess(commit(clone, "--", "b.ts"));
  },
  60000,
);

test(
  "apply the staged checker configuration",
  /** A commit that changes a rule is judged by the rule it records. */
  function useStagedConfiguration() {
    const clone = hookedRepository();

    clone.stage(".oxlintrc.json", '{\n  "rules": {\n    "no-debugger": "off"\n  }\n}\n');

    clone.stage("a.ts", unlinted);

    clone.write(".oxlintrc.json", "{}\n");

    expectSuccess(commit(clone));
  },
  60000,
);

test(
  "keep the remote unchanged until the full check passes",
  /** The same hooks refuse a failing push and then accept the corrected one. */
  function guardPush() {
    const clone = hookedRepository();

    /** Read the branch that the push would move. */
    function remoteHead() {
      return clone.git("--git-dir", clone.remote, "rev-parse", "main");
    }

    const before = remoteHead();

    clone.stage("a.ts", clean);

    expectSuccess(commit(clone));

    clone.write("fail", "");

    expectFailure(clone.run("git", ["push", "origin", "main"]), "failed to push");

    expectSame(remoteHead(), before);

    rmSync(join(clone.directory, "fail"));

    expectSuccess(clone.run("git", ["push", "origin", "main"]));

    expectSame(remoteHead(), clone.git("rev-parse", "HEAD"));
  },
  60000,
);

test(
  "name the missing tool and keep the commit or push back",
  /** A hook that cannot run its check must not look like a hook that passed. */
  function reportMissingTools() {
    const clone = hookedRepository();

    const tools = join(clone.root, "tools");

    mkdirSync(tools);

    symlinkSync(findExecutable("git"), join(tools, "git"));

    const environment = {
      PATH: [tools, "/usr/bin", "/bin"].join(delimiter),
    };

    clone.stage("a.ts", clean);

    const before = clone.snapshot();

    const message = ["commit", "--quiet", "--message", "change"];

    expectFailure(
      clone.run("git", message, {
        environment,
      }),
      "node is not on PATH",
    );

    symlinkSync(process.execPath, join(tools, "node"));

    expectFailure(
      clone.run("git", ["push", "origin", "main:other"], {
        environment,
      }),
      "bun did not start",
    );

    rmSync(join(clone.directory, "node_modules/oxlint"));

    expectFailure(commit(clone), "Run `bun install`");

    expectSame(clone.snapshot(), before);

    expectSame(clone.git("ls-remote", "origin", "refs/heads/other"), "");
  },
  60000,
);

test(
  "run the check once when a global hook calls the repository's script",
  /** Some developers already have a global hook that starts `.githooks/pre-push`. */
  function runDelegatedCheckOnce() {
    const clone = repository();

    const delegate = 'exec "$(git rev-parse --show-toplevel)/.githooks/pre-push" "$@"';

    writeScript(join(clone.root, "earlier/pre-push"), delegate);

    expectSuccess(clone.run("git", ["push", "origin", "main:before"]));

    expectSame(clone.takeLog(), ["check git=unset"]);

    expectSuccess(clone.configure("setup"));

    expectSuccess(clone.run("git", ["push", "origin", "main:after"]));

    expectSame(clone.takeLog(), ["check git=unset"]);
  },
  60000,
);

test(
  "check a linked worktree without exposing its repository to the tests",
  /** Git sets GIT_DIR for hooks in a linked worktree, which would redirect Git commands in tests. */
  function isolateLinkedWorktree() {
    const clone = hookedRepository();

    const linked = join(clone.root, "linked");

    clone.git("worktree", "add", "--quiet", "-b", "side", linked);

    installCheckers(linked);

    appendFileSync(join(linked, "check.mjs"), "\n");

    const push = clone.run("git", ["push", "origin", "side"], {
      directory: linked,
    });

    expectSuccess(push);

    expectNotice(push, "differ from a commit you are pushing");

    expectSame(clone.takeLog()[0], "check git=unset");
  },
  60000,
);
