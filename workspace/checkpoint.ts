import { jsonDigest, sha256 } from "../digest.ts";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Data, Effect, Schema as S } from "effect";
import {
  withActiveCheckout,
  withReleasedCheckout,
  type Project,
  type Lease,
} from "./allocation.ts";
import { git, verifyCheckout } from "./git-root.ts";
import { isSingleLinkFile, provision } from "./roots.ts";
import { hasNodeCode } from "../node-error.ts";

/** Supply a digest of exactly 64 lowercase hexadecimal digits. */
const digest = S.String.check(S.isPattern(/^[a-f0-9]{64}$/u));

/** Supply a next stage, approved file paths, and artifact digests. */
const inputs = {
  /** Supply a nonempty name for the next stage. */
  nextStage: S.NonEmptyString,

  /** Supply approved file paths as a list of nonempty strings. */
  approved: S.Array(S.NonEmptyString),

  /** Supply artifact digests as a list of 64-character lowercase hexadecimal strings. */
  artifacts: S.Array(digest),
};

/** Receive checkpoint inputs, lease identity, Git revisions, index entries, and saved files. */
const Snapshot = S.Struct({
  /** Receive the original next stage, approved paths, and artifact digests. */
  ...inputs,

  /** Receive the lease identity as a 64-digit lowercase hexadecimal digest. */
  identity: digest,

  /** Receive the base revision from the original lease request. */
  base: S.String,

  /** Receive the checkout's HEAD commit at capture time. */
  head: S.String,

  /** Receive null-delimited Git index entries with their staging metadata. */
  index: S.String,

  /** Receive each file's path, integer permission mode, and Base64 contents. */
  files: S.Array(
    S.Struct({
      /** Receive the file path relative to the checkout root. */
      name: S.String,
      /** Receive the file's permission bits as an integer. */
      mode: S.Int,
      /** Receive the file's contents as a Base64 string. */
      bytes: S.String,
    }),
  ),
});

/** Receive a snapshot containing files, Git state, lease identity, and checkpoint inputs. */
type Snapshot = typeof Snapshot.Type;

/** Supply the next stage, approved file paths, and artifact digests for capture. */
type Inputs = typeof Inputs.Type;

/** Supply a nonempty stage name plus lists of approved paths and artifact digests. */
const Inputs = S.Struct(inputs);

/** Receive a distinct error for invalid checkpoint inputs or restoration failures. */
class InvalidCheckpoint extends Data.TaggedError("InvalidCheckpoint") {}

/** Reject paths with forbidden characters, unsafe components, Git metadata, or environment file names. */
function validate(name: string) {
  /** The path contains a Unicode replacement character, a null character, or a backslash. */
  function hasForbiddenPathCharacter() {
    return name.includes("\uFFFD") || name.includes("\0") || name.includes("\\");
  }

  if (hasForbiddenPathCharacter()) {
    throw new InvalidCheckpoint();
  }

  for (const part of name.split("/")) {
    /** The component is empty, dot, double-dot, .git, .env, or an .env variant, ignoring case. */
    function isForbiddenPathComponent() {
      return !part || part === "." || part === ".." || /^(\.git|\.env(?:\..*)?)$/iu.test(part);
    }

    if (isForbiddenPathComponent()) {
      throw new InvalidCheckpoint();
    }
  }
}

/** List regular files recursively in sorted order, rejecting empty subdirectories and unsafe entries. */
async function inventory(root: string, dir = ""): Promise<string[]> {
  const names: string[] = [];

  for (const entry of await readdir(join(root, dir), {
    withFileTypes: true,
  })) {
    /** The .git entry sits directly under the checkout root. */
    function isRootGitEntry() {
      return !dir && entry.name === ".git";
    }

    if (isRootGitEntry()) {
      continue;
    }

    const name = join(dir, entry.name);

    validate(name);

    if (entry.isDirectory()) {
      const children = await inventory(root, name);
      if (!children.length) {
        throw new InvalidCheckpoint();
      }

      names.push(...children);

      continue;
    }

    if (!entry.isFile()) {
      throw new InvalidCheckpoint();
    }

    names.push(name);
  }

  return names.sort();
}

/** Capture path, permissions, and Base64 contents only for regular files with one link. */
async function captureFile(root: string, name: string) {
  const path = join(root, name);

  const info = await lstat(path);

  if (!isSingleLinkFile(info)) {
    throw new InvalidCheckpoint();
  }

  return {
    name,
    mode: info.mode & 0o777,
    bytes: await readFile(path, "base64"),
  };
}

/** Capture checkout state, rejecting files absent from both HEAD and the approved list. */
async function capture(lease: Lease, input: Inputs): Promise<Snapshot> {
  const { path, identity } = lease;

  const head = (await git(path, "rev-parse", "HEAD")).trim();

  const tracked = await git(path, "ls-tree", "-rz", "--name-only", head);

  const allowed = new Set([...tracked.split("\0"), ...input.approved]);

  const index = await git(path, "ls-files", "--stage", "-z");

  const files = [];

  for (const name of await inventory(path)) {
    if (!allowed.has(name)) {
      throw new InvalidCheckpoint();
    }

    files.push(await captureFile(path, name));
  }

  return {
    nextStage: input.nextStage,
    approved: input.approved,
    artifacts: input.artifacts,
    identity,
    base: lease.request.base,
    head,
    index,
    files,
  };
}

/** Build the checkpoint path under project state, rejecting invalid digest identifiers. */
function archive(state: string, id: string) {
  return join(state, "checkpoint-" + S.decodeUnknownSync(digest)(id));
}

/** Load the snapshot, rejecting nonregular files, digest mismatches, and malformed data. */
async function load(state: string, id: string) {
  const file = archive(state, id);
  if (!(await lstat(file)).isFile()) {
    throw new InvalidCheckpoint();
  }

  const text = await readFile(file, "utf8");
  if (sha256(text) !== id) {
    throw new InvalidCheckpoint();
  }

  return S.decodeUnknownSync(Snapshot)(JSON.parse(text));
}

/** Archive approved candidate bytes under a private content address. */
export const checkpoint = Effect.fn(function* (project: Project, lease: Lease, input: unknown) {
  /** Convert input validation failures into invalid checkpoint errors. */
  function checkpointInputError() {
    return new InvalidCheckpoint();
  }

  const options = yield* S.decodeUnknownEffect(Inputs, {
    onExcessProperty: "error",
  })(input).pipe(Effect.mapError(checkpointInputError));

  return yield* withActiveCheckout(
    project,
    lease,
    /** Store the snapshot privately or verify an existing copy, then return its digest. */
    async function storeCandidateSnapshot(roots) {
      const text = JSON.stringify(await capture(lease, options));

      const id = sha256(text);

      try {
        await writeFile(archive(roots.state, id), text, {
          flag: "wx",
          mode: 0o600,
        });
      } catch (error) {
        if (!hasNodeCode(error, "EEXIST")) {
          throw error;
        }

        await load(roots.state, id);
      }

      return id;
    },
  );
});

/** Return paths for Git index records present in exactly one snapshot. */
function changedIndexPaths(before: string, after: string) {
  const oldEntries = new Set(before.split("\0"));

  const newEntries = new Set(after.split("\0"));

  // Compare complete records so a conflict stage cannot mask another stage.
  const entries = new Set([...oldEntries, ...newEntries]);

  /** Keep each complete record that appears in only one Git index. */
  function appearsInOnlyOneIndex(entry: string) {
    return oldEntries.has(entry) !== newEntries.has(entry);
  }

  /** Extract the file path following the index record's first tab. */
  function indexEntryPath(entry: string) {
    return entry.slice(entry.indexOf("\t") + 1);
  }

  return [...entries].filter(appearsInOnlyOneIndex).map(indexEntryPath);
}

/** Return sorted unique paths for additions, deletions, content, permission, or index changes. */
function changes(before: Snapshot, after: Snapshot) {
  /** Pair the previous file's path with its snapshot record. */
  function previousFileByPath(file: NonNullable<typeof before.files>[number]) {
    return [file.name, file] as const;
  }

  /** Index snapshot entries by their original paths. */
  function originalFiles() {
    return before.files.map(previousFileByPath);
  }

  const previous = new Map(originalFiles());

  const changed = new Set(previous.keys());

  for (const file of after.files) {
    const old = previous.get(file.name);

    /** The file has the same bytes and permissions as before. */
    function matchesPreviousBytesAndMode() {
      return old?.bytes === file.bytes && old.mode === file.mode;
    }

    if (matchesPreviousBytesAndMode()) {
      changed.delete(file.name);
    } else {
      changed.add(file.name);
    }
  }

  for (const name of changedIndexPaths(before.index, after.index)) {
    changed.add(name);
  }

  return [...changed].sort();
}

/** Compare the captured bytes and metadata against the content address of the archive. */
function matchesCheckpoint(snapshot: Snapshot, id: string) {
  return jsonDigest(snapshot) === id;
}

/** Receive whether a checkout still holds the content of a checkpoint, and where it differs. */
type Comparison = {
  /** Receive true only if files, index, HEAD and artifacts all equal the checkpoint. */
  matches: boolean;

  /** Receive the sorted paths that differ. A changed HEAD or artifact alone names no path. */
  changed: string[];
};

/** Capture the checkout again and compare it, with the given artifacts, to a loaded checkpoint. */
async function compareSaved(
  lease: Lease,
  saved: Snapshot,
  id: string,
  artifacts: readonly string[],
): Promise<Comparison> {
  const current = await capture(lease, {
    ...saved,
    artifacts,
  });

  return {
    matches: matchesCheckpoint(current, id),
    changed: changes(saved, current),
  };
}

/** Accept prior evidence only on exact replay of the archived identity. */
export function compareCandidate(
  project: Project,
  lease: Lease,
  id: string,
  artifacts: readonly string[],
) {
  return withActiveCheckout(
    project,
    lease,
    /** Report whether the checkout and artifacts match the checkpoint, and list changed paths. */
    async function compareActiveCandidate(roots) {
      const saved = await load(roots.state, id);

      return compareSaved(lease, saved, id, artifacts);
    },
  );
}

/** Treat a checkout that no checkpoint can hold as changed, and pass every other failure on. */
function refusedCaptureAsChange(error: unknown): Comparison {
  if (error instanceof InvalidCheckpoint) {
    return {
      matches: false,
      changed: [],
    };
  }

  // A failed Git command or read says nothing about the content, so it must not pass as a change.
  throw error;
}

/**
 * Run an operation only while the leased checkout holds the content of a checkpoint.
 * The lease lock is held from before the comparison until the operation ends. It excludes other
 * Tessera processes, not an editor, so the operation must not rely on the files of the checkout.
 * @param project Registered project of the checkout.
 * @param lease Lease of the present writer. Another generation fails before the comparison.
 * @param id Checkpoint that archived the checked content.
 * @param artifacts Digests of the evidence, which must equal those of the checkpoint.
 * @param revision Commit that must be the saved HEAD of the checkpoint.
 * @param operation Work that runs at most once. The lock replaces its rejection with a general
 * allocation failure, so it has to return a failure that the caller must recognize.
 * @returns The result of the operation, or the changed paths if it never ran. No path is named if
 * only the commit or the artifacts differ, or if a checkpoint can no longer hold the checkout.
 */
export function whileCandidate<A>(
  project: Project,
  lease: Lease,
  id: string,
  artifacts: readonly string[],
  revision: string,
  operation: () => Promise<A>,
) {
  return withActiveCheckout(
    project,
    lease,
    /** Compare the checkout first and run the operation only for the checked commit and content. */
    async function runForCheckedContent(roots) {
      // A damaged archive also reports an invalid checkpoint, so it is loaded outside the catch.
      const saved = await load(roots.state, id);

      const { matches, changed } = await compareSaved(lease, saved, id, artifacts).catch(
        refusedCaptureAsChange,
      );

      /** The checkout is unchanged and its checkpoint was taken at the expected commit. */
      function holdsCheckedRevision() {
        return matches && saved.head === revision;
      }

      if (!holdsCheckedRevision()) {
        return {
          matches: false,
          changed,
        } as const;
      }

      return {
        matches: true,
        result: await operation(),
      } as const;
    },
  );
}

/** Materialize a fresh private copy, never reset a live index or overwrite user changes. */
export const restore = Effect.fn(function* (project: Project, id: string) {
  const roots = yield* provision(project, project.root);

  /** Restore files and permissions privately, returning the new directory and saved metadata. */
  async function restorePrivateCopy() {
    const saved = await load(roots.state, id);

    const path = await mkdtemp(join(roots.state, "restored-"));

    for (const file of saved.files) {
      validate(file.name);

      const target = join(path, file.name);

      await mkdir(dirname(target), {
        recursive: true,
        mode: 0o700,
      });

      await writeFile(target, Buffer.from(file.bytes, "base64"), {
        flag: "wx",
        mode: file.mode,
      });

      await chmod(target, file.mode);
    }

    return {
      path,
      index: saved.index,
      nextStage: saved.nextStage,
      artifacts: saved.artifacts,
      head: saved.head,
      base: saved.base,
    };
  }

  /** Convert restoration failures into an invalid checkpoint error. */
  function invalidCheckpoint() {
    return new InvalidCheckpoint();
  }

  return yield* Effect.tryPromise({
    try: restorePrivateCopy,
    catch: invalidCheckpoint,
  });
});

/** Supply a stopped session, expired retention, no block, and an archive or cleanup request. */
const Policy = S.Struct({
  /** Confirm the session has stopped; cancellation alone does not qualify. */
  session: S.Literal("stopped"),

  /** Confirm that the checkout's retention period has expired. */
  retentionExpired: S.Literal(true),

  /** Confirm that no block prevents archiving or cleanup. */
  blocked: S.Literal(false),

  /** Choose archiving to retain the checkout or cleanup to request removal. */
  action: S.Literals([
    /** Request archive status without removing the matching checkout. */
    "archive",
    /** Request removal only if the checkout passes all cleanup safeguards. */
    "cleanup",
  ]),
});

/** Refuse removal if the checkout stores private refs, unfamiliar files or a different original HEAD. */
async function hasPrivateGitState(admin: string, base: string) {
  const entries = await readdir(admin);

  const standard = ["HEAD", "index", "gitdir", "commondir", "logs", "refs", "ORIG_HEAD"];

  /** Flag Git administrative entries outside the standard list. */
  function isUnexpectedAdminEntry(name: string) {
    return !standard.includes(name);
  }

  /** Detect files outside the allowed administrative set. */
  function hasUnexpectedEntry() {
    return entries.some(isUnexpectedAdminEntry);
  }

  if (hasUnexpectedEntry()) {
    return true;
  }

  /** The checkout's Git refs directory exists and contains at least one entry. */
  async function hasNonemptyRefsDirectory() {
    return entries.includes("refs") && (await readdir(join(admin, "refs"))).length;
  }

  if (await hasNonemptyRefsDirectory()) {
    return true;
  }

  /** The checkout's ORIG_HEAD exists and differs from the saved base revision. */
  async function hasMismatchedOriginalHead() {
    return (
      entries.includes("ORIG_HEAD") &&
      (await readFile(join(admin, "ORIG_HEAD"), "utf8")).trim() !== base
    );
  }

  if (await hasMismatchedOriginalHead()) {
    return true;
  }

  /** Identify a log directory entry whose name differs from HEAD. */
  function isNonHeadLogEntry(name: string) {
    return name !== "HEAD";
  }

  /** The checkout's Git logs directory contains an entry other than HEAD. */
  async function hasNonHeadLogEntry() {
    return entries.includes("logs") && (await readdir(join(admin, "logs"))).some(isNonHeadLogEntry);
  }

  return hasNonHeadLogEntry();
}

/** A clean index can hide a detached commit which is only reachable through the reflog. */
async function hasLocalHistory(path: string, base: string) {
  const history = await git(path, "reflog", "show", "--format=%H", "HEAD");

  /** Flag a HEAD reflog commit that differs from the saved base. */
  function differsFromSavedBase(commit: string) {
    return commit !== base;
  }

  return history.trim().split("\n").some(differsFromSavedBase);
}

/** Determine whether Git state, history, ancestry, and saved files permit checkout removal. */
async function disposable(project: Project, lease: Lease, saved: Snapshot) {
  const { path } = lease;

  if (saved.head !== saved.base) {
    return false;
  }

  if (await git(path, "status", "--porcelain", "--ignored", "--untracked-files=all")) {
    return false;
  }

  const admin = await verifyCheckout(project, path);

  if (await hasPrivateGitState(admin, saved.base)) {
    return false;
  }

  if (await hasLocalHistory(path, saved.base)) {
    return false;
  }

  await git(project.root, "merge-base", "--is-ancestor", saved.base, "HEAD");

  return pristine(path, saved);
}

// Status can ignore content changes under assume-unchanged or clean filters.

/** Verify saved paths, file count, executable flags, and content hashes against the base tree. */
async function pristine(path: string, saved: Snapshot) {
  const tree = await git(path, "ls-tree", "-rz", saved.base);

  /** Ignore the empty record after the final terminator. */
  function hasTreeEntry(line: string) {
    return Boolean(line);
  }

  /** Discard the empty terminator from the NUL-delimited tree listing. */
  function treeEntries() {
    return tree.split("\0").filter(hasTreeEntry);
  }

  const entries = treeEntries();
  if (entries.length !== saved.files.length) {
    return false;
  }

  const expected = new Set(entries);

  for (const file of saved.files) {
    const bytes = Buffer.from(file.bytes, "base64");

    // The base OID selects Git's hash algorithm. Omitting the blob header would hash
    // raw bytes instead of the object Git records in the tree.
    const blob = createHash(saved.base.length === 40 ? "sha1" : "sha256")
      .update(`blob ${bytes.length}\0`)
      .update(bytes)
      .digest("hex");

    const mode = file.mode & 0o100 ? "100755" : "100644";
    if (!expected.has(`${mode} blob ${blob}\t${file.name}`)) {
      return false;
    }
  }

  return true;
}

/** Supply fresh trusted lifecycle facts after release. Only unchanged base trees may be removed. */
export function dispose(project: Project, lease: Lease, id: string, input: unknown) {
  const policy = S.decodeUnknownOption(Policy, {
    onExcessProperty: "error",
  })(input);

  if (policy._tag === "None") {
    return Effect.succeed("retained");
  }

  if (lease.request.ownership !== "managed") {
    return Effect.succeed("retained");
  }

  return Effect.suspend(
    /** Track whether removal begins separately for each checkout disposal attempt. */
    function beginCheckoutDisposal() {
      let removing = false;

      /** Removal can have taken effect even if Git failed to return its result. */
      function disposalFailureStatus() {
        return removing ? ("uncertain" as const) : ("retained" as const);
      }

      return withReleasedCheckout(
        project,
        lease,
        /** Retain changed checkouts, honor archive requests, and recheck eligible checkouts before removal. */
        async function disposeReleasedCheckout(roots) {
          const saved = await load(roots.state, id);
          if (!matchesCheckpoint(await capture(lease, saved), id)) {
            return "retained";
          }

          if (policy.value.action === "archive") {
            return "archived";
          }

          if (!(await disposable(project, lease, saved))) {
            return "retained";
          }

          // Git inspection can take long enough for a new edit to make removal unsafe.
          if (!matchesCheckpoint(await capture(lease, saved), id)) {
            return "retained";
          }

          removing = true;

          await git(project.root, "worktree", "remove", lease.path);

          return "removed";
        },
      ).pipe(Effect.orElseSucceed(disposalFailureStatus));
    },
  );
}
