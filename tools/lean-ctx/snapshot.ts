import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import { dirname, join } from "node:path";
import { admitted } from "./policy.ts";

const fileLimit = 4 * 1024 * 1024;
const snapshotLimit = 64 * 1024 * 1024;

/** Git's NUL separators preserve spaces and newlines in filenames. */
function listedFiles(root: string, flags: "-co" | "-ci") {
  const listing = execFileSync("git", ["ls-files", flags, "--exclude-standard", "-z"], {
    cwd: root,
    timeout: 15_000,
    maxBuffer: snapshotLimit,
    stdio: ["ignore", "pipe", "ignore"],
  });

  // Never turn a malformed name into a different worktree path.
  const decoder = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  });

  return new Set(decoder.decode(listing).split("\0"));
}

/** A tracked file can also match an ignore rule, even with --exclude-standard. */
function approvedFiles(root: string) {
  const candidates = listedFiles(root, "-co");
  const ignored = listedFiles(root, "-ci");

  /** Exclude tracked exceptions before opening any worktree file. */
  function approved(path: string) {
    return !ignored.has(path) && admitted(path);
  }

  return Array.from(candidates).filter(approved);
}

/**
 * Pin each Linux parent while resolving the next component, like openat with O_NOFOLLOW.
 * @param parent Checkout root or a reference to a held parent directory in /proc/self/fd.
 * @param parts Approved relative path split into components.
 * @param index Next component to open.
 * @returns The caller-owned file descriptor, with all intermediate descriptors closed.
 */
function openLinux(parent: string, parts: readonly string[], index: number): number {
  const part = parts[index];
  if (!part) {
    throw Error("Missing source component");
  }

  const path = join(parent, part);
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW;
  if (index === parts.length - 1) {
    return openSync(path, flags | constants.O_NONBLOCK);
  }

  const directory = openSync(path, flags | constants.O_DIRECTORY);
  try {
    return openLinux(`/proc/self/fd/${directory}`, parts, index + 1);
  } finally {
    closeSync(directory);
  }
}

/**
 * Enforce the parent-link restriction at open time, even after a directory swap.
 * @param root Resolved checkout root.
 * @param path Approved relative Git path.
 * @returns A descriptor the caller must verify and close.
 */
function openSource(root: string, path: string) {
  if (process.platform === "darwin") {
    // Darwin's O_NOFOLLOW_ANY rejects symlinks in every component and excludes O_NOFOLLOW.
    const noFollowAny = 0x20000000;
    return openSync(join(root, path), constants.O_RDONLY | noFollowAny | constants.O_NONBLOCK);
  }

  if (process.platform === "linux") {
    return openLinux(root, path.split("/"), 0);
  }

  throw Error("Unsupported platform for scoped research");
}

/** Ignore links and non-regular files before opening a potentially blocking source. */
function regularSource(info: BigIntStats | undefined): info is BigIntStats {
  return info?.isFile() === true && info.nlink === 1n;
}

/** Skip deleted entries and replaced parents, which may still be in the Git index. */
function sourceInfo(root: string, path: string) {
  const parts = path.split("/");
  let parent = root;

  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part);
    const directory = lstatSync(parent, {
      throwIfNoEntry: false,
    });

    if (!directory?.isDirectory()) {
      return;
    }
  }

  const info = lstatSync(join(root, path), {
    bigint: true,
    throwIfNoEntry: false,
  });

  return regularSource(info) ? info : undefined;
}

/** Only the inspected inode may supply bytes, and never through a second hard link. */
function sameSource(current: BigIntStats, expected: BigIntStats) {
  return regularSource(current) && current.dev === expected.dev && current.ino === expected.ino;
}

/** Recheck the descriptor on both sides of the bounded read. */
function verifySource(fd: number, expected: BigIntStats) {
  const current = fstatSync(fd, {
    bigint: true,
  });

  if (!sameSource(current, expected)) {
    throw Error("Source changed during copy");
  }
}

/**
 * Probe one byte past the remaining allowance, including when a file grows after stat.
 * @param fd Verified source descriptor positioned at the start of the file.
 * @param buffer Reusable storage with room for one extra byte.
 * @param limit Smaller of the per-file and remaining total byte limits.
 * @returns A view valid until the next read, or throws on overflow.
 */
function readSource(fd: number, buffer: Buffer, limit: number) {
  let length = 0;
  while (length <= limit) {
    const count = readSync(fd, buffer, length, limit + 1 - length, null);
    if (count === 0) {
      return buffer.subarray(0, length);
    }

    length += count;
  }

  throw Error("Source exceeds research budget");
}

/** Close the source before publishing any of its bytes to the private copy. */
function capture(root: string, path: string, buffer: Buffer, remaining: number) {
  const info = sourceInfo(root, path);
  if (!info) {
    return;
  }

  const fd = openSource(root, path);
  try {
    verifySource(fd, info);
    const bytes = readSource(fd, buffer, Math.min(remaining, fileLimit));
    verifySource(fd, info);

    return bytes;
  } finally {
    closeSync(fd);
  }
}

/** Populate a fresh, private destination from current worktree bytes. Discard it on any failure. */
export function snapshot(root: string, destination: string) {
  const buffer = Buffer.alloc(fileLimit + 1);
  let remaining = snapshotLimit;

  for (const path of approvedFiles(root)) {
    const bytes = capture(root, path, buffer, remaining);
    if (!bytes) {
      continue;
    }

    const target = join(destination, path);
    mkdirSync(dirname(target), {
      recursive: true,
    });
    writeFileSync(target, bytes, {
      flag: "wx",
    });

    remaining -= bytes.length;
  }
}
