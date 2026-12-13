import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import { chmod, link, lstat, readdir, realpath, unlink } from "node:fs/promises";
import type { Server } from "node:http";
import { createConnection } from "node:net";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { hasCode, listen, LocalServerError, stop } from "./local-http.ts";

const unsafe = () => new LocalServerError({ reason: "unsafe" });

function ancestors(directory: string) {
  const paths = [directory];

  while (directory !== "/") {
    directory = dirname(directory);
    paths.unshift(directory);
  }

  return paths;
}

async function checkDirectory(path: string, privateLeaf: boolean) {
  const info = await lstat(path);
  const owned = info.uid === process.geteuid?.();
  if (!info.isDirectory()) throw unsafe();

  if (privateLeaf) {
    if (!owned || (info.mode & 0o777) !== 0o700) throw unsafe();
    return;
  }

  // A sticky directory such as /tmp protects its users' entries from replacement.
  if (!owned && info.uid !== 0) throw unsafe();
  if (info.mode & 0o022 && !(info.mode & 0o1000)) throw unsafe();
}

async function privateDirectory(directory: string) {
  const paths = ancestors(directory);
  for (const path of paths) await checkDirectory(path, path === directory);

  if ((await realpath(directory)) !== directory) throw unsafe();
  if (process.platform !== "darwin") return;

  // macOS prints one additional line per ACL entry, even on mode 0700 directories.
  const { stdout } = await promisify(execFile)("/bin/ls", ["-lde", ...paths], {
    env: { LC_ALL: "C" },
    timeout: 3000,
  });

  if (stdout.trimEnd().split("\n").length !== paths.length) throw unsafe();
}

async function entry(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;

    throw error;
  }
}

function sameSocket(info: Stats | null, expected: Stats) {
  return info?.isSocket() && info.dev === expected.dev && info.ino === expected.ino;
}

async function removeOwned(path: string, expected: Stats) {
  if (sameSocket(await entry(path), expected)) await unlink(path);
}

function probe(path: string) {
  return new Promise<void>((resolve, reject) => {
    const socket = createConnection(path);

    function busy() {
      socket.destroy();
      reject(new LocalServerError({ reason: "busy" }));
    }

    socket.once("connect", busy);
    socket.setTimeout(1000, busy);
    socket.once("error", (error) => {
      if (hasCode(error, "ECONNREFUSED")) resolve();
      else reject(unsafe());
    });
  });
}

// Keep the draft no longer than the public socket, even for five-digit ports.
function draftPrefix(port: number) {
  return `.t${port}-`;
}

async function interruptedDraft(path: string, port: number, socket: Stats) {
  if (socket.nlink === 1) return null;
  if (socket.nlink !== 2 || (socket.mode & 0o777) !== 0o600) throw unsafe();

  // A crash between link and unlink leaves two names for the same socket.
  const directory = dirname(path);
  const prefix = draftPrefix(port);
  for (const name of await readdir(directory)) {
    if (!name.startsWith(prefix) || !/^[\w-]{10}$/.test(name.slice(prefix.length))) continue;

    const draft = join(directory, name);
    if (sameSocket(await entry(draft), socket)) return draft;
  }

  throw unsafe();
}

async function reclaim(path: string, port: number) {
  const info = await entry(path);
  if (!info) return;
  if (!info.isSocket() || info.uid !== process.geteuid?.()) throw unsafe();

  const draft = await interruptedDraft(path, port, info);
  await probe(path);

  if (draft) await removeOwned(draft, info);
  await removeOwned(path, info);
}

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

  if (
    resolve(directory) !== directory ||
    /[\0\n]/.test(directory) ||
    Buffer.byteLength(path) >= 104
  ) {
    throw new LocalServerError({ reason: "invalid" });
  }

  await privateDirectory(directory);
  await reclaim(path, port);
  await listen(server, { path: draft });

  try {
    const identity = await publish(draft, path);
    const close = async () => {
      await stop(server);
      await removeOwned(path, identity);
    };

    return { path, close };
  } catch (error) {
    await stop(server);
    throw error;
  }
}
