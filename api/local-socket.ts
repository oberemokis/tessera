import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import { chmod, link, lstat, readdir, realpath, unlink } from "node:fs/promises";
import type { Server } from "node:http";
import { createConnection } from "node:net";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { hasCode, listen, LocalServerError, stop } from "./local-http.ts";

/** Create a local server error that reports unsafe socket conditions. */
const unsafe = () =>
  new LocalServerError({
    reason: "unsafe",
  });

/** List paths from the filesystem root through the supplied directory. */
function ancestors(directory: string) {
  const paths = [directory];

  while (directory !== "/") {
    directory = dirname(directory);

    paths.unshift(directory);
  }

  return paths;
}

/** The socket directory must belong to this user and deny access to everyone else. */
function privateLeaf(info: Stats, owned: boolean) {
  return owned && (info.mode & 0o777) === 0o700;
}

/** Trust only root or the effective user to control entries on the path to the socket. */
function trustedAncestor(info: Stats, owned: boolean) {
  /** Reject an ancestor controlled by a different unprivileged user. */
  function hasForeignOwner() {
    return !owned && info.uid !== 0;
  }

  if (hasForeignOwner()) {
    return false;
  }

  // The sticky bit prevents other writers from replacing this user's entry in a shared ancestor.
  return (info.mode & 0o022) === 0 || (info.mode & 0o1000) !== 0;
}

/** Reject links and other non-directories before applying the path-specific ownership rule. */
async function checkDirectory(path: string, permits: typeof privateLeaf) {
  const info = await lstat(path);

  const owned = info.uid === process.geteuid?.();

  if (!info.isDirectory()) {
    throw unsafe();
  }

  if (!permits(info, owned)) {
    throw unsafe();
  }
}

/** Validate ownership, permissions, and path resolution, rejecting access control entries on macOS. */
async function privateDirectory(directory: string) {
  const paths = ancestors(directory);

  for (const path of paths) {
    await checkDirectory(path, path === directory ? privateLeaf : trustedAncestor);
  }

  if ((await realpath(directory)) !== directory) {
    throw unsafe();
  }

  if (process.platform !== "darwin") {
    return;
  }

  // macOS prints one additional line per ACL entry, even on mode 0700 directories.
  const { stdout } = await promisify(execFile)("/bin/ls", ["-lde", ...paths], {
    env: {
      LC_ALL: "C",
    },
    timeout: 3000,
  });

  if (stdout.trimEnd().split("\n").length !== paths.length) {
    throw unsafe();
  }
}

/** Read metadata without following symbolic links, returning null only for missing paths. */
async function entry(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (hasCode(error, "ENOENT")) {
      return null;
    }

    throw error;
  }
}

/** Match a socket against the expected device and inode. */
function sameSocket(
  info:
    /** Callers supply an existing entry's metadata for socket identity comparison. */
    | Stats
    /** Callers supply null when the filesystem entry is missing. */
    | null,
  expected: Stats,
) {
  return info?.isSocket() && info.dev === expected.dev && info.ino === expected.ino;
}

/** Unlink the path only if its socket matches the expected device and inode. */
async function removeOwned(path: string, expected: Stats) {
  if (sameSocket(await entry(path), expected)) {
    await unlink(path);
  }
}

/** Accept only connection refusal and report connections or one-second timeouts as busy. */
function probe(path: string) {
  return new Promise<void>(
    /** Attempt a socket connection with a one-second timeout to detect active listeners. */
    function probeSocketLiveness(resolve, reject) {
      const socket = createConnection(path);

      /** Destroy the probe connection and report the socket as busy. */
      function busy() {
        socket.destroy();

        reject(
          new LocalServerError({
            reason: "busy",
          }),
        );
      }

      socket.once("connect", busy);

      socket.setTimeout(1000, busy);

      socket.once(
        "error",
        /** Accept connection refusal and report every other connection error as unsafe. */
        function classifyProbeError(error) {
          if (hasCode(error, "ECONNREFUSED")) {
            resolve();
          } else {
            reject(unsafe());
          }
        },
      );
    },
  );
}

// Keep the draft no longer than the public socket, even for five-digit ports.

/** Build a short temporary socket name prefix from the port. */
function draftPrefix(port: number) {
  return `.t${port}-`;
}

/** Return null for single-link sockets; otherwise require a matching private draft. */
async function interruptedDraft(path: string, port: number, socket: Stats) {
  if (socket.nlink === 1) {
    return null;
  }

  /** The socket's link count differs from two or its permissions differ from 0600. */
  function hasWrongLinksOrMode() {
    return socket.nlink !== 2 || (socket.mode & 0o777) !== 0o600;
  }

  if (hasWrongLinksOrMode()) {
    throw unsafe();
  }

  // A crash between link and unlink leaves two names for the same socket.
  const directory = dirname(path);

  const prefix = draftPrefix(port);

  for (const name of await readdir(directory)) {
    /** The name lacks the required port prefix or a valid ten-character suffix. */
    function hasInvalidDraftName() {
      return !name.startsWith(prefix) || !/^[\w-]{10}$/.test(name.slice(prefix.length));
    }

    if (hasInvalidDraftName()) {
      continue;
    }

    const draft = join(directory, name);
    if (sameSocket(await entry(draft), socket)) {
      return draft;
    }
  }

  throw unsafe();
}

/** Remove only user-owned sockets that refuse connections, including any verified leftover draft. */
async function reclaim(path: string, port: number) {
  const info = await entry(path);
  if (!info) {
    return;
  }

  /** The entry is not a socket or the effective user lacks ownership. */
  const isForeignOrNonSocket = () => !info.isSocket() || info.uid !== process.geteuid?.();

  if (isForeignOrNonSocket()) {
    throw unsafe();
  }

  const draft = await interruptedDraft(path, port, info);

  await probe(path);

  if (draft) {
    await removeOwned(draft, info);
  }

  await removeOwned(path, info);
}

/** Hard-link the mode 0600 socket and roll back if draft removal fails. */
async function publish(draft: string, path: string) {
  await chmod(draft, 0o600);

  const identity = await lstat(draft);

  // libuv unlinks its bind pathname on close. Never let it own the public name.
  await link(draft, path);

  try {
    await unlink(draft);
  } catch (error) {
    await removeOwned(path, identity);

    throw error;
  }

  return identity;
}

/** Only the current port lease holder can probe and publish its Unix socket. */
export async function unixSocket(server: Server, directory: string, port: number) {
  const path = join(directory, `tessera-${port}.sock`);

  const draft = join(directory, draftPrefix(port) + randomBytes(7).toString("base64url"));

  /** The directory needs resolution, contains NUL or newline, or the path reaches 104 bytes. */
  function hasInvalidSocketPath() {
    return (
      resolve(directory) !== directory || /[\0\n]/.test(directory) || Buffer.byteLength(path) >= 104
    );
  }

  if (hasInvalidSocketPath()) {
    throw new LocalServerError({
      reason: "invalid",
    });
  }

  await privateDirectory(directory);

  await reclaim(path, port);

  await listen(server, {
    path: draft,
  });

  try {
    const identity = await publish(draft, path);

    /** Stop the server, then remove only the socket matching the published identity. */
    const close = async () => {
      await stop(server);

      await removeOwned(path, identity);
    };

    return {
      path,
      close,
    };
  } catch (error) {
    await stop(server);

    throw error;
  }
}
