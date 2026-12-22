import { execFile } from "node:child_process";
import { lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { Data, Effect } from "effect";
import { identify, verifyCheckout, verifyIgnore } from "./git-root.ts";
import { hasNodeCode } from "../node-error.ts";

/**
 * Check a workspace file without following symlinks or accepting additional hard links.
 * @param info Metadata from lstat for the entry itself.
 * @returns True only for a regular file with one link.
 */
export function isSingleLinkFile(info: import("node:fs").Stats) {
  return info.isFile() && info.nlink === 1;
}

/** Callers receive an unsafe workspace error when registration or provisioning fails. */
class UnsafeWorkspace extends Data.TaggedError("UnsafeWorkspace") {}

/** Create a fresh unsafe workspace error without the underlying cause. */
function unsafe() {
  return new UnsafeWorkspace();
}

const execute = promisify(execFile);

/** Skip Linux, reject extended access control lists on macOS, and reject other platforms. */
async function verifyAcl(path: string) {
  if (process.platform === "linux") {
    return;
  }

  if (process.platform !== "darwin") {
    throw Error("Unsupported platform");
  }

  // macOS extended ACLs can grant access independently of mode bits.
  const { stdout } = await execute("/bin/ls", ["-lde", path], {
    env: {
      LC_ALL: "C",
    },
  });
  if (stdout.trimEnd().includes("\n")) {
    throw Error("Extended ACL");
  }
}

/** File metadata needed to decide whether a directory is safe to use. */
type DirectoryInfo = {
  /** Numeric user ID of the directory owner. */
  uid: number;

  /** File mode including owner, group and other permission bits. */
  mode: number;
};

/** Effective user ID used to verify ownership. */
type Owner =
  /** Require this numeric user ID. */
  | number
  /** Fail closed on platforms without a user ID. */
  | undefined;

/** Require owner access and reject every permission forbidden by the directory policy. */
function permitsMode(info: DirectoryInfo, owner: Owner, forbidden: number) {
  return info.uid === owner && (info.mode & forbidden) === 0 && (info.mode & 0o700) === 0o700;
}

/** State and managed worktrees are accessible only to their owner. */
export function permitsPrivateDirectory(info: DirectoryInfo, owner: Owner) {
  return permitsMode(info, owner, 0o077);
}

/** A checkout can be readable by others but only its owner may write. */
function permitsCheckoutDirectory(info: DirectoryInfo, owner: Owner) {
  return permitsMode(info, owner, 0o022);
}

/** Select the named permission policy for callers of the original directory API. */
function directoryPolicy(privateOnly: boolean) {
  return privateOnly ? permitsPrivateDirectory : permitsCheckoutDirectory;
}

/** Check owner and mode bits without reading the filesystem or its ACLs. */
export function permitsDirectory(info: DirectoryInfo, owner: Owner, privateOnly: boolean) {
  return directoryPolicy(privateOnly)(info, owner);
}

/** Reject links, insufficient owner permissions and extended ACLs under the selected policy. */
async function checkDirectory(path: string, permits: typeof permitsPrivateDirectory) {
  const info = await lstat(path);

  /** Never consider a mode check sufficient for a non-directory. */
  function isNotPermittedDirectory() {
    return !info.isDirectory() || !permits(info, process.geteuid?.());
  }

  if (isNotPermittedDirectory()) {
    throw Error("Invalid owner or directory");
  }

  await verifyAcl(path);
}

/** Check owner, mode and ACL using the original public policy selector. */
export function verifyDirectory(path: string, privateOnly: boolean) {
  return checkDirectory(path, directoryPolicy(privateOnly));
}

/** Verify checkout ownership without requiring owner-only read access. */
export function verifyCheckoutDirectory(path: string) {
  return checkDirectory(path, permitsCheckoutDirectory);
}

/** Reject any group or other access to a private state or worktree directory. */
function verifyPrivateDirectory(path: string) {
  return checkDirectory(path, permitsPrivateDirectory);
}

/** Return true for missing paths, false after successful verification, and propagate other errors. */
async function missing(path: string, verify: typeof verifyCheckoutDirectory) {
  try {
    await verify(path);

    return false;
  } catch (error) {
    if (hasNodeCode(error, "ENOENT")) {
      return true;
    }

    throw error;
  }
}

/** Inspect all existing paths before creating anything; a later unsafe sibling vetoes the whole plan. */
async function missingDirectories(parent: string, privatePaths: readonly string[]) {
  const pending: string[] = [];

  if (await missing(parent, verifyCheckoutDirectory)) {
    pending.push(parent);
  }

  for (const path of privatePaths) {
    if (await missing(path, verifyPrivateDirectory)) {
      pending.push(path);
    }
  }

  return pending;
}

/** Create directories in parent-first order and verify each before using it as a parent. */
async function createDirectories(pending: readonly string[]) {
  for (const path of pending) {
    await mkdir(path, {
      mode: 0o700,
    });

    await verifyPrivateDirectory(path);
  }
}

/** Verify directories and ignore rules, create missing directories privately, and return immutable workspace paths. */
async function prepare(root: string) {
  const parent = join(root, ".tessera");

  const local = join(parent, "local");

  const state = join(local, "state");

  const worktrees = join(local, "worktrees");

  const pending = await missingDirectories(parent, [local, state, worktrees]);

  // A checkout without the ignore rule must stay untouched.
  await verifyIgnore(root);

  await createDirectories(pending);

  return Object.freeze({
    root,
    local,
    state,
    worktrees,
  });
}

/** Register a trusted, canonical main checkout before reading private overrides. */
export function registerProject(path: string) {
  /** Identify the trusted canonical main checkout for the supplied path. */
  function identifyProject() {
    return identify(path);
  }

  return Effect.tryPromise({
    try: identifyProject,
    catch: unsafe,
  });
}

/** Derive shared paths from the verified main checkout, never from a task's cwd. */
export function provision(project: Awaited<ReturnType<typeof identify>>, start: string) {
  /** Verify the checkout, project root, and common Git directory before preparing workspace paths. */
  async function prepareVerifiedCheckout() {
    await verifyCheckout(project, start);

    await verifyCheckoutDirectory(project.root);

    await verifyCheckoutDirectory(project.common);

    return prepare(project.root);
  }

  return Effect.tryPromise({
    try: prepareVerifiedCheckout,
    catch: unsafe,
  });
}
