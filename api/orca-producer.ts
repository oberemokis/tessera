import { once } from "node:events";
import { realpathSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { Schema as S } from "effect";
import { sha256 } from "../digest.ts";

/** Validate the one output that the test asks this terminal to write. */
const request = S.decodeUnknownSync(
  S.fromJsonString(
    S.Struct({
      /** Supply the new file's path relative to the terminal's directory. */
      path: S.String,

      /** Supply the file's complete text. */
      content: S.String,

      /** Supply the media type to claim. A test may claim a wrong one. */
      type: S.String,
    }),
  ),
);

/** Resolve a path below the root, or throw if it or a linked parent leads elsewhere. */
function targetBelow(root: string, path: string) {
  const target = resolve(root, path);

  const parent = dirname(target);

  /** The file and its real parent directory both lie below the root. */
  function staysBelowRoot() {
    return target.startsWith(root + sep) && realpathSync(parent) === parent;
  }

  if (!staysBelowRoot()) {
    throw Error("Expected a path below the terminal directory");
  }

  return target;
}

/** Write the requested output as a new file and claim what was written. */
function produce(line: unknown) {
  const { path, content, type } = request(line);

  const root = process.cwd();

  const bytes = Buffer.from(content);

  writeFileSync(targetBelow(root, path), bytes, {
    flag: "wx",
  });

  // Describe the bytes in memory. Reading the file back would hide a change made after the write.
  return {
    root,
    claim: {
      path,
      size: bytes.byteLength,
      digest: sha256(bytes),
      type,
    },
  };
}

// Receive the output over a private socket, never in the terminal command or history.
const path = process.argv[2];

if (!path) {
  throw Error("Expected an Orca terminal");
}

/** Require a TTY carrying the terminal handle supplied by Orca. */
function hasOrcaTerminal() {
  return !!process.stdin.isTTY && !!process.env.ORCA_TERMINAL_HANDLE;
}

if (!hasOrcaTerminal()) {
  throw Error("Expected an Orca terminal");
}

const channel = createConnection(path);

const lines = createInterface({
  input: channel,
});

const [line]: unknown[] = await once(lines, "line");

channel.end(JSON.stringify(produce(line)) + "\n");
