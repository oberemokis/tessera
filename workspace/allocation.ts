import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { Data, Effect, Schema as S } from "effect";
import { ExecutionId, TaskId } from "../core/vocabulary.ts";
import { git, verifyCheckout, type identify } from "./git-root.ts";
import { provision, verifyDirectory } from "./roots.ts";

export type Project = Awaited<ReturnType<typeof identify>>;
type Roots = Effect.Success<ReturnType<typeof provision>>;
type Inputs = Readonly<Partial<Record<"CI" | "TZ", string>>>;

const common = {
  taskId: TaskId,
  executionId: ExecutionId,
  base: S.String.check(S.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u)),
  setup: S.Array(S.Literals(["CI", "TZ"])),
};

const Request = S.Union([
  S.Struct({
    ...common,
    ownership: S.Literal("managed"),
    dirty: S.Literals(["reject", "committed-only"]),
  }),
  S.Struct({
    ...common,
    ownership: S.Literal("external"),
    dirty: S.Literals(["reject", "preserve"]),
    path: S.String,
    expectedIdentity: S.optionalKey(S.String.check(S.isPattern(/^[a-f0-9]{64}$/u))),
  }),
]);
const decode = S.decodeUnknownSync(Request, { onExcessProperty: "error" });
type Request = typeof Request.Type;

class InvalidAllocation extends Data.TaggedError("InvalidAllocation") {}
class LeaseConflict extends Data.TaggedError("LeaseConflict") {}
class DirtyBase extends Data.TaggedError("DirtyBase") {}
class BaseMismatch extends Data.TaggedError("BaseMismatch") {}
class SetupUnavailable extends Data.TaggedError("SetupUnavailable") {}
class AllocationFailed extends Data.TaggedError("AllocationFailed") {}

function failure(error: unknown) {
  if (
    error instanceof LeaseConflict ||
    error instanceof DirtyBase ||
    error instanceof BaseMismatch ||
    error instanceof SetupUnavailable
  )
    return error;

  return new AllocationFailed();
}

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

/** Path-free slot shared by a managed allocation and its approval preview. */
export function managedSlot(executionId: string) {
  return digest(executionId);
}

function destination(roots: Roots, request: Request) {
  if (request.ownership === "external") return request.path;

  return join(roots.worktrees, "execution-" + managedSlot(request.executionId));
}

async function verifyBase(path: string, request: Pick<Request, "base" | "dirty">) {
  const head = await git(path, "rev-parse", "HEAD");
  if (head !== request.base + "\n") throw new BaseMismatch();

  if (
    request.dirty === "reject" &&
    (await git(path, "status", "--porcelain", "--untracked-files=all"))
  )
    throw new DirtyBase();
}

async function verifyTree(project: Project, path: string, ownership: Request["ownership"]) {
  if (ownership === "external") {
    if (!isAbsolute(path) || path === project.root || path.startsWith(project.root + "/"))
      throw new BaseMismatch();

    await verifyDirectory(path, false);
  }

  const admin = await verifyCheckout(project, path);

  if ((await git(path, "rev-parse", "--show-toplevel")) !== path + "\n") throw new BaseMismatch();
  const metadata = await lstat(admin, { bigint: true });
  const identity = digest(`${metadata.dev}:${metadata.ino}:${metadata.birthtimeNs}`);

  if (ownership === "external") return identity;

  if ((await git(path, "rev-parse", "--abbrev-ref", "HEAD")) !== "HEAD\n") throw new BaseMismatch();
  return identity;
}

/** Freeze the linked checkout before approval without allocating it or reserving a writer. */
export function inspectExternal(project: Project, path: string, base: string) {
  return guarded(async () => {
    const identity = await verifyTree(project, path, "external");

    await verifyBase(path, { base, dirty: "reject" });

    return { path, identity };
  });
}

function absent(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function record(path: string) {
  const info = await lstat(path).catch((error) => {
    if (absent(error)) return null;
    throw error;
  });

  if (!info) return null;
  if (!info.isFile() || info.nlink !== 1) throw new LeaseConflict();

  return readFile(path, "utf8");
}

async function publish(path: string, value: string) {
  const temp = path + "." + randomUUID();
  await writeFile(temp, value, { flag: "wx", mode: 0o600 });

  await rename(temp, path);
}

// A crashed allocator leaves a visible lock for reconciliation, never an implicit takeover.
async function lockLease(roots: Roots, path: string) {
  const file = join(roots.state, "lease-" + digest(path));
  const lock = file + ".lock";
  await mkdir(lock, { mode: 0o700 }).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "EEXIST")
      throw new LeaseConflict();
    throw error;
  });

  return file;
}

async function exclusive<A>(roots: Roots, path: string, operation: (file: string) => Promise<A>) {
  const file = await lockLease(roots, path);

  try {
    return await operation(file);
  } finally {
    await rmdir(file + ".lock");
  }
}

function environment(request: Request, approved: Inputs) {
  const selected: Partial<Record<"CI" | "TZ", string>> = {};

  for (const name of request.setup) {
    const value = approved[name];
    if (!Object.hasOwn(approved, name) || typeof value !== "string" || value.includes("\0"))
      throw new SetupUnavailable();

    selected[name] = value;
  }

  return Object.freeze(selected);
}

async function createTree(root: string, path: string, base: string) {
  // Git accepts an existing empty directory. Reserve it ourselves first.
  await mkdir(path, { mode: 0o700 });

  await git(
    root,
    "-c",
    "core.hooksPath=/dev/null",
    "worktree",
    "add",
    "--detach",
    "--",
    path,
    base,
  );
}

// The Git admin directory follows a worktree move. Reserve it independently of the path.
function reservation(file: string, identity: string) {
  return join(dirname(file), "writer-" + identity);
}

async function reserve(file: string, identity: string, intent: string) {
  const marker = reservation(file, identity);
  await writeFile(marker, file, { flag: "wx", mode: 0o600 }).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "EEXIST")
      throw new LeaseConflict();
    throw error;
  });

  await publish(file, intent);
}

async function prepare(project: Project, path: string, file: string, request: Request) {
  const existing = await record(file);
  if (existing === null && request.ownership === "managed") {
    await verifyBase(project.root, request);
    await publish(file, "creating:" + JSON.stringify(request));
    await createTree(project.root, path, request.base);
  }

  const identity = await verifyTree(project, path, request.ownership);
  if (
    request.ownership === "external" &&
    request.expectedIdentity &&
    request.expectedIdentity !== identity
  )
    throw new LeaseConflict();

  const intent = JSON.stringify([identity, request]);
  if (existing !== null && existing !== intent) throw new LeaseConflict();

  if (request.ownership === "external") await verifyBase(path, request);
  else if ((await git(path, "rev-parse", "HEAD")) !== request.base + "\n") throw new BaseMismatch();

  if (existing === null) await reserve(file, identity, intent);
  else if ((await record(reservation(file, identity))) !== file) throw new LeaseConflict();

  return identity;
}

function grant(path: string, identity: string, request: Request, approved: Inputs) {
  return Object.freeze({
    path,
    request,
    ownership: request.ownership,
    identity,
    generation: randomUUID(),
    environment: environment(request, approved),
  });
}

export type Lease = ReturnType<typeof grant>;

function receipt(lease: Lease) {
  return JSON.stringify([lease.generation, lease.identity, lease.request]);
}

function guarded<A>(operation: () => Promise<A>) {
  return Effect.uninterruptible(Effect.tryPromise({ try: operation, catch: failure }));
}

/** Allocate after authorization. Supply only trusted, nonsecret CI/TZ inputs.
 * Retry SetupUnavailable with the same request; ambiguous Git outcomes stay reserved.
 * External trees must be linked siblings outside the registered checkout.
 */
export const allocate = Effect.fn(function* (project: Project, input: unknown, approved: Inputs) {
  const request = yield* Effect.try({
    try: () => decode(input),
    catch: () => new InvalidAllocation(),
  });
  // Concurrent first use can race on mkdir. Revalidate once before any lease side effect.
  const roots = yield* provision(project, project.root).pipe(Effect.retry({ times: 1 }));
  const path = destination(roots, request);

  return yield* guarded(() =>
    exclusive(roots, path, async (file) => {
      const identity = await prepare(project, path, file, request);
      const lease = grant(path, identity, request, approved);

      await publish(file, receipt(lease));
      return lease;
    }),
  );
});

const leaseRoots = Effect.fn(function* (project: Project, lease: Lease) {
  const roots = yield* provision(project, project.root);
  const path = destination(roots, lease.request);
  if (path !== lease.path || lease.ownership !== lease.request.ownership)
    return yield* new LeaseConflict();

  return roots;
});

const withLeaseFile = Effect.fn(function* <A>(
  project: Project,
  lease: Lease,
  operation: (file: string, roots: Roots) => Promise<A>,
) {
  const roots = yield* leaseRoots(project, lease);

  return yield* guarded(() => exclusive(roots, lease.path, (file) => operation(file, roots)));
});

async function requireWriter(file: string, lease: Lease) {
  if ((await record(file)) !== receipt(lease)) throw new LeaseConflict();
  if ((await record(reservation(file, lease.identity))) !== file) throw new LeaseConflict();
}

function update<A>(project: Project, lease: Lease, operation: (file: string) => Promise<A>) {
  return withLeaseFile(project, lease, async (file) => {
    await requireWriter(file, lease);

    return operation(file);
  });
}

/** Rotate the writer generation explicitly. No elapsed time authorizes takeover. */
export function renew(project: Project, lease: Lease) {
  return update(project, lease, async (file) => {
    await requireIdentity(project, lease);

    const next = grant(lease.path, lease.identity, lease.request, lease.environment);

    await publish(file, receipt(next));
    return next;
  });
}

/** Release only after confirmed writer termination. Retain all working files. */
export function release(project: Project, lease: Lease) {
  return update(project, lease, async (file) => {
    if (lease.request.ownership === "managed") await publish(file + ".released", receipt(lease));

    await unlink(file);
    await unlink(reservation(file, lease.identity));
  });
}

/** Reconcile a committed terminal step. A later generation owns its own reservation. */
export function retireExternal(project: Project, lease: Lease) {
  if (lease.request.ownership !== "external") return Effect.fail(new LeaseConflict());

  return withLeaseFile(project, lease, async (file) => {
    if ((await record(file)) !== receipt(lease)) return;

    // Keep the generation receipt until the marker is gone so a replay can finish cleanup.
    const marker = reservation(file, lease.identity);
    if ((await record(marker)) === file) await unlink(marker);

    await unlink(file);
  });
}

async function requireIdentity(project: Project, lease: Lease) {
  const identity = await verifyTree(project, lease.path, lease.ownership);
  if (identity !== lease.identity) throw new LeaseConflict();
}

/** Fence this writer until the submission transaction has committed or rolled back. */
export const holdForSubmission = Effect.fn(function* (
  project: Project,
  lease: Lease,
  attempt: number,
) {
  const roots = yield* leaseRoots(project, lease);
  const file = yield* Effect.acquireRelease(
    guarded(() => lockLease(roots, lease.path)),
    (locked) => Effect.orDie(guarded(() => rmdir(locked + ".lock"))),
  );

  yield* guarded(async () => {
    await requireWriter(file, lease);
    await requireIdentity(project, lease);

    // Corrections keep the edits from earlier attempts.
    if (lease.ownership === "external" && attempt === 1)
      await verifyBase(lease.path, lease.request);
  });
});

/** Serialize checkpoint reads and post-release retention against lease changes. */
export function withCheckout<A>(
  project: Project,
  lease: Lease,
  phase: "active" | "released",
  operation: (roots: Roots) => Promise<A>,
) {
  return withLeaseFile(project, lease, async (file, roots) => {
    if (phase === "released") {
      if (
        (await record(file)) !== null ||
        (await record(reservation(file, lease.identity))) !== null ||
        (await record(file + ".released")) !== receipt(lease)
      )
        throw new LeaseConflict();
    } else {
      await requireWriter(file, lease);
    }

    await requireIdentity(project, lease);

    return operation(roots);
  });
}
