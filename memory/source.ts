import { execFileSync } from "node:child_process";
import { sha256 } from "../digest.ts";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { Effect } from "effect";

const limit = 1024 * 1024;

/**
 * Decode exact UTF-8, rejecting malformed input or more than 1 MiB.
 * @param bytes - File or artifact bytes before any normalization.
 * @returns Text including any leading BOM and the SHA-256 digest of the original bytes.
 */
export function material(bytes: Uint8Array) {
  if (bytes.length > limit) {
    throw Error("Oversized source");
  }

  // Stripping the BOM would make provider text disagree with the pinned file.
  const text = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  }).decode(bytes);

  const digest = sha256(bytes);

  return {
    text,
    digest,
  };
}

/** Return text and SHA-256, rejecting unsafe paths, nonregular files, oversized sources, and invalid UTF-8. */
async function capture(root: string, path: string) {
  const parts = path.split("/");

  /** Flag empty segments, single or double dots, .git, and segments containing backslashes. */
  function isForbiddenPathSegment(part: string) {
    return !part || part === "." || part === ".." || part === ".git" || part.includes("\\");
  }

  /** The root is relative or the path contains a forbidden segment. */
  function hasInvalidRootOrPath() {
    return !isAbsolute(root) || parts.some(isForbiddenPathSegment);
  }

  if (hasInvalidRootOrPath()) {
    throw Error("Invalid source");
  }

  // Check parent components here; O_NOFOLLOW also rejects a replaced final symlink at open.
  const absolute = join(root, path);
  if ((await realpath(absolute)) !== absolute) {
    throw Error("Indirect source");
  }

  const handle = await open(
    absolute,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );

  try {
    const info = await handle.stat();

    /** The source exceeds 1 MiB or is not a regular file. */
    function isNonregularOrOversizedSource() {
      return !info.isFile() || info.size > limit;
    }

    if (isNonregularOrOversizedSource()) {
      throw Error("Invalid source");
    }

    return material(await handle.readFile());
  } finally {
    await handle.close();
  }
}

/** Read one authorized regular file under a stable, canonical workspace lease. */
export function source(root: string, path: string) {
  /** Read the workspace file and return its text and SHA-256 digest. */
  function readSource() {
    return capture(root, path);
  }

  /** Report the source as unavailable whenever reading it fails. */
  function unavailableSource() {
    return "Unavailable" as const;
  }

  return Effect.tryPromise({
    try: readSource,
    catch: unavailableSource,
  });
}

/** Search only the already verified bytes, never a directory or a second filesystem view. */
export function literal(text: string, query: string) {
  /** Return numbered literal matches or empty text for no matches, propagating other failures. */
  function searchVerifiedText() {
    /** The query is empty or contains CR or LF, or either input contains NUL. */
    function hasUnsupportedLiteralInput() {
      return !query || /[\r\n\0]/u.test(query) || text.includes("\0");
    }

    if (hasUnsupportedLiteralInput()) {
      throw Error("Unsupported literal");
    }

    try {
      return execFileSync(
        "rg",
        [
          "--no-config",
          "--fixed-strings",
          "--line-number",
          "--color=never",
          "--no-heading",
          "--",
          query,
          "-",
        ],
        {
          env: {
            PATH: process.env.PATH,
          },
          input: text,
          encoding: "utf8",
          timeout: 5000,
          maxBuffer: limit,
        },
      ).replace(/\n$/u, "");
    } catch (error) {
      /** The ripgrep error carries exit status 1, indicating no matches. */
      function isRipgrepNoMatchError() {
        return error instanceof Error && "status" in error && error.status === 1;
      }

      if (isRipgrepNoMatchError()) {
        return "";
      }

      throw error;
    }
  }

  /** Classify literal search failures as missing coverage. */
  function incompleteSearch() {
    return "Coverage" as const;
  }

  return Effect.try({
    try: searchVerifiedText,
    catch: incompleteSearch,
  });
}
