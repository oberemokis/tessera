import { isUtf8 } from "node:buffer";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, resolve, sep, type posix } from "node:path";
import { Data, Effect, Predicate, Result, Schema as S } from "effect";
import { sha256 } from "../digest.ts";
import type { Place, Registration, Support } from "./adapters.ts";

/** List the media types a reader accepts. A file of any other type is refused. */
const MediaType = S.Literals([
  /** The bytes hold an image in PNG format. */
  "image/png",
  /** The bytes hold one JSON document. */
  "application/json",
  /** The bytes hold unformatted text. */
  "text/plain",
]);

/** Name one of the media types a reader accepts. */
export type OutputType = typeof MediaType.Type;

/** Describe a file that a producer says it wrote. A claim is data to verify, never proof. */
const Claim = S.Struct({
  /** Supply the file's path relative to the root. It must stay below that root. */
  path: S.String,

  /** Supply the file's exact length in bytes. */
  size: S.Int.check(S.isGreaterThanOrEqualTo(0)),

  /** Supply the lowercase SHA-256 hex digest of the file's bytes. */
  digest: S.String.check(S.isPattern(/^[a-f0-9]{64}$/u)),

  /** Supply the media type that the bytes must match. */
  type: MediaType,
});

/** Supply a file's path, size, digest and media type as its producer states them. */
export type OutputClaim = typeof Claim.Type;

/** Fail on a missing or malformed claim, or on any undeclared field. */
const decodeClaim = S.decodeUnknownEffect(Claim, {
  onExcessProperty: "error",
});

/** Receive the bytes of one file together with the claimed facts they were checked against. */
export type NativeBytes = {
  /** Receive the complete content of the file. */
  readonly bytes: Uint8Array;

  /** Receive the number of bytes in the content. */
  readonly size: number;

  /** Receive the lowercase SHA-256 hex digest of the content. */
  readonly digest: string;

  /** Receive the media type of the content. */
  readonly type: OutputType;
};

/** Explain why a reader returned no bytes, without exposing the path or a system message. */
export class OutputRefused extends Data.TaggedError("OutputRefused")<{
  /** Receive a stable refusal category. */
  readonly reason:
    /** The producer made no claim, or the claim is malformed. */
    | "Unclaimed"
    /** The path is absolute or contains `..`, or the root is not canonical. */
    | "Outside"
    /** The path leads through a symbolic link, or the file has another hard link. */
    | "Link"
    /** The file does not exist or cannot be read. */
    | "Unavailable"
    /** The path names no regular file, or the content is not of the claimed type. */
    | "Unsupported"
    /** The file exceeds the size limit. */
    | "TooLarge"
    /** The file is shorter than claimed, or it ends early. */
    | "Incomplete"
    /** The path now names another file than the one that was opened. */
    | "Replaced"
    /** The file's metadata, size or digest differs from what was expected. */
    | "Changed";
}> {}

/** Read the files that native work leaves in its assigned place. */
export type OutputReader = {
  /** Return the claimed file's bytes, or refuse. The claim is untrusted and may have any shape. */
  readonly read: (place: Place, claim: unknown) => Effect.Effect<NativeBytes, OutputRefused>;
};

/** Identify the contract that every output reader implements. */
export const outputContract = {
  id: "tessera/output-reader",
  version: "1",
} as const;

/** Adjust one read. An omitted option keeps its default. */
type ReadOptions = {
  /** Supply the largest accepted file size in bytes. The default is 5 MiB (5,242,880 bytes). */
  readonly limit?: number;

  /** Run a step once the file is open, so that a test can replace or change it during the read. */
  readonly afterOpen?: () => Promise<void>;
};

/** Accept files of up to 5 MiB unless a read sets its own limit. */
const defaultLimit = 5 * 1024 * 1024;

/** Describe one read whose claim is well formed and whose location was checked. */
type Reading = ReadOptions & {
  /** Supply the absolute path of the file. */
  readonly path: string;

  /** Supply the decoded claim that the file must match. */
  readonly claim: OutputClaim;

  /** Supply the largest accepted file size in bytes, with the default already applied. */
  readonly limit: number;
};

/** Refuse with a category alone, because paths and system messages can be private. */
function refuse(reason: OutputRefused["reason"]) {
  return new OutputRefused({
    reason,
  });
}

/** Drop the decoder's message, which can quote the claim. */
function unclaimed() {
  return refuse("Unclaimed");
}

/**
 * Read the code of a system error of unknown shape.
 * @param cause Value that a file system call rejected with.
 * @returns The error's code, such as ENOENT, or undefined when it has none.
 */
function errorCode(cause: unknown) {
  return Predicate.hasProperty(cause, "code") ? cause.code : undefined;
}

/** Report a link that must not be followed as Link and every other system error as Unavailable. */
function systemRefusal(cause: unknown) {
  return refuse(errorCode(cause) === "ELOOP" ? "Link" : "Unavailable");
}

/** Report a path that no longer names any file as Replaced, because it named one when opened. */
function vanishedRefusal(cause: unknown) {
  const code = errorCode(cause);

  /** The file or one of its parent directories is gone. */
  function namesNoFile() {
    return code === "ENOENT" || code === "ENOTDIR";
  }

  if (namesNoFile()) {
    return refuse("Replaced");
  }

  return systemRefusal(cause);
}

/** Supply the path rules of one operating system. */
type PathRules = Pick<typeof posix, "isAbsolute" | "resolve" | "sep">;

/** Follow the path rules of the running system. */
const systemRules: PathRules = {
  isAbsolute,
  resolve,
  sep,
};

/**
 * Detect a claimed path that is absolute, has a parent segment or names no file below the root.
 * @param root Absolute directory below the root of its file system.
 * @param path Claimed path of the file.
 * @param rules Path rules to decide by. The default follows the running system.
 * @returns True if the path must be refused. A parent segment between slashes is always refused,
 * even if the path would return below the root.
 */
export function isOutsideRoot(root: string, path: string, rules: PathRules = systemRules) {
  const resolved = rules.resolve(root, path);

  return (
    rules.isAbsolute(path) ||
    path.split("/").includes("..") ||
    resolved === root ||
    // On Windows a backslash separates segments too, and `D:report.json` names another drive
    // without being absolute. Only the resolved path shows that either one leaves the root.
    !resolved.startsWith(root + rules.sep)
  );
}

/** Resolve every symbolic link of a path, or refuse if it leads nowhere. */
function canonicalPath(path: string) {
  /** Ask the file system for the path without links. */
  function resolveLinks() {
    return realpath(path);
  }

  return Effect.tryPromise({
    try: resolveLinks,
    catch: systemRefusal,
  });
}

/** Refuse a root that is relative or reached through a link, since it may name another place. */
const requireCanonicalRoot = Effect.fn(function* (root: string) {
  const canonical = yield* canonicalPath(root);

  if (canonical !== root) {
    return yield* refuse("Outside");
  }
});

/** Refuse a file whose parent directory is reached through a link. */
const requirePlainParent = Effect.fn(function* (path: string) {
  const parent = dirname(path);

  // This runs before the file is opened and again after it was read. Node offers no openat: another
  // process of the same user can still exchange a parent between the two checks and restore it.
  // Only the digest of the claim then refuses foreign bytes.
  const canonical = yield* canonicalPath(parent);

  if (canonical !== parent) {
    return yield* refuse("Link");
  }
});

/** Open the file for reading, refusing a link in its place. */
function openPlain(path: string) {
  /** Fail on a link, and return at once from a pipe that has no writer. */
  function openWithoutFollowing() {
    return open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  }

  return Effect.tryPromise({
    try: openWithoutFollowing,
    catch: systemRefusal,
  });
}

/** Close the descriptor. A failure refuses the read, so that a leaked descriptor is noticed. */
function closeFile(file: FileHandle) {
  /** Wait for a pending read, then close. */
  function closeDescriptor() {
    return file.close();
  }

  return Effect.tryPromise({
    try: closeDescriptor,
    catch: systemRefusal,
  });
}

/** Describe the open file itself, whatever its path names by now. */
function inspectOpened(file: FileHandle) {
  /** Keep nanoseconds and large inode numbers exact. */
  function readDescriptorStatus() {
    return file.stat({
      bigint: true,
    });
  }

  return Effect.tryPromise({
    try: readDescriptorStatus,
    catch: systemRefusal,
  });
}

/** Describe what the path names now, without following a link. */
function inspectNamed(path: string) {
  /** Keep large inode numbers exact. */
  function readPathStatus() {
    return lstat(path, {
      bigint: true,
    });
  }

  return Effect.tryPromise({
    try: readPathStatus,
    catch: vanishedRefusal,
  });
}

/** Decide why an open file cannot be the claimed one, or return undefined if it can. */
function openedFault(
  opened: BigIntStats,
  size: number,
  limit: number,
): OutputRefused["reason"] | undefined {
  if (!opened.isFile()) {
    return "Unsupported";
  }

  // A second name lets a writer outside the root change the file.
  if (opened.nlink > 1n) {
    return "Link";
  }

  if (opened.size > limit) {
    return "TooLarge";
  }

  if (opened.size < size) {
    return "Incomplete";
  }

  if (opened.size > size) {
    return "Changed";
  }

  return undefined;
}

/** Fill the buffer from this position of the open file and return the number of bytes read. */
function readNext(file: FileHandle, content: Buffer, position: number) {
  /** Read from the descriptor, because the path can name another file by now. */
  async function readRemainder() {
    const remaining = content.byteLength - position;

    const { bytesRead } = await file.read(content, position, remaining, position);

    return bytesRead;
  }

  return Effect.tryPromise({
    try: readRemainder,
    catch: systemRefusal,
  });
}

/** Read the claimed number of bytes and at most one more, refusing an early end. */
const readContent = Effect.fn(function* (file: FileHandle, size: number) {
  // The spare byte exposes a file that grew: its digest then covers more than the claim.
  const content = Buffer.alloc(size + 1);

  let filled = 0;

  while (filled < content.byteLength) {
    const count = yield* readNext(file, content, filled);

    if (count === 0) {
      break;
    }

    filled += count;
  }

  if (filled < size) {
    return yield* refuse("Incomplete");
  }

  return content.subarray(0, filled);
});

/** Compare device and inode, which together identify a file regardless of its name. */
function isAnotherFile(named: BigIntStats, opened: BigIntStats) {
  return named.dev !== opened.dev || named.ino !== opened.ino;
}

/** Detect a write or a metadata change since the file was opened. */
function hasChanged(current: BigIntStats, opened: BigIntStats) {
  return (
    current.size !== opened.size ||
    current.mtimeNs !== opened.mtimeNs ||
    current.ctimeNs !== opened.ctimeNs
  );
}

/** Refuse a file that was cut, exchanged, changed or moved behind a link while it was read. */
const requireUndisturbed = Effect.fn(function* (
  file: FileHandle,
  path: string,
  opened: BigIntStats,
) {
  const current = yield* inspectOpened(file);

  if (current.size < opened.size) {
    return yield* refuse("Incomplete");
  }

  // An exchange by rename also updates the opened file's change time, so identity decides first.
  const named = yield* inspectNamed(path);

  if (isAnotherFile(named, opened)) {
    return yield* refuse("Replaced");
  }

  if (hasChanged(current, opened)) {
    return yield* refuse("Changed");
  }

  // A parent moved out of the root and replaced by a link still leads to the same file, so none of
  // the comparisons above notices it.
  yield* requirePlainParent(path);
});

/** Read an open file completely, provided that it fits the claim and stays the same meanwhile. */
const readOpened = Effect.fn(function* (
  file: FileHandle,
  { path, claim, limit, afterOpen }: Reading,
) {
  const opened = yield* inspectOpened(file);

  const fault = openedFault(opened, claim.size, limit);

  if (fault) {
    return yield* refuse(fault);
  }

  if (afterOpen) {
    // A failing test step is a defect of the test, so it must not look like a refusal.
    yield* Effect.promise(afterOpen);
  }

  const content = yield* readContent(file, claim.size);

  yield* requireUndisturbed(file, path, opened);

  return content;
});

/** Open every PNG file with these eight bytes. */
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Count the bytes of a PNG chunk besides its data: length, type and checksum take four each. */
const chunkFrame = 12;

/**
 * Locate one PNG chunk without checking its data or checksum.
 * @param content Bytes of the whole image.
 * @param start Offset of the chunk's length field.
 * @returns The chunk's type and the offset behind it, or undefined if it exceeds the content.
 */
function chunkAt(content: Buffer, start: number) {
  if (start + chunkFrame > content.byteLength) {
    return undefined;
  }

  const end = start + chunkFrame + content.readUInt32BE(start);

  if (end > content.byteLength) {
    return undefined;
  }

  return {
    type: content.toString("latin1", start + 4, start + 8),
    end,
  };
}

/** Follow the chunks from this offset and require IEND to end the content exactly. */
function endsWithImageEnd(content: Buffer, start: number) {
  let offset = start;

  while (offset < content.byteLength) {
    const chunk = chunkAt(content, offset);

    if (!chunk) {
      return false;
    }

    // Bytes behind the end chunk belong to no image.
    if (chunk.type === "IEND") {
      return chunk.end === content.byteLength;
    }

    offset = chunk.end;
  }

  return false;
}

/** Recognize a complete PNG by its signature and chunk order, without decoding the image. */
function isPng(content: Buffer) {
  const start = pngSignature.byteLength;

  return (
    content.subarray(0, start).equals(pngSignature) &&
    chunkAt(content, start)?.type === "IHDR" &&
    endsWithImageEnd(content, start)
  );
}

/** Recognize one complete JSON document in valid UTF-8. */
function isJson(content: Buffer) {
  /** Throw on anything but one JSON document. */
  function parseContent(): unknown {
    return JSON.parse(content.toString("utf8"));
  }

  // Decoding replaces invalid bytes silently, so parsing alone would accept them.
  return isUtf8(content) && Result.isSuccess(Result.try(parseContent));
}

/** Recognize valid UTF-8 without a NUL byte, which marks binary data. */
function isText(content: Buffer) {
  return isUtf8(content) && !content.includes(0);
}

/** Check the content against the claimed media type. */
function matchesType(content: Buffer, type: OutputType) {
  switch (type) {
    case "image/png":
      return isPng(content);

    case "application/json":
      return isJson(content);

    case "text/plain":
      return isText(content);
  }
}

/**
 * Read one claimed file below a root and return its bytes only if they prove the claim.
 * @param root Canonical absolute directory that must contain the file.
 * @param claim Untrusted claim of the producer, expected to have the shape of OutputClaim.
 * @param options Size limit and test step for this read.
 * @returns The verified bytes, or the reason for the refusal.
 */
export function readRootedFile(
  root: string,
  claim: unknown,
  options: ReadOptions = {},
): Effect.Effect<NativeBytes, OutputRefused> {
  const { limit = defaultLimit } = options;

  return Effect.gen(
    /** Check the claim and location first, and hold the file open only while it is read. */
    function* readVerified() {
      const expected = yield* decodeClaim(claim).pipe(Effect.mapError(unclaimed));

      if (isOutsideRoot(root, expected.path)) {
        return yield* refuse("Outside");
      }

      yield* requireCanonicalRoot(root);

      // The claim sizes the buffer, so an excessive one must fail before anything is opened.
      if (expected.size > limit) {
        return yield* refuse("TooLarge");
      }

      const path = resolve(root, expected.path);

      yield* requirePlainParent(path);

      /** Read this claim's file while its descriptor is open. */
      function readClaimed(file: FileHandle) {
        return readOpened(file, {
          ...options,
          path,
          claim: expected,
          limit,
        });
      }

      const content = yield* Effect.acquireUseRelease(openPlain(path), readClaimed, closeFile);

      if (sha256(content) !== expected.digest) {
        return yield* refuse("Changed");
      }

      if (!matchesType(content, expected.type)) {
        return yield* refuse("Unsupported");
      }

      return {
        bytes: content,
        size: content.byteLength,
        digest: expected.digest,
        type: expected.type,
      };
    },
  );
}

/** Read below the assigned directory, so that a claim can never choose its own root. */
function readPlacedOutput({ directory }: Place, claim: unknown) {
  return readRootedFile(directory, claim);
}

/** Declare what a reader provides. It reads without a session, so nothing awaits live proof. */
const support: Support = {
  capabilities: ["readOutput"],
  unverified: [],
  // A reader creates no session. The stricter value keeps it from vouching for isolation.
  preparation: "unsafe",
};

/** Register the rooted reader for the files of one adapter, without touching the file system. */
function placedOutputs(adapter: string): Registration<OutputReader> {
  return {
    adapter,
    contract: outputContract,
    support,

    /** List nothing: no service is configured, and the binding covers the place by itself. */
    identity: () => [],

    implementation: {
      read: readPlacedOutput,
    },
  };
}

/** Read the files that OpenCode work leaves in its assigned project directory. */
export const openCodeOutputs = placedOutputs("opencode");

/** Read the files that Orca work leaves in its worktree. The place must hold the confirmed path. */
export const orcaOutputs = placedOutputs("orca");
