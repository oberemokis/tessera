import { randomUUID } from "node:crypto";
import { sha256 } from "../digest.ts";
import { constants } from "node:fs";
import { lstat, open, realpath, rename, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { missingAsNull } from "../node-error.ts";

/** Caller supplies a freshly verified private workspace state directory. */
export type Target = {
  /** Supply the freshly verified private workspace state directory path. */
  readonly state: string;
  /** Supply the project ID used to derive the status filename. */
  readonly projectId: string;
  /** Supply the run ID that distinguishes status files within the project. */
  readonly runId: string;
};

/**
 * Derive the local status filename without using raw identifiers as path segments.
 * @param target State directory, project ID and run ID.
 * @returns Path under the state directory named by the SHA-256 of the project and run.
 */
export function statusPath(target: Target) {
  const key = JSON.stringify([target.projectId, target.runId]);

  const id = sha256(key);

  return join(target.state, `run-${id}.json`);
}

/** Reject noncanonical paths and require a private directory owned by the effective user. */
async function checkDirectory(path: string) {
  const info = await lstat(path);

  /** The path isn't canonical, isn't a directory, has another owner, or grants non-owner permissions. */
  async function isUnsafeStateDirectory() {
    return (
      (await realpath(path)) !== path ||
      !info.isDirectory() ||
      info.uid !== process.geteuid?.() ||
      info.mode & 0o077
    );
  }

  if (await isUnsafeStateDirectory()) {
    throw Error("Unsafe state directory");
  }
}

/** Missing files and incomplete JSON can be rebuilt. Unsafe entries fail closed. */
export async function readFileStatus(target: Target) {
  await checkDirectory(target.state);

  const path = statusPath(target);

  const info = await lstat(path).catch(missingAsNull);

  if (!info) {
    return null;
  }

  /** The entry lacks regular-file status, exactly one link, effective-user ownership, or owner-only permissions. */
  const isUnsafeStatusFile = () =>
    !info.isFile() || info.nlink !== 1 || info.uid !== process.geteuid?.() || info.mode & 0o077;

  if (isUnsafeStatusFile()) {
    throw Error("Unsafe status file");
  }

  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);

  try {
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

/** Write the supplied status text to the open file. */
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
    /** Ignore temporary file removal errors to preserve the original replacement failure. */
    function ignoreTemporaryFileRemovalFailure() {
      return undefined;
    }

    await unlink(temporary).catch(ignoreTemporaryFileRemovalFailure);

    throw error;
  }
}
