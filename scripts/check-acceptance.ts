import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Schema as S } from "effect";
import { inherit, readCheckout } from "../acceptance-environment.ts";
import { sha256 } from "../digest.ts";
import { decodeMatrix, decodeRecord, type Row } from "../evaluation/acceptance.ts";
import {
  casesOf,
  describeSummary,
  type Execution,
  isRefused,
  judgeMatrix,
  matrixPath,
  mayChangeLater,
  type ReadRecord,
  type ReportedFile,
  type Summary,
  vitestArguments,
} from "./acceptance-check.ts";
import { TestReport } from "./test-report.ts";

/** Name the repository by its real path, because Vitest reports real paths. */
const root = realpathSync(join(import.meta.dirname, ".."));

/** Pass only these variables to child processes, so that no credential of the caller gets there. */
const inheritedVariables = [
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "DOCKER_HOST",
  "DOCKER_CONTEXT",
  "DOCKER_CONFIG",
  "VITEST_MAX_WORKERS",
  "TESSERA_TEST_ORCA",
];

/** Hold the two commits of one check. */
type Commits = {
  /** Name the commit that is checked out. */
  readonly head: string;

  /** Name the commit that the matrix describes. */
  readonly tested: string;
};

/** Reject a report that Vitest did not finish writing. */
const decodeReport = S.decodeUnknownSync(S.fromJsonString(TestReport));

/**
 * Run Git in the repository.
 * @param args Command of Git with its options.
 * @returns The output as Git wrote it. A failure throws.
 */
function git(...args: string[]) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    env: inherit(inheritedVariables),
  });
}

/** Recognize a path, because the text after the last zero byte is empty. */
function isPath(part: string) {
  return part !== "";
}

/**
 * Separate paths that Git ends with a zero byte, which keeps unusual names intact.
 * @param output Output of a Git command with the option `-z`.
 * @returns The paths in the order of Git.
 */
function splitPaths(output: string) {
  return output.split("\0").filter(isPath);
}

/** Find the commit of a checkout without changes. With changes its cases would not prove a commit. */
function requireCleanCommit() {
  const { revision, changes } = readCheckout(root);

  if (changes !== "") {
    throw Error("The checkout has changes. Commit or remove them first");
  }

  return revision;
}

/** Find the full ID of a commit. An unknown name throws. */
function resolveCommit(name: string) {
  return git("rev-parse", "--verify", `${name}^{commit}`).trim();
}

/** List the files that differ between both commits. */
function listChanges({ head, tested }: Commits) {
  // With rename detection a file that moved into `docs/` would hide its old path.
  return splitPaths(git("diff-tree", "-r", "-z", "--name-only", "--no-renames", tested, head));
}

/** Recognize a file that must be the same in both commits. */
function mustStay(path: string) {
  return !mayChangeLater(path);
}

/** List the changed files that had to stay the same. */
function listUnexpected(commits: Commits) {
  return listChanges(commits).filter(mustStay);
}

/** Refuse a tested commit whose code differs from the checkout. */
function requireSameCode(commits: Commits) {
  const unexpected = listUnexpected(commits);

  if (unexpected.length > 0) {
    throw Error(`HEAD differs from the tested commit in ${unexpected.join(", ")}`);
  }
}

/** Fix the commits of this check before any case runs. */
function pinCommits(argument: string | undefined): Commits {
  const head = requireCleanCommit();

  const commits = {
    head,
    tested: argument === undefined ? head : resolveCommit(argument),
  };

  requireSameCode(commits);

  return commits;
}

/** Refuse results that were collected while the checkout changed. */
function requireUnchanged({ head }: Commits) {
  if (requireCleanCommit() !== head) {
    throw Error("HEAD moved during the check");
  }
}

/** Run the installed Vitest to its end and return the exit code. */
function runVitest(args: readonly string[]) {
  const { error, status } = spawnSync(
    process.execPath,
    // Without the option Bun would add the variables of an `.env` file to the environment.
    ["run", "--no-env-file", "vitest", "run", ...args],
    {
      cwd: root,
      env: {
        ...inherit(inheritedVariables),
        TESSERA_TEST_POSTGRES: "1",
      },
      // Progress goes to the error output, so the standard output holds only the result.
      stdio: ["ignore", 2, 2],
    },
  );

  if (error) {
    throw error;
  }

  if (status === null) {
    throw Error("A signal stopped Vitest before its end");
  }

  return status;
}

/** Lend a directory that only this user can read, and remove it afterwards. */
function withPrivateDirectory<A>(use: (directory: string) => A) {
  const directory = mkdtempSync(join(tmpdir(), "tessera-acceptance-"));

  try {
    return use(directory);
  } finally {
    rmSync(directory, {
      recursive: true,
      force: true,
    });
  }
}

/** List the cases of a reported file under its path in this repository. */
function listCases(file: ReportedFile) {
  return casesOf(root, file);
}

/** Run the named cases and read how each one ended. */
function executeCases(rows: readonly Row[], tracked: readonly string[]): Execution {
  /** Let Vitest write its report into the directory and read it there. */
  function executeIn(directory: string) {
    const report = join(directory, "report.json");

    const exitCode = runVitest(vitestArguments(rows, tracked, report));

    const { testResults } = decodeReport(readFileSync(report, "utf8"));

    return {
      exitCode,
      cases: testResults.flatMap(listCases),
    };
  }

  return withPrivateDirectory(executeIn);
}

/** Supply the path of the record that a row names, if it names one. */
function recordPathOf({ proof }: Row) {
  return proof.kind === "record" ? [proof.path] : [];
}

/** Collect the paths of every record that the rows name. */
function recordPathsOf(rows: readonly Row[]) {
  return new Set(rows.flatMap(recordPathOf));
}

/** Read one record with the digest of its bytes and everything that the command compares. */
function readRecord(path: string): ReadRecord {
  const bytes = readFileSync(join(root, path));

  return {
    path,
    digest: sha256(bytes),
    ...decodeRecord(bytes.toString()),
  };
}

/** Read the named records that Git tracks. The checker reports every other one as absent. */
function readRecords(rows: readonly Row[], tracked: readonly string[]) {
  const named = recordPathsOf(rows);

  /** Recognize the path of a record that a row names. */
  function isNamed(path: string) {
    return named.has(path);
  }

  return tracked.filter(isNamed).map(readRecord);
}

/** Read the optional name of the tested commit. */
function readArgument() {
  const [commit, ...others] = process.argv.slice(2);

  if (others.length > 0) {
    throw Error("Expected at most one argument: the tested commit");
  }

  return commit;
}

/** Collect fresh results, compare the matrix with them and print what holds. */
function main() {
  const commits = pinCommits(readArgument());

  const { tested } = commits;

  const rows = decodeMatrix(readFileSync(join(root, matrixPath), "utf8"));

  const tracked = splitPaths(git("ls-files", "-z"));

  const { exitCode, cases } = executeCases(rows, tracked);

  const records = readRecords(rows, tracked);

  requireUnchanged(commits);

  const verdict = judgeMatrix(
    rows,
    {
      cases,
      records,
    },
    tested,
  );

  const summary: Summary = {
    tested,
    exitCode,
    rows,
    records,
    verdict,
  };

  console.log(describeSummary(summary));

  if (isRefused(summary)) {
    process.exitCode = 1;
  }
}

main();
