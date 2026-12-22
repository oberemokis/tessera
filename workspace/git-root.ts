import { execFile } from "node:child_process";
import { lstat, realpath, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

/**
 * Start Git with a restricted environment and piped standard streams.
 * @param cwd Working directory of the target checkout.
 * @param args Git subcommand and arguments in execution order.
 * @returns A promise for stdout and stderr with a child handle for interactive input.
 */
export function gitCommand(cwd: string, ...args: string[]) {
  return execute("git", ["-c", "core.fsmonitor=false", ...args], {
    cwd,
    timeout: args.includes("add") ? 30000 : 10000,
    // Ignore inherited repository selectors, alternate indexes and user aliases.
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_OPTIONAL_LOCKS: "0",
    },
  });
}

/**
 * Read Git output without inheriting repository selectors.
 * @param cwd Working directory of the target checkout.
 * @param args Git subcommand and arguments in execution order.
 * @returns Untrimmed stdout; the promise rejects on command failure.
 */
export async function git(cwd: string, ...args: string[]) {
  return (await gitCommand(cwd, ...args)).stdout;
}

/** Read Git's checkout root, common directory, and administration directory, rejecting ambiguous output. */
async function checkout(path: string) {
  const output = await git(
    path,
    "rev-parse",
    "--path-format=absolute",
    "--show-toplevel",
    "--git-common-dir",
    "--absolute-git-dir",
  );

  const paths = output.split("\n");

  const [top, common, admin] = paths;
  if (!top) {
    throw Error("Ambiguous checkout");
  }

  if (!common) {
    throw Error("Ambiguous checkout");
  }

  if (!admin) {
    throw Error("Ambiguous checkout");
  }

  /** Reject extra path components and unterminated Git output. */
  function hasExactTerminator() {
    return paths.length === 4 && paths[3] === "";
  }

  if (!hasExactTerminator()) {
    throw Error("Ambiguous checkout");
  }

  return {
    top,
    common,
    admin,
  };
}

/**
 * Reject relative paths, lexical aliases and symlink traversal.
 * @param path Absolute filesystem path to validate.
 * @returns The original path if it matches its real path; otherwise rejects.
 */
async function canonical(path: string) {
  // Reject lexical aliases before resolving a symlink followed by "..".

  /** Absolute normalization or filesystem resolution changes the supplied path. */
  async function isNoncanonicalPath() {
    return resolve(path) !== path || (await realpath(path)) !== path;
  }

  if (await isNoncanonicalPath()) {
    throw Error("Noncanonical path");
  }

  return path;
}

/** Trusted main checkout and filesystem identity captured at registration. */
export async function identify(path: string) {
  const root = await canonical(path);

  const { top, common, admin } = await checkout(root);

  /** Git reports another root or either Git directory differs from the requested root's .git. */
  function isNotMainCheckout() {
    return top !== root || common !== join(root, ".git") || admin !== common;
  }

  if (isNotMainCheckout()) {
    throw Error("Expected main checkout");
  }

  const metadata = await lstat(common, {
    bigint: true,
  });
  if (!metadata.isDirectory()) {
    throw Error("Invalid Git directory");
  }

  return Object.freeze({
    root,
    common,
    device: metadata.dev,
    inode: metadata.ino,
  });
}

/** Receive the main checkout root and common Git directory's path, device, and inode. */
type Registration = Awaited<ReturnType<typeof identify>>;

/** Reject linked checkouts with invalid administration paths, missing registration, or inconsistent Git pointers. */
async function verifyLinked(project: Registration, top: string, admin: string) {
  const pointer = join(top, ".git");

  const { common, root } = project;

  /** The administration path resolves elsewhere or falls outside the common Git worktrees directory. */
  async function hasInvalidAdministrationPath() {
    return !admin.startsWith(join(common, "worktrees") + "/") || (await realpath(admin)) !== admin;
  }

  if (await hasInvalidAdministrationPath()) {
    throw Error("Invalid administration path");
  }

  if (!(await lstat(pointer)).isFile()) {
    throw Error("Invalid pointer");
  }

  // The common Git directory alone does not distinguish a copied .git file.
  const entries = await git(root, "worktree", "list", "--porcelain", "-z");
  if (!entries.split("\0").includes(`worktree ${top}`)) {
    throw Error("Unknown worktree");
  }

  const actual = await readFile(join(admin, "gitdir"), "utf8");
  if (actual !== pointer + "\n") {
    throw Error("Mismatched worktree");
  }
}

/** Verify both the current registration and the caller's checkout before provisioning. */
export async function verifyCheckout(project: Registration, start: string) {
  const current = await identify(project.root);

  /** The common Git directory's device, inode, or path differs from registration. */
  function hasChangedRegistration() {
    return (
      current.device !== project.device ||
      current.inode !== project.inode ||
      current.common !== project.common
    );
  }

  if (hasChangedRegistration()) {
    throw Error("Registration changed");
  }

  const path = await canonical(start);

  const { top, common, admin } = await checkout(path);

  /** The starting path names neither the checkout root nor a descendant. */
  function isOutsideCheckout() {
    return path !== top && !path.startsWith(top + "/");
  }

  if (isOutsideCheckout()) {
    throw Error("Outside checkout");
  }

  if (common !== project.common) {
    throw Error("Foreign checkout");
  }

  if (top !== project.root) {
    await verifyLinked(project, top, admin);
  }

  return admin;
}

/** Require a root-level exclusion and an index free of local files. */
export async function verifyIgnore(root: string) {
  const path = ".tessera/local/";

  const rule = await git(root, "check-ignore", "--no-index", "-v", path);
  if (!/^\.gitignore:\d+:\/\.tessera\/local\/\t\.tessera\/local\/\n$/u.test(rule)) {
    throw Error("Missing root exclusion");
  }

  if (await git(root, "ls-files", "-z", "--", ":(icase,literal).tessera/local")) {
    throw Error("Tracked local files");
  }
}
