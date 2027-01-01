import type { Stats } from "node:fs";
import { lstat, readdir, readFile, readlink } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Effect } from "effect";
import { stoppedAt } from "./acceptance-contract.ts";
import { sha256 } from "./digest.ts";
import type { Project } from "./workspace/allocation.ts";
import { git } from "./workspace/git-root.ts";

/** Name what stands under a name. A pipe, a socket and a device are special. */
function kindOf(info: Stats) {
  if (info.isFile()) {
    return "file";
  }

  if (info.isSymbolicLink()) {
    return "link";
  }

  return info.isDirectory() ? "directory" : "special";
}

/** Name one kind of entry. */
type EntryKind = ReturnType<typeof kindOf>;

/** Digest the bytes of a file or the path in a link. Nothing is read through a link. */
async function digestEntry(path: string, kind: EntryKind) {
  switch (kind) {
    case "file":
      return sha256(await readFile(path));
    case "link":
      return sha256(await readlink(path));
    case "directory":
    case "special":
      return null;
  }
}

/** Count a missing entry as `null`, and pass on every other failure. */
function asAbsent(error: unknown) {
  const code = error instanceof Error && "code" in error ? error.code : undefined;

  if (code === "ENOENT" || code === "ENOTDIR") {
    return null;
  }

  throw error;
}

/** Describe one entry by its kind, its mode and its digest, or report `null` if it is missing. */
async function describeEntry(path: string) {
  const info = await lstat(path).catch(asAbsent);

  if (info === null) {
    return null;
  }

  const kind = kindOf(info);

  return {
    kind,
    mode: info.mode,
    digest: await digestEntry(path, kind),
  };
}

/** Describe everything directly in a directory, in the order of the names. */
async function describeEntries(directory: string) {
  /** Pair the name of an entry with its description. */
  async function describeNamed(name: string) {
    return {
      name,
      entry: await describeEntry(join(directory, name)),
    };
  }

  const names = await readdir(directory);

  return Promise.all(names.toSorted().map(describeNamed));
}

/** Describe the directory of the hooks with its entries. A link in its place is not followed. */
async function describeHooks(directory: string) {
  const own = await describeEntry(directory);

  return {
    own,
    entries: own?.kind === "directory" ? await describeEntries(directory) : [],
  };
}

/** Ask Git for its directory of the checkout and for the one that all checkouts share. */
function readDirectories({ root }: Project) {
  return git(root, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir");
}

/** Take the shared directory out of the answer, which has one path on each of its two lines. */
function commonDirectoryIn(directories: string) {
  const parts = directories.split("\n");

  const [, common] = parts;

  // An empty part follows the last line break. A path with a line break would add another part.
  if (common === undefined || parts.length !== 3) {
    throw Error("Ambiguous Git directories");
  }

  return common;
}

/**
 * Describe the settings with which Git can run a program or overlook a file. Neither of the two Git
 * commands runs a program that a setting names. Only digests of the settings stay, because one of
 * them can hold a password.
 */
async function readSettings(project: Project, common: string) {
  const configuration = await git(project.root, "config", "--list", "--show-origin", "-z");

  return {
    configuration: sha256(configuration),
    directories: await readDirectories(project),
    attributes: await describeEntry(join(common, "info", "attributes")),
    excluded: await describeEntry(join(common, "info", "exclude")),
    hooks: await describeHooks(join(common, "hooks")),
  };
}

/** Read what a study leaves as it is: the commit, every ref and the status of the files. */
async function readContent({ root }: Project) {
  const head = await git(root, "rev-parse", "HEAD");

  const refs = await git(root, "for-each-ref", "--format=%(refname) %(objectname)");

  const status = await git(root, "status", "--porcelain=v1", "--untracked-files=all");

  return {
    head: head.trim(),
    refs,
    status,
  };
}

/** Read the settings and the content, with the directory in which the settings were found. */
async function readProject(project: Project) {
  const common = commonDirectoryIn(await readDirectories(project));

  return {
    common,
    settings: await readSettings(project, common),
    content: await readContent(project),
  };
}

/** Keep the state of a project for a comparison. */
export type ProjectState = Awaited<ReturnType<typeof readProject>>;

/**
 * Read a project without uncommitted changes. The status names a changed file but not its content,
 * so a later edit of the same file would stay unseen. A project with such a change stops the study
 * with `WorkChanged`.
 * @param project Main checkout.
 * @returns Its commit, refs and status, and a description of its Git settings.
 */
export const readCleanProject = Effect.fn(function* (project: Project) {
  /** Read the present state. */
  function readState() {
    return readProject(project);
  }

  const state = yield* Effect.tryPromise(readState);

  if (state.content.status !== "") {
    return yield* stoppedAt("study", "WorkChanged");
  }

  return state;
});

/**
 * Tell whether a project differs from an earlier state. It does not see a file that Git ignores by
 * the rules of the project, a change of the index alone, or a change behind a link in the Git
 * directory.
 * @param project Main checkout.
 * @param before State before an agent worked.
 * @returns Whether the Git settings, the commit, a ref or the status differ. The promise rejects if
 * the project cannot be read.
 */
export async function differsFrom(project: Project, before: ProjectState): Promise<boolean> {
  // The directory of the first answer counts, because an agent can lead Git to another one.
  const settings = await readSettings(project, before.common);

  // `git status` runs the filters of the project. With a new one it would run a program of the
  // agent with the rights of the host, so the settings are judged before any other Git command.
  if (!isDeepStrictEqual(settings, before.settings)) {
    return true;
  }

  const content = await readContent(project);

  return !isDeepStrictEqual(content, before.content);
}
