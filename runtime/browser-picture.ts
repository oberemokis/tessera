import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { sha256 } from "../digest.ts";
import { BrowserFailure } from "./browser.ts";
import { isOutsideRoot, type OutputClaim } from "./native-output.ts";

/** Accept pictures of at most 5 MiB, in bytes. The output reader has the same limit. */
const pictureLimit = 5 * 1024 * 1024;

/** Refuse a picture without its path and the message of the system. */
function refusedPicture() {
  return new BrowserFailure({
    reason: "refused",
  });
}

/** Open a picture for reading. */
function openPicture(path: string) {
  /** Fail on a link, and return at once from a pipe that has no writer. */
  function openWithoutFollowing() {
    return open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  }

  return Effect.tryPromise({
    try: openWithoutFollowing,
    catch: refusedPicture,
  });
}

/** Close a picture. A failure refuses it, so that a leaked descriptor is noticed. */
function closePicture(file: FileHandle) {
  /** Release the descriptor. */
  function closeDescriptor() {
    return file.close();
  }

  return Effect.tryPromise({
    try: closeDescriptor,
    catch: refusedPicture,
  });
}

/** Require a regular file within the limit, before any of its bytes is read. */
function requirePictureSize(file: FileHandle): Effect.Effect<void, BrowserFailure> {
  /** Ask the descriptor, because the path can name another file by now. */
  function inspect() {
    return file.stat();
  }

  return Effect.gen(
    /** Refuse a directory, a pipe and a file that is too large. */
    function* inspectAndJudge() {
      const status = yield* Effect.tryPromise({
        try: inspect,
        catch: refusedPicture,
      });

      const isReadable = status.isFile() && status.size <= pictureLimit;

      if (!isReadable) {
        yield* refusedPicture();
      }
    },
  );
}

/** Read an open picture and describe it for the output reader, which checks it again. */
function claimOpened(file: FileHandle, path: string): Effect.Effect<OutputClaim, BrowserFailure> {
  /** Read the whole file. */
  function readBytes() {
    return file.readFile();
  }

  return Effect.gen(
    /** Take the size from the bytes, so that it always fits the digest. */
    function* measureAndHash() {
      yield* requirePictureSize(file);

      const bytes = yield* Effect.tryPromise({
        try: readBytes,
        catch: refusedPicture,
      });

      const claim: OutputClaim = {
        path,
        size: bytes.byteLength,
        digest: sha256(bytes),
        type: "image/png",
      };

      return claim;
    },
  );
}

/**
 * Claim a picture that a browser host left below its capture root. Only the last segment of the
 * path is protected against a link here. The output reader checks every directory again.
 * @param root The canonical directory in which the host leaves its pictures.
 * @param path The path of the picture relative to the root. It can have several segments.
 * @returns The claim with the size and the digest of the bytes. A path outside of the root and a
 * file that is missing, a link, not regular or too large are refused.
 */
export function claimPicture(
  root: string,
  path: string,
): Effect.Effect<OutputClaim, BrowserFailure> {
  // The path can still be empty or climb out with `..`.
  if (isOutsideRoot(root, path)) {
    return Effect.fail(refusedPicture());
  }

  /** Describe the picture while its descriptor is open. */
  function claimNamed(file: FileHandle) {
    return claimOpened(file, path);
  }

  return Effect.acquireUseRelease(openPicture(join(root, path)), claimNamed, closePicture);
}
