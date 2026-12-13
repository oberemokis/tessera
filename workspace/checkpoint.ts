import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Data, Effect, Schema as S } from "effect";
import { withCheckout, type Project, type Lease } from "./allocation.ts";
import { git, verifyCheckout } from "./git-root.ts";
import { provision } from "./roots.ts";

const digest = S.String.check(S.isPattern(/^[a-f0-9]{64}$/u));
const inputs = {
  nextStage: S.NonEmptyString,
  approved: S.Array(S.NonEmptyString),
  artifacts: S.Array(digest),
};
const Snapshot = S.Struct({
  ...inputs,
  identity: digest,
  base: S.String,
  head: S.String,
  index: S.String,
  files: S.Array(S.Struct({ name: S.String, mode: S.Int, bytes: S.String })),
});
type Snapshot = typeof Snapshot.Type;
type Inputs = typeof Inputs.Type;
const Inputs = S.Struct(inputs);
class InvalidCheckpoint extends Data.TaggedError("InvalidCheckpoint") {}

function hash(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

function validate(name: string) {
  if (name.includes("\uFFFD") || name.includes("\0") || name.includes("\\"))
    throw new InvalidCheckpoint();
  for (const part of name.split("/")) {
    if (!part || part === "." || part === ".." || /^(\.git|\.env(?:\..*)?)$/iu.test(part))
      throw new InvalidCheckpoint();
  }
}

async function inventory(root: string, dir = ""): Promise<string[]> {
  const names: string[] = [];
  for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
    if (!dir && entry.name === ".git") continue;

    const name = join(dir, entry.name);
    validate(name);
    if (entry.isDirectory()) {
      const children = await inventory(root, name);
      if (!children.length) throw new InvalidCheckpoint();
      names.push(...children);
    } else if (entry.isFile()) names.push(name);
    else throw new InvalidCheckpoint();
  }
  return names.sort();
}

async function captureFile(root: string, name: string) {
  const path = join(root, name);
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1) throw new InvalidCheckpoint();

  return { name, mode: info.mode & 0o777, bytes: await readFile(path, "base64") };
}

async function capture(lease: Lease, input: Inputs): Promise<Snapshot> {
  const { path, identity } = lease;
  const head = (await git(path, "rev-parse", "HEAD")).trim();
  const tracked = await git(path, "ls-tree", "-rz", "--name-only", head);
  const allowed = new Set([...tracked.split("\0"), ...input.approved]);
  const index = await git(path, "ls-files", "--stage", "-z");
  const files = [];

  for (const name of await inventory(path)) {
    if (!allowed.has(name)) throw new InvalidCheckpoint();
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

function archive(state: string, id: string) {
  return join(state, "checkpoint-" + S.decodeUnknownSync(digest)(id));
}

async function load(state: string, id: string) {
  const file = archive(state, id);
  if (!(await lstat(file)).isFile()) throw new InvalidCheckpoint();

  const text = await readFile(file, "utf8");
  if (hash(text) !== id) throw new InvalidCheckpoint();

  return S.decodeUnknownSync(Snapshot)(JSON.parse(text));
}

/** Archive approved candidate bytes under a private content address. */
export const checkpoint = Effect.fn(function* (project: Project, lease: Lease, input: unknown) {
  const options = yield* S.decodeUnknownEffect(Inputs, { onExcessProperty: "error" })(input).pipe(
    Effect.mapError(() => new InvalidCheckpoint()),
  );

  return yield* withCheckout(project, lease, "active", async (roots) => {
    const text = JSON.stringify(await capture(lease, options));
    const id = hash(text);

    try {
      await writeFile(archive(roots.state, id), text, { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      await load(roots.state, id);
    }

    return id;
  });
});

function changedIndexPaths(before: string, after: string) {
  const oldEntries = new Set(before.split("\0"));
  const newEntries = new Set(after.split("\0"));

  // Compare complete records so a conflict stage cannot mask another stage.
  const entries = new Set([...oldEntries, ...newEntries]);
  return [...entries]
    .filter((entry) => oldEntries.has(entry) !== newEntries.has(entry))
    .map((entry) => entry.slice(entry.indexOf("\t") + 1));
}

function changes(before: Snapshot, after: Snapshot) {
  const previous = new Map(before.files.map((file) => [file.name, file]));
  const changed = new Set(previous.keys());
  for (const file of after.files) {
    const old = previous.get(file.name);
    if (old?.bytes === file.bytes && old.mode === file.mode) changed.delete(file.name);
    else changed.add(file.name);
  }

  for (const name of changedIndexPaths(before.index, after.index)) changed.add(name);

  return [...changed].sort();
}

/** Accept prior evidence only on exact replay of the archived identity. */
export function compareCandidate(
  project: Project,
  lease: Lease,
  id: string,
  artifacts: readonly string[],
) {
  return withCheckout(project, lease, "active", async (roots) => {
    const saved = await load(roots.state, id);
    const current = await capture(lease, { ...saved, artifacts });

    return { matches: hash(JSON.stringify(current)) === id, changed: changes(saved, current) };
  });
}

/** Materialize a fresh private copy, never reset a live index or overwrite user changes. */
export const restore = Effect.fn(function* (project: Project, id: string) {
  const roots = yield* provision(project, project.root);
  return yield* Effect.tryPromise({
    try: async () => {
      const saved = await load(roots.state, id);
      const path = await mkdtemp(join(roots.state, "restored-"));

      for (const file of saved.files) {
        validate(file.name);
        const target = join(path, file.name);
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        await writeFile(target, Buffer.from(file.bytes, "base64"), { flag: "wx", mode: file.mode });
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
    },
    catch: () => new InvalidCheckpoint(),
  });
});

const Policy = S.Struct({
  session: S.Literal("stopped"),
  retentionExpired: S.Literal(true),
  blocked: S.Literal(false),
  action: S.Literals(["archive", "cleanup"]),
});

async function disposable(project: Project, lease: Lease, saved: Snapshot) {
  const { path } = lease;
  if (saved.head !== saved.base) return false;
  if (await git(path, "status", "--porcelain", "--ignored", "--untracked-files=all")) return false;

  const admin = await verifyCheckout(project, path);
  const entries = await readdir(admin);
  const standard = ["HEAD", "index", "gitdir", "commondir", "logs", "refs", "ORIG_HEAD"];
  if (entries.some((name) => !standard.includes(name))) return false;
  if (entries.includes("refs") && (await readdir(join(admin, "refs"))).length) return false;

  if (
    entries.includes("ORIG_HEAD") &&
    (await readFile(join(admin, "ORIG_HEAD"), "utf8")).trim() !== saved.base
  )
    return false;
  if (
    entries.includes("logs") &&
    (await readdir(join(admin, "logs"))).some((name) => name !== "HEAD")
  )
    return false;

  const history = await git(path, "reflog", "show", "--format=%H", "HEAD");
  if (
    history
      .trim()
      .split("\n")
      .some((commit) => commit !== saved.base)
  )
    return false;

  await git(project.root, "merge-base", "--is-ancestor", saved.base, "HEAD");
  return pristine(path, saved);
}

// Status can ignore content changes under assume-unchanged or clean filters.
async function pristine(path: string, saved: Snapshot) {
  const tree = await git(path, "ls-tree", "-rz", saved.base);
  const entries = tree.split("\0").filter(Boolean);
  if (entries.length !== saved.files.length) return false;

  const expected = new Set(entries);
  for (const file of saved.files) {
    const bytes = Buffer.from(file.bytes, "base64");
    const blob = createHash(saved.base.length === 40 ? "sha1" : "sha256")
      .update(`blob ${bytes.length}\0`)
      .update(bytes)
      .digest("hex");
    const mode = file.mode & 0o100 ? "100755" : "100644";
    if (!expected.has(`${mode} blob ${blob}\t${file.name}`)) return false;
  }

  return true;
}

/** Supply fresh trusted lifecycle facts after release. Only unchanged base trees may be removed. */
export function dispose(project: Project, lease: Lease, id: string, input: unknown) {
  const policy = S.decodeUnknownOption(Policy, { onExcessProperty: "error" })(input);
  if (policy._tag === "None" || lease.request.ownership !== "managed")
    return Effect.succeed("retained");

  return Effect.suspend(() => {
    let removing = false;
    return withCheckout(project, lease, "released", async (roots) => {
      const saved = await load(roots.state, id);
      if (hash(JSON.stringify(await capture(lease, saved))) !== id) return "retained";
      if (policy.value.action === "archive") return "archived";
      if (!(await disposable(project, lease, saved))) return "retained";

      if (hash(JSON.stringify(await capture(lease, saved))) !== id) return "retained";

      removing = true;
      await git(project.root, "worktree", "remove", lease.path);
      return "removed";
    }).pipe(Effect.orElseSucceed(() => (removing ? "uncertain" : "retained")));
  });
}
