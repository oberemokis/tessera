import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { launchArguments } from "../launch.ts";
import { git } from "./hook-settings.ts";

/** One checker from the `lint` script. */
interface Checker {
  /** Package name, which is also the name of its executable. */
  readonly name: string;
  /** Options that do not depend on the commit. */
  readonly options: readonly string[];
}

/** Files that decide which rules and exclusions apply. */
const configuration = [".oxlintrc.json", ".oxfmtrc.json", ".gitignore"];

// Keep these flags in step with `lint` in package.json. A commit may contain nothing to check.
const linter: Checker = {
  name: "oxlint",
  options: ["--deny-warnings", "--no-error-on-unmatched-pattern"],
};

const formatter: Checker = {
  name: "oxfmt",
  options: ["--check", "--no-error-on-unmatched-pattern", "."],
};

/** Read a NUL-separated list, the only form that keeps every file name intact. */
function readPaths(...args: readonly string[]) {
  return git(...args)
    .split("\0")
    .filter(Boolean);
}

/** List files whose content this commit adds or changes. A rename counts as a new file. */
function stagedPaths() {
  return readPaths(
    "diff",
    "--cached",
    "--name-only",
    "--no-renames",
    "--diff-filter=ACMT",
    "--ignore-submodules",
    "-z",
  );
}

/** Copy files from the index to a directory without touching the index or the working tree. */
function exportStaged(directory: string, paths: readonly string[]) {
  // The checkers expect the committed line endings, whatever this checkout prefers.
  const endings = ["-c", "core.autocrlf=false", "-c", "core.eol=lf"];

  execFileSync("git", [...endings, "checkout-index", "-z", "--stdin", `--prefix=${directory}/`], {
    input: `${paths.join("\0")}\0`,
  });
}

/** Find a checker installed in this checkout. */
function locate({ name }: Checker) {
  const path = resolve("node_modules", name, "bin", name);

  if (!existsSync(path)) {
    throw Error(`${name} is not installed. Run \`bun install\`, then commit again.`);
  }

  return path;
}

/** Run one checker over the exported files and return whether they pass. */
function passes(checker: Checker, directory: string, exclusions: readonly string[]) {
  const { status } = spawnSync(
    process.execPath,
    // The export may hold a staged `bunfig.toml`, which must not run code in this hook.
    [...launchArguments, locate(checker), ...checker.options, ...exclusions],
    {
      cwd: directory,
      stdio: "inherit",
    },
  );

  return status === 0;
}

/** Exclude a file that is present only to configure the checkers. */
function exclude(path: string) {
  return `!${path}`;
}

/** Check the exported files with both tools, so one commit attempt shows every problem. */
function checkExported(directory: string, exclusions: readonly string[]) {
  const linted = passes(linter, directory, []);

  const formatted = passes(formatter, directory, exclusions);

  return linted && formatted;
}

/** List the staged configuration files that this commit leaves alone. */
function unchangedConfiguration(paths: readonly string[]) {
  /** The commit records no change to this file. */
  function isUnchanged(path: string) {
    return !paths.includes(path);
  }

  return readPaths("ls-files", "-z", "--", ...configuration).filter(isUnchanged);
}

/** Export the staged files with their configuration and check them outside the checkout. */
function checkPaths(paths: readonly string[]) {
  const support = unchangedConfiguration(paths);

  const directory = mkdtempSync(join(tmpdir(), "tessera-staged-"));

  try {
    exportStaged(directory, [...paths, ...support]);

    return checkExported(directory, support.map(exclude));
  } finally {
    rmSync(directory, {
      recursive: true,
      force: true,
    });
  }
}

/**
 * Lint and format-check exactly what the next commit would record.
 * @returns True when the staged files pass or there are none.
 */
export function checkStaged() {
  const paths = stagedPaths();

  const passed = paths.length === 0 || checkPaths(paths);

  if (!passed) {
    console.error("pre-commit: fix the staged content above, stage the fix and commit again.");
  }

  return passed;
}
