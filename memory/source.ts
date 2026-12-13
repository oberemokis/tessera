import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { Effect } from "effect";

const limit = 1024 * 1024;

/** Exact UTF-8 only; preserve a leading BOM in the pinned text. */
export function material(bytes: Uint8Array) {
  if (bytes.length > limit) throw Error("Oversized source");

  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const digest = createHash("sha256").update(bytes).digest("hex");

  return { text, digest };
}

async function capture(root: string, path: string) {
  const parts = path.split("/");
  if (
    !isAbsolute(root) ||
    parts.some(
      (part) => !part || part === "." || part === ".." || part === ".git" || part.includes("\\"),
    )
  )
    throw Error("Invalid source");

  const absolute = join(root, path);
  if ((await realpath(absolute)) !== absolute) throw Error("Indirect source");

  const handle = await open(
    absolute,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit) throw Error("Invalid source");

    return material(await handle.readFile());
  } finally {
    await handle.close();
  }
}

/** Read one authorized regular file under a stable, canonical workspace lease. */
export function source(root: string, path: string) {
  return Effect.tryPromise({ try: () => capture(root, path), catch: () => "Unavailable" as const });
}

/** Search only the already verified bytes, never a directory or a second filesystem view. */
export function literal(text: string, query: string) {
  return Effect.try({
    try: () => {
      if (!query || /[\r\n\0]/u.test(query) || text.includes("\0"))
        throw Error("Unsupported literal");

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
            env: { PATH: process.env.PATH },
            input: text,
            encoding: "utf8",
            timeout: 5000,
            maxBuffer: limit,
          },
        ).replace(/\n$/u, "");
      } catch (error) {
        if (error instanceof Error && "status" in error && error.status === 1) return "";

        throw error;
      }
    },
    catch: () => "Coverage" as const,
  });
}
