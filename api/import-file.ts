import { type BigIntStats, constants } from "node:fs";
import { type FileHandle, open, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { Effect } from "effect";
import { type InputType, inputSizeLimits } from "../core/input.ts";

/** Never follow a link at the last segment, and never wait for the writer of a pipe. */
const openFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** Look up the media type to claim by the extension in lower case. The server checks the bytes. */
const types = new Map<string, InputType>([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".pdf", "application/pdf"],
]);

/** Stop the import. The error carries no detail, because a path must not reach any output. */
function refuse(): never {
  throw Error("Invalid import");
}

/** Choose the media type by the extension alone, before the file is touched. */
function selectType(path: string) {
  return types.get(extname(path).toLowerCase()) ?? refuse();
}

/** The target lies below the directory. Both paths are absolute and free of links. */
function isBelow(directory: string, target: string) {
  // A comparison of text prefixes would accept /work-other as a part of /work.
  const way = relative(directory, target);

  const leavesDirectory = way.split(sep)[0] === "..";

  // Another drive on Windows has no relative way, so the result is absolute there.
  return way !== "" && !leavesDirectory && !isAbsolute(way);
}

/** Resolve every link first and accept only a target below the working directory. */
async function locate(path: string, directory: string) {
  const named = resolve(directory, path);

  const entry = await stat(named);

  // Resolving a path can open its target, and opening a pipe would wait for a writer.
  if (!entry.isFile()) {
    return refuse();
  }

  const root = await realpath(directory);

  const target = await realpath(named);

  return isBelow(root, target) ? target : refuse();
}

/** Both descriptions belong to one file on one device. */
function isSameFile(left: BigIntStats, right: BigIntStats) {
  return left.dev === right.dev && left.ino === right.ino;
}

/** The checked path still leads to the opened file, so nobody replaced a directory by a link. */
async function isStillInPlace(target: string, opened: BigIntStats) {
  const resolved = await realpath(target);

  const current = await stat(target, {
    bigint: true,
  });

  return resolved === target && isSameFile(opened, current);
}

/** Accept only a regular file within the limit of its type, which the server would refuse too. */
function isReadable(opened: BigIntStats, type: InputType) {
  return opened.isFile() && opened.size <= inputSizeLimits[type];
}

/** Fill the buffer from the start of the file and count the bytes that the file supplied. */
async function fill(handle: FileHandle, buffer: Buffer) {
  let filled = 0;

  while (filled < buffer.length) {
    const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);

    if (bytesRead === 0) {
      break;
    }

    filled += bytesRead;
  }

  return filled;
}

/** Read exactly the measured size and refuse a file that changes its length meanwhile. */
async function readMeasured(handle: FileHandle, size: number) {
  // One spare byte reveals growth without reading the rest of a file that became huge.
  const buffer = Buffer.alloc(size + 1);

  const filled = await fill(handle, buffer);

  return filled === size ? buffer.subarray(0, size) : refuse();
}

/** Check the opened file itself, not its path, and read it through the same handle. */
async function readOpened(handle: FileHandle, target: string, type: InputType) {
  const opened = await handle.stat({
    bigint: true,
  });

  if (!isReadable(opened, type)) {
    return refuse();
  }

  if (!(await isStillInPlace(target, opened))) {
    return refuse();
  }

  return readMeasured(handle, Number(opened.size));
}

/** Read one file and close it on every way out. */
async function capture(path: string, directory: string) {
  const type = selectType(path);

  const target = await locate(path, directory);

  // A link named like a picture must not send another file, such as settings with a secret.
  if (selectType(target) !== type) {
    return refuse();
  }

  const handle = await open(target, openFlags);

  try {
    return {
      type,
      bytes: await readOpened(handle, target, type),
    };
  } finally {
    await handle.close();
  }
}

/**
 * Read a picture or a document that the user names for an import.
 * @param path - Path as the user typed it, relative to the directory or absolute.
 * @param directory - Working directory. A file outside of it is refused, also behind a link.
 * @returns The claimed media type and the exact bytes, or the one failure `invalid`.
 */
export function readImport(path: string, directory: string) {
  /** Read the file within the limits of its format. */
  function readFile() {
    return capture(path, directory);
  }

  /** Drop the cause, because a system error names the path. */
  function invalidImport() {
    return "invalid" as const;
  }

  return Effect.tryPromise({
    try: readFile,
    catch: invalidImport,
  });
}
