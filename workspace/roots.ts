import { execFile } from "node:child_process";
import { lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { Data, Effect } from "effect";
import { identify, verifyCheckout, verifyIgnore } from "./git-root.ts";

class UnsafeWorkspace extends Data.TaggedError("UnsafeWorkspace") {}

const unsafe = () => new UnsafeWorkspace();
const execute = promisify(execFile);

async function verifyAcl(path: string) {
  if (process.platform === "linux") return;
  if (process.platform !== "darwin") throw Error("Unsupported platform");

  // macOS extended ACLs can grant access independently of mode bits.
  const { stdout } = await execute("/bin/ls", ["-lde", path], { env: { LC_ALL: "C" } });
  if (stdout.trimEnd().includes("\n")) throw Error("Extended ACL");
}

/** Reject foreign owners and shared access before considering platform ACLs. */
export function permitsDirectory(
  info: { uid: number; mode: number },
  owner: number | undefined,
  privateOnly: boolean,
) {
  const forbidden = privateOnly ? 0o077 : 0o022;

  return info.uid === owner && (info.mode & forbidden) === 0 && (info.mode & 0o700) === 0o700;
}

/** Check the owner, write permissions and platform ACL of a checkout or private root. */
export async function verifyDirectory(path: string, privateOnly: boolean) {
  const info = await lstat(path);

  if (!info.isDirectory() || !permitsDirectory(info, process.geteuid?.(), privateOnly))
    throw Error("Invalid owner or directory");

  await verifyAcl(path);
}

async function missing(path: string, privateOnly: boolean) {
  try {
    await verifyDirectory(path, privateOnly);
    return false;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return true;

    throw error;
  }
}

async function prepare(root: string) {
  const parent = join(root, ".tessera");
  const local = join(parent, "local");
  const state = join(local, "state");
  const worktrees = join(local, "worktrees");

  // Inspect all siblings before creating any missing directory.
  const pending: string[] = [];
  for (const path of [parent, local, state, worktrees]) {
    if (await missing(path, path !== parent)) pending.push(path);
  }

  await verifyIgnore(root);

  for (const path of pending) {
    await mkdir(path, { mode: 0o700 });
    await verifyDirectory(path, true);
  }

  return Object.freeze({ root, local, state, worktrees });
}

/** Register a trusted, canonical main checkout before reading private overrides. */
export function registerProject(path: string) {
  return Effect.tryPromise({ try: () => identify(path), catch: unsafe });
}

/** Derive shared paths from the verified main checkout, never from a task's cwd. */
export function provision(project: Awaited<ReturnType<typeof identify>>, start: string) {
  return Effect.tryPromise({
    try: async () => {
      await verifyCheckout(project, start);
      await verifyDirectory(project.root, false);
      await verifyDirectory(project.common, false);

      return prepare(project.root);
    },
    catch: unsafe,
  });
}
