import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath, rename, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";

/** Caller supplies a freshly verified private workspace state directory. */
export type Target = { readonly state: string; readonly projectId: string; readonly runId: string };

/** Hash opaque keys to avoid path traversal and case-folded ID collisions. */
export function statusPath(target: Target) {
  const key = JSON.stringify([target.projectId, target.runId]);
  const id = createHash("sha256").update(key).digest("hex");

  return join(target.state, `run-${id}.json`);
}

async function checkDirectory(path: string) {
  const info = await lstat(path);

  if (
    (await realpath(path)) !== path ||
    !info.isDirectory() ||
    info.uid !== process.geteuid?.() ||
    info.mode & 0o077
  )
    throw Error("Unsafe state directory");
}

function absent(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** Missing files and incomplete JSON can be rebuilt. Unsafe entries fail closed. */
export async function readFileStatus(target: Target) {
  await checkDirectory(target.state);
  const path = statusPath(target);
  const info = await lstat(path).catch((error) => {
    if (absent(error)) return null;
    throw error;
  });

  if (!info) return null;
  if (!info.isFile() || info.nlink !== 1 || info.uid !== process.geteuid?.() || info.mode & 0o077)
    throw Error("Unsafe status file");

  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

async function writeContents(file: FileHandle, text: string) {
  await file.writeFile(text);
}

/** Publish a complete snapshot with one same-directory rename. */
export async function replaceStatus(target: Target, text: string, write = writeContents) {
  const path = statusPath(target);
  const temporary = path + "." + randomUUID();
  const file = await open(temporary, "wx", 0o600);

  try {
    try {
      await write(file, text);
      await file.sync();
    } finally {
      await file.close();
    }

    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}
