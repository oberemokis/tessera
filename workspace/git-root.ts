import { execFile } from "node:child_process";
import { lstat, realpath, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

/** A piped Git child for interactive operations, with the same restricted environment. */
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

/** Run trusted workspace operations without inherited Git selectors. */
export async function git(cwd: string, ...args: string[]) {
  return (await gitCommand(cwd, ...args)).stdout;
}

async function checkout(path: string) {
  const output = await git(
    path,
    "rev-parse",
    "--path-format=absolute",
    "--show-toplevel",
    "--git-common-dir",
    "--absolute-git-dir",
  );
  const [top, common, admin, ...tail] = output.split("\n");

  if (!top || !common || !admin || tail.length !== 1 || tail[0] !== "")
    throw Error("Ambiguous checkout");

  return { top, common, admin };
}

async function canonical(path: string) {
  // Reject lexical aliases before resolving a symlink followed by "..".
  if (resolve(path) !== path || (await realpath(path)) !== path) throw Error("Noncanonical path");

  return path;
}

/** Trusted main checkout and filesystem identity captured at registration. */
export async function identify(path: string) {
  const root = await canonical(path);

  const { top, common, admin } = await checkout(root);
  if (top !== root || common !== join(root, ".git") || admin !== common)
    throw Error("Expected main checkout");

  const metadata = await lstat(common, { bigint: true });
  if (!metadata.isDirectory()) throw Error("Invalid Git directory");

  return Object.freeze({ root, common, device: metadata.dev, inode: metadata.ino });
}

type Registration = Awaited<ReturnType<typeof identify>>;

async function verifyLinked(project: Registration, top: string, admin: string) {
  const pointer = join(top, ".git");
  const { common, root } = project;

  if (!admin.startsWith(join(common, "worktrees") + "/") || (await realpath(admin)) !== admin)
    throw Error("Invalid administration path");
  if (!(await lstat(pointer)).isFile()) throw Error("Invalid pointer");

  // The common Git directory alone does not distinguish a copied .git file.
  const entries = await git(root, "worktree", "list", "--porcelain", "-z");
  if (!entries.split("\0").includes(`worktree ${top}`)) throw Error("Unknown worktree");

  const actual = await readFile(join(admin, "gitdir"), "utf8");
  if (actual !== pointer + "\n") throw Error("Mismatched worktree");
}

/** Verify both the current registration and the caller's checkout before provisioning. */
export async function verifyCheckout(project: Registration, start: string) {
  const current = await identify(project.root);
  if (
    current.device !== project.device ||
    current.inode !== project.inode ||
    current.common !== project.common
  )
    throw Error("Registration changed");

  const path = await canonical(start);

  const { top, common, admin } = await checkout(path);
  if (path !== top && !path.startsWith(top + "/")) throw Error("Outside checkout");
  if (common !== project.common) throw Error("Foreign checkout");

  if (top !== project.root) await verifyLinked(project, top, admin);

  return admin;
}

/** Require a root-level exclusion and an index free of local files. */
export async function verifyIgnore(root: string) {
  const path = ".tessera/local/";
  const rule = await git(root, "check-ignore", "--no-index", "-v", path);
  if (!/^\.gitignore:\d+:\/\.tessera\/local\/\t\.tessera\/local\/\n$/u.test(rule))
    throw Error("Missing root exclusion");

  if (await git(root, "ls-files", "-z", "--", ":(icase,literal).tessera/local"))
    throw Error("Tracked local files");
}
