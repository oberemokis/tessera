import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Data, Effect, Schema as S } from "effect";
import { ExecutionId, TaskId } from "../core/vocabulary.ts";
import { git, verifyCheckout, type identify } from "./git-root.ts";
import { provision } from "./roots.ts";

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

function destination(roots: Roots, request: Request) {
  if (request.ownership === "external") return request.path;

  return join(roots.worktrees, "execution-" + digest(request.executionId));
}

async function verifyBase(path: string, request: Request) {
  const head = await git(path, "rev-parse", "HEAD");
  if (head !== request.base + "\n") throw new BaseMismatch();

  if (
    request.dirty === "reject" &&
    (await git(path, "status", "--porcelain", "--untracked-files=all"))
  )
    throw new DirtyBase();
}

async function verifyTree(project: Project, path: string, request: Request) {
  const admin = await verifyCheckout(project, path);

  if ((await git(path, "rev-parse", "--show-toplevel")) !== path + "\n") throw new BaseMismatch();
  const metadata = await lstat(admin, { bigint: true });
  const identity = digest(`${metadata.dev}:${metadata.ino}:${metadata.birthtimeNs}`);

  if (request.ownership === "external") {
    if (path === project.root || path.startsWith(project.root + "/")) throw new BaseMismatch();
    return identity;
  }

  if ((await git(path, "rev-parse", "--abbrev-ref", "HEAD")) !== "HEAD\n") throw new BaseMismatch();
  return identity;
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
async function exclusive<A>(roots: Roots, path: string, operation: (file: string) => Promise<A>) {
  const file = join(roots.state, "lease-" + digest(path));
  const lock = file + ".lock";
  await mkdir(lock, { mode: 0o700 }).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "EEXIST")
      throw new LeaseConflict();
    throw error;
  });

  try {
    return await operation(file);
  } finally {
    await rmdir(lock);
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

  const identity = await verifyTree(project, path, request);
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

const update = Effect.fn(function* <A>(
  project: Project,
  lease: Lease,
  operation: (file: string) => Promise<A>,
) {
  const roots = yield* provision(project, project.root);
  const path = destination(roots, lease.request);
  if (path !== lease.path) return yield* new LeaseConflict();

  return yield* guarded(() =>
    exclusive(roots, path, async (file) => {
      if ((await record(file)) !== receipt(lease)) throw new LeaseConflict();

      // Release may follow a move. Only renewal needs the original checkout.
      if ((await record(reservation(file, lease.identity))) !== file) throw new LeaseConflict();

      return operation(file);
    }),
  );
});

/** Rotate the writer generation explicitly. No elapsed time authorizes takeover. */
export function renew(project: Project, lease: Lease) {
  return update(project, lease, async (file) => {
    const identity = await verifyTree(project, lease.path, lease.request);
    if (identity !== lease.identity) throw new LeaseConflict();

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

/** Serialize checkpoint reads and post-release retention against lease changes. */
export const withCheckout = Effect.fn(function* <A>(
  project: Project,
  lease: Lease,
  phase: "active" | "released",
  operation: (roots: Roots) => Promise<A>,
) {
  const roots = yield* provision(project, project.root);
  const path = destination(roots, lease.request);
  if (path !== lease.path || lease.ownership !== lease.request.ownership)
    return yield* new LeaseConflict();

  return yield* guarded(() =>
    exclusive(roots, path, async (file) => {
      const current = await record(file);
      const writer = await record(reservation(file, lease.identity));
      if (phase === "active") {
        if (current !== receipt(lease) || writer !== file) throw new LeaseConflict();
      } else if (
        current !== null ||
        writer !== null ||
        (await record(file + ".released")) !== receipt(lease)
      ) {
        throw new LeaseConflict();
      }

      if ((await verifyTree(project, path, lease.request)) !== lease.identity)
        throw new LeaseConflict();
      return operation(roots);
    }),
  );
});
