import { randomUUID } from "node:crypto";
import { sha256 } from "../digest.ts";
import { lstat, mkdir, readFile, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { Data, Effect, Schema as S } from "effect";
import { ExecutionId, TaskId } from "../core/vocabulary.ts";
import { git, verifyCheckout, type identify } from "./git-root.ts";
import { isSingleLinkFile, provision, verifyCheckoutDirectory } from "./roots.ts";
import { hasNodeCode, missingAsNull } from "../node-error.ts";
import { releasesLease, type WorkDecision } from "../runtime/work.ts";

/** Callers supply the project details that repository identification returns. */
export type Project = Awaited<ReturnType<typeof identify>>;

/** Successful provisioning supplies the worktree and state directories. */
type Roots = Effect.Success<ReturnType<typeof provision>>;

/** Callers supply a read-only mapping with optional CI and TZ strings. */
type Inputs = Readonly<
  Partial<
    Record<
      /** CI carries the optional continuous integration setting. */
      | "CI"
      /** TZ carries the optional time zone setting. */
      | "TZ",
      string
    >
  >
>;

/** Both ownership modes require task and execution IDs, a base commit, and setup selections. */
const common = {
  /** Callers identify the task that needs the worktree. */
  taskId: TaskId,

  /** Callers identify the execution that will use the worktree. */
  executionId: ExecutionId,

  /** Callers specify the base commit using 40 or 64 lowercase hexadecimal digits. */
  base: S.String.check(S.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u)),

  /** Callers list requested setup variables, choosing only CI and TZ. */
  setup: S.Array(
    S.Literals([
      /** CI requests the approved continuous integration setting. */
      "CI",
      /** TZ requests the approved time zone setting. */
      "TZ",
    ]),
  ),
};

/** Callers choose between a managed worktree and an existing external checkout. */
const Request = S.Union([
  /** Callers request a managed worktree and choose how to treat local changes. */
  S.Struct({
    /** Managed requests include task and execution IDs, the base commit, and setup selections. */
    ...common,

    /** Managed ownership assigns worktree creation and placement to the allocator. */
    ownership: S.Literal("managed"),

    /** Callers choose whether local changes block managed worktree creation. */
    dirty: S.Literals([
      /** The rejection policy requires a clean project checkout before worktree creation. */
      "reject",
      /** The committed-only policy permits local changes but excludes them from the new worktree. */
      "committed-only",
    ]),
  }),

  /** Callers provide an external checkout path, a change policy, and optionally its expected identity. */
  S.Struct({
    /** External requests include task and execution IDs, the base commit, and setup selections. */
    ...common,

    /** External ownership selects an existing linked checkout outside the project root. */
    ownership: S.Literal("external"),

    /** Callers choose whether to reject or preserve external checkout changes. */
    dirty: S.Literals([
      /** The rejection policy requires Git to report a clean external checkout. */
      "reject",
      /** The preservation policy keeps local changes but still requires the requested commit. */
      "preserve",
    ]),

    /** Callers supply the external checkout's absolute path outside the project root. */
    path: S.String,

    /** Callers may specify the expected checkout identity using 64 lowercase hexadecimal digits. */
    expectedIdentity: S.optionalKey(S.String.check(S.isPattern(/^[a-f0-9]{64}$/u))),
  }),
]);

/** Reject unsupported workspace request fields before allocating a checkout. */
const decode = S.decodeUnknownSync(Request, {
  onExcessProperty: "error",
});

/** Callers provide a managed or external allocation request with an ownership-specific change policy. */
type Request = typeof Request.Type;

/** Invalid request data or unexpected properties trigger an invalid allocation error. */
class InvalidAllocation extends Data.TaggedError("InvalidAllocation") {}

/** A lease conflict reports competing locks, inconsistent records, or ownership mismatches. */
class LeaseConflict extends Data.TaggedError("LeaseConflict") {}

/** A dirty base error reports local changes that the request forbids. */
class DirtyBase extends Data.TaggedError("DirtyBase") {}

/** A base mismatch reports an unexpected commit, invalid location, or attached managed HEAD. */
class BaseMismatch extends Data.TaggedError("BaseMismatch") {}

/** Missing or invalid approved environment values make requested setup unavailable. */
class SetupUnavailable extends Data.TaggedError("SetupUnavailable") {}

/** Other guarded errors produce a general allocation failure. */
class AllocationFailed extends Data.TaggedError("AllocationFailed") {}

/** Native work of the attempt may still write to the checkout, so its lease stays. */
export class WriterOutstanding extends Data.TaggedError("WriterOutstanding")<{
  /** Receive the units that still run, or the reason and the next safe step. */
  readonly decision: Exclude<
    WorkDecision,
    {
      /** Everything is accounted for, so nothing is outstanding. */
      readonly decision: "advance";
    }
  >;
}> {}

/** Preserve lease conflicts, dirty bases, base mismatches, and setup failures; generalize other errors. */
function failure(error: unknown) {
  /** The error reports a lease conflict, dirty base, base mismatch, or unavailable setup. */
  function isPreservedAllocationError(error: unknown) {
    return (
      error instanceof LeaseConflict ||
      error instanceof DirtyBase ||
      error instanceof BaseMismatch ||
      error instanceof SetupUnavailable
    );
  }

  if (isPreservedAllocationError(error)) {
    return error;
  }

  return new AllocationFailed();
}

/** Path-free slot shared by a managed allocation and its approval preview. */
export function managedSlot(executionId: string) {
  return sha256(executionId);
}

/** Use the external path or derive a managed worktree path from the execution ID. */
function destination(roots: Roots, request: Request) {
  if (request.ownership === "external") {
    return request.path;
  }

  return managedDestination(roots.worktrees, request.executionId);
}

/** Map an execution to its allocator-owned path below the managed root. */
function managedDestination(worktrees: string, executionId: string) {
  return join(worktrees, "execution-" + managedSlot(executionId));
}

/** Refuse an unexpected commit even when the checkout is otherwise clean. */
async function verifyHead(path: string, base: string) {
  const head = await git(path, "rev-parse", "HEAD");
  if (head !== base + "\n") {
    throw new BaseMismatch();
  }
}

/** Reject a mismatched base commit and enforce the requested policy on local changes. */
async function verifyBase(
  path: string,
  request: Pick<
    Request,
    /** The base identifies the commit that HEAD must match. */
    | "base"
    /** The change policy determines whether local changes block allocation. */
    | "dirty"
  >,
) {
  await verifyHead(path, request.base);

  /** The policy rejects changes and Git reports tracked or untracked changes. */
  async function hasForbiddenCheckoutChanges() {
    return (
      request.dirty === "reject" &&
      (await git(path, "status", "--porcelain", "--untracked-files=all"))
    );
  }

  if (await hasForbiddenCheckoutChanges()) {
    throw new DirtyBase();
  }
}

/** Verify the linked checkout and ownership requirements before returning its identity. */
async function verifyTree(project: Project, path: string, ownership: Request["ownership"]) {
  if (ownership === "external") {
    /** The path is relative, matches the project root, or starts beneath it. */
    function isRelativeOrWithinProject() {
      return !isAbsolute(path) || path === project.root || path.startsWith(project.root + "/");
    }

    if (isRelativeOrWithinProject()) {
      throw new BaseMismatch();
    }

    await verifyCheckoutDirectory(path);
  }

  const admin = await verifyCheckout(project, path);

  if ((await git(path, "rev-parse", "--show-toplevel")) !== path + "\n") {
    throw new BaseMismatch();
  }

  const metadata = await lstat(admin, {
    bigint: true,
  });

  const identity = sha256(`${metadata.dev}:${metadata.ino}:${metadata.birthtimeNs}`);

  if (ownership === "external") {
    return identity;
  }

  if ((await git(path, "rev-parse", "--abbrev-ref", "HEAD")) !== "HEAD\n") {
    throw new BaseMismatch();
  }

  return identity;
}

/** Freeze the linked checkout before approval without allocating it or reserving a writer. */
export function inspectExternal(project: Project, path: string, base: string) {
  return guarded(
    /** Return the external checkout's path and identity after verifying cleanliness and base. */
    async function inspectCleanExternalCheckout() {
      const identity = await verifyTree(project, path, "external");

      await verifyBase(path, {
        base,
        dirty: "reject",
      });

      return {
        path,
        identity,
      };
    },
  );
}

/** Read single-link regular files as UTF-8, return null for absence, and reject other entries. */
async function record(path: string) {
  const info = await lstat(path).catch(missingAsNull);

  if (!info) {
    return null;
  }

  if (!isSingleLinkFile(info)) {
    throw new LeaseConflict();
  }

  return readFile(path, "utf8");
}

/** Replace the destination by renaming a private temporary file containing the supplied text. */
async function publish(path: string, value: string) {
  const temp = path + "." + randomUUID();

  await writeFile(temp, value, {
    flag: "wx",
    mode: 0o600,
  });

  await rename(temp, path);
}

/** Only an existing lock or writer marker means that a competing lease won the claim. */
function rejectLeaseCollision(error: unknown) {
  if (hasNodeCode(error, "EEXIST")) {
    throw new LeaseConflict();
  }

  throw error;
}

/**
 * Format the state file for a checkout without embedding its path in a filename.
 * @param state Project-local state directory.
 * @param path Absolute path of the checkout.
 * @returns The generation-independent path of the lease receipt.
 */
export function leaseReceiptPath(state: string, path: string) {
  return join(state, "lease-" + sha256(path));
}

/**
 * Locate the lock that serializes changes to a checkout lease.
 * @param file Lease receipt path, including the state directory.
 * @returns The directory created exclusively for this receipt.
 */
export function leaseLockPath(file: string) {
  return file + ".lock";
}

/**
 * Locate the release witness used to authorize managed cleanup.
 * @param file Lease receipt path for the managed worktree.
 * @returns The persistent release receipt independent of the current writer.
 */
function releasedReceiptPath(file: string) {
  return file + ".released";
}

// A crashed allocator leaves a visible lock for reconciliation, never an implicit takeover.

/** Lock the checkout path and return its lease filename, rejecting existing locks. */
async function lockLease(roots: Roots, path: string) {
  const file = leaseReceiptPath(roots.state, path);

  const lock = leaseLockPath(file);

  await mkdir(lock, {
    mode: 0o700,
  }).catch(rejectLeaseCollision);

  return file;
}

/** Run the lease operation under lock and unlock even if it fails. */
async function exclusive<A>(roots: Roots, path: string, operation: (file: string) => Promise<A>) {
  const file = await lockLease(roots, path);

  try {
    return await operation(file);
  } finally {
    await rmdir(leaseLockPath(file));
  }
}

/** Freeze requested setup values and reject missing, nonstring, or NUL-containing inputs. */
function environment(request: Request, approved: Inputs) {
  const selected: Partial<
    Record<
      /** CI holds the approved continuous integration value when requested. */
      | "CI"
      /** TZ holds the approved time zone value when requested. */
      | "TZ",
      string
    >
  > = {};

  for (const name of request.setup) {
    const value = approved[name];

    if (!Object.hasOwn(approved, name)) {
      throw new SetupUnavailable();
    }

    if (typeof value !== "string") {
      throw new SetupUnavailable();
    }

    if (value.includes("\0")) {
      throw new SetupUnavailable();
    }

    selected[name] = value;
  }

  return Object.freeze(selected);
}

/** Reserve a private directory and create a detached worktree with Git hooks disabled. */
async function createTree(root: string, path: string, base: string) {
  // Git accepts an existing empty directory. Reserve it ourselves first.
  await mkdir(path, {
    mode: 0o700,
  });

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

/** Derive the identity-based writer reservation path beside the lease file. */
function reservation(file: string, identity: string) {
  return join(dirname(file), "writer-" + identity);
}

/** Claim the checkout's writer marker exclusively before publishing the lease intent. */
async function reserve(file: string, identity: string, intent: string) {
  const marker = reservation(file, identity);

  await writeFile(marker, file, {
    flag: "wx",
    mode: 0o600,
  }).catch(rejectLeaseCollision);

  await publish(file, intent);
}

/** Only allocator-owned requests can create a checkout. */
type ManagedRequest = Extract<
  Request,
  {
    /** Let the allocator create a project-local worktree. */
    ownership: "managed";
  }
>;

/** An existing receipt or an external worktree precludes creation. */
function newCheckoutRequest(existing: Awaited<ReturnType<typeof record>>, request: Request) {
  if (existing !== null) {
    return undefined;
  }

  return request.ownership === "managed" ? request : undefined;
}

/** Persist the creation marker before Git so recovery cannot adopt a partial checkout. */
async function createManagedCheckout(
  project: Project,
  file: string,
  path: string,
  request: ManagedRequest,
) {
  await verifyBase(project.root, request);

  // A crash during Git creation must leave a distinguishable intent, not an adoptable tree.
  await publish(file, "creating:" + JSON.stringify(request));

  await createTree(project.root, path, request.base);
}

/** Bind a writer to one verified checkout and reject any conflicting reservation. */
function leaseIntent(
  request: Request,
  identity: string,
  existing: Awaited<ReturnType<typeof record>>,
) {
  /** The external request specifies an identity that differs from the verified checkout identity. */
  function hasUnexpectedExternalIdentity() {
    return (
      request.ownership === "external" &&
      request.expectedIdentity &&
      request.expectedIdentity !== identity
    );
  }

  if (hasUnexpectedExternalIdentity()) {
    throw new LeaseConflict();
  }

  const intent = JSON.stringify([identity, request]);

  /** An existing lease record differs from the proposed checkout identity and request. */
  function hasConflictingLeaseIntent() {
    return existing !== null && existing !== intent;
  }

  if (hasConflictingLeaseIntent()) {
    throw new LeaseConflict();
  }

  return intent;
}

/** External trees need a full base check; managed trees must still point at the pinned commit. */
async function verifyCheckoutBase(path: string, request: Request) {
  if (request.ownership === "external") {
    return verifyBase(path, request);
  }

  return verifyHead(path, request.base);
}

/** Require the checkout identity to name this lease file as its exclusive writer. */
async function requireReservation(file: string, identity: string) {
  const owner = await record(reservation(file, identity));
  if (owner !== file) {
    throw new LeaseConflict();
  }
}

/** Create managed worktrees as needed, verify checkout identity, and secure the writer reservation. */
async function prepare(project: Project, path: string, file: string, request: Request) {
  const existing = await record(file);

  const managed = newCheckoutRequest(existing, request);

  if (managed) {
    await createManagedCheckout(project, file, path, managed);
  }

  const identity = await verifyTree(project, path, request.ownership);

  const intent = leaseIntent(request, identity, existing);

  await verifyCheckoutBase(path, request);

  if (existing === null) {
    await reserve(file, identity, intent);
  } else {
    await requireReservation(file, identity);
  }

  return identity;
}

/** Return a frozen lease with a fresh generation and validated setup values. */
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

/** Callers receive the checkout path, request, ownership, identity, generation, and selected environment. */
export type Lease = ReturnType<typeof grant>;

/** Serialize the lease generation, checkout identity, and request as a JSON array. */
function receipt(lease: Lease) {
  return JSON.stringify([lease.generation, lease.identity, lease.request]);
}

/** Prevent interruption while running the operation and translate failures into allocation errors. */
function guarded<A>(operation: () => Promise<A>) {
  return Effect.uninterruptible(
    Effect.tryPromise({
      try: operation,
      catch: failure,
    }),
  );
}

/** Allocate after authorization. Supply only trusted, nonsecret CI/TZ inputs.
 * Retry SetupUnavailable with the same request; ambiguous Git outcomes stay reserved.
 * External trees must be linked siblings outside the registered checkout.
 */
export const allocate = Effect.fn(function* (project: Project, input: unknown, approved: Inputs) {
  /** Decode the allocation request and reject invalid or unexpected properties. */
  function decodeRequest() {
    return decode(input);
  }

  /** Convert any request decoding failure into an invalid allocation error. */
  function invalidRequest() {
    return new InvalidAllocation();
  }

  const request = yield* Effect.try({
    try: decodeRequest,
    catch: invalidRequest,
  });

  // Concurrent first use can race on mkdir. Revalidate once before any lease side effect.
  const roots = yield* provision(project, project.root).pipe(
    Effect.retry({
      times: 1,
    }),
  );

  const path = destination(roots, request);

  return yield* guarded(
    /** Run allocation under the destination's exclusive lease lock. */
    function allocateUnderPathLock() {
      return exclusive(
        roots,
        path,
        /** Prepare the checkout, grant a lease, and publish its receipt before returning it. */
        async function issueCheckoutLease(file) {
          const identity = await prepare(project, path, file, request);

          const lease = grant(path, identity, request, approved);

          await publish(file, receipt(lease));

          return lease;
        },
      );
    },
  );
});

/** Return provisioned directories unless the lease contradicts its requested path or ownership. */
const leaseRoots = Effect.fn(function* (project: Project, lease: Lease) {
  const roots = yield* provision(project, project.root);

  const path = destination(roots, lease.request);

  /** The lease path or ownership differs from what its request determines. */
  function leasePathOrOwnershipDiffers() {
    return path !== lease.path || lease.ownership !== lease.request.ownership;
  }

  if (leasePathOrOwnershipDiffers()) {
    return yield* new LeaseConflict();
  }

  return roots;
});

/** Validate the lease path and ownership before locking the path for the operation. */
const withLeaseFile = Effect.fn(function* <A>(
  project: Project,
  lease: Lease,
  operation: (file: string, roots: Roots) => Promise<A>,
) {
  const roots = yield* leaseRoots(project, lease);

  return yield* guarded(
    /** Run the operation while holding the checkout path's exclusive lease lock. */
    function lockLeaseForOperation() {
      return exclusive(
        roots,
        lease.path,
        /** Invoke the operation with the lease file path and provisioned workspace directories. */
        function supplyLeaseFileAndRoots(file) {
          return operation(file, roots);
        },
      );
    },
  );
});

/** Lock the checkout path until the scope ends and return its lease file path. */
function holdLeaseLock(roots: Roots, path: string) {
  return Effect.acquireRelease(
    guarded(
      /** Take the lock or report the competing holder as a conflict. */
      function acquireLeaseLock() {
        return lockLease(roots, path);
      },
    ),

    /** Unlock at scope exit and treat removal failures as fatal. */
    function finalizeLeaseLock(locked) {
      return Effect.orDie(
        guarded(
          /** Remove the lock directory for the checkout's lease. */
          function removeLeaseLockDirectory() {
            return rmdir(leaseLockPath(locked));
          },
        ),
      );
    },
  );
}

/** Reject the lease unless both its receipt and writer reservation match. */
async function requireWriter(file: string, lease: Lease) {
  if ((await record(file)) !== receipt(lease)) {
    throw new LeaseConflict();
  }

  await requireReservation(file, lease.identity);
}

/** Run the update under lock only after confirming the current writer. */
function update<A>(project: Project, lease: Lease, operation: (file: string) => Promise<A>) {
  return withLeaseFile(
    project,
    lease,
    /** Verify the receipt and writer reservation before invoking the file operation. */
    async function authorizeWriterUpdate(file) {
      await requireWriter(file, lease);

      return operation(file);
    },
  );
}

/** Rotate the writer generation explicitly. No elapsed time authorizes takeover. */
export function renew(project: Project, lease: Lease) {
  return update(
    project,
    lease,
    /** Verify checkout identity, publish the renewed receipt, and return the new lease. */
    async function rotateWriterGeneration(file) {
      await requireIdentity(project, lease);

      const next = grant(lease.path, lease.identity, lease.request, lease.environment);

      await publish(file, receipt(next));

      return next;
    },
  );
}

/** Record managed releases before removing the lease file and writer reservation. */
async function releaseWriterReservation(file: string, lease: Lease) {
  if (lease.request.ownership === "managed") {
    await publish(releasedReceiptPath(file), receipt(lease));
  }

  await unlink(file);

  await unlink(reservation(file, lease.identity));
}

/** Release only after confirmed writer termination. Retain all working files. */
export function release(project: Project, lease: Lease) {
  return update(
    project,
    lease,
    /** Release the writer that the update has just confirmed. */
    function releaseConfirmedWriter(file) {
      return releaseWriterReservation(file, lease);
    },
  );
}

/** The native work of one execution as its host accounts for it. */
export type AccountedWork = {
  /** Identify the execution whose work was observed. */
  readonly executionId: typeof ExecutionId.Type;

  /** The decision on every attempt of this execution that submitted work. */
  readonly attempts: readonly WorkDecision[];
};

/** A decision that keeps the lease with its writer. */
type HoldingDecision = WriterOutstanding["decision"];

/** The decision on an account without attempts. Nothing in it proves that the writer ended. */
const nothingAccounted: HoldingDecision = {
  decision: "wait",
  keys: [],
};

/** Tell whether a decision keeps the lease with its writer. */
function holdsLease(decision: WorkDecision): decision is HoldingDecision {
  return !releasesLease(decision);
}

/** Find the first decision that keeps the lease, or nothing if every attempt advances. */
function findHoldingDecision({ attempts }: AccountedWork) {
  return attempts.length === 0 ? nothingAccounted : attempts.find(holdsLease);
}

/**
 * Check the writer, ask for the account and release the lease, all under one lock.
 * The account names its execution and holds the decision on each attempt that submitted work.
 */
const releaseUnderLock = Effect.fn(function* <Failure, Services>(
  project: Project,
  lease: Lease,
  account: Effect.Effect<AccountedWork, Failure, Services>,
) {
  const roots = yield* leaseRoots(project, lease);

  const file = yield* holdLeaseLock(roots, lease.path);

  yield* guarded(
    /** Refuse another generation before anybody observes the work. */
    function verifyReleasingWriter() {
      return requireWriter(file, lease);
    },
  );

  const accounted = yield* account;

  // The work of another execution proves nothing about this writer, not even if it is complete.
  if (accounted.executionId !== lease.request.executionId) {
    return yield* new LeaseConflict();
  }

  const decision = findHoldingDecision(accounted);

  if (decision !== undefined) {
    return yield* new WriterOutstanding({
      decision,
    });
  }

  // The lock has excluded every other change since the check, so the writer is still the same.
  yield* guarded(
    /** Release the writer whose work is accounted for. */
    function releaseAccountedWriter() {
      return releaseWriterReservation(file, lease);
    },
  );
});

/**
 * Release a lease only after every attempt of its execution is accounted for.
 * The account runs under the lock that a submission needs, so no prompt starts after its answer.
 * @param project Registered project of the checkout.
 * @param lease Lease of the present writer. Another generation is refused before the account runs.
 * @param account Observe the native work of the execution. The answer names this execution and
 * holds the decision on each attempt that submitted work. It runs at most once.
 * @returns Nothing once the lease is released. The lease stays if the account fails, is
 * interrupted, names another execution, holds no attempt or leaves work outstanding. All working
 * files stay in every case.
 */
export const releaseAccounted = Effect.fn(function* <Failure, Services>(
  project: Project,
  lease: Lease,
  account: Effect.Effect<AccountedWork, Failure, Services>,
): Effect.fn.Return<
  void,
  /** The account of the work failed. */
  | Failure
  /** An attempt is not accounted for, or the account holds none. */
  | WriterOutstanding
  /** The lease cannot be checked or changed, or the account names another execution. */
  | Effect.Error<ReturnType<typeof release>>,
  Services
> {
  return yield* Effect.scoped(releaseUnderLock(project, lease, account));
});

/** Reconcile a committed terminal step. A later generation owns its own reservation. */
export function retireExternal(project: Project, lease: Lease) {
  if (lease.request.ownership !== "external") {
    return Effect.fail(new LeaseConflict());
  }

  return withLeaseFile(
    project,
    lease,
    /** Skip stale generations; otherwise remove the matching writer marker and external receipt. */
    async function retireExternalGeneration(file) {
      if ((await record(file)) !== receipt(lease)) {
        return;
      }

      // Keep the generation receipt until the marker is gone so a replay can finish cleanup.
      const marker = reservation(file, lease.identity);

      if ((await record(marker)) === file) {
        await unlink(marker);
      }

      await unlink(file);
    },
  );
}

/** Reject the lease if the verified checkout identity has changed. */
async function requireIdentity(project: Project, lease: Lease) {
  const identity = await verifyTree(project, lease.path, lease.ownership);
  if (identity !== lease.identity) {
    throw new LeaseConflict();
  }
}

/** Fence this writer until the submission transaction has committed or rolled back. */
export const holdForSubmission = Effect.fn(function* (
  project: Project,
  lease: Lease,
  attempt: number,
) {
  const roots = yield* leaseRoots(project, lease);

  const file = yield* holdLeaseLock(roots, lease.path);

  yield* guarded(
    /** Verify writer and checkout identity; recheck external base policy only on attempt one. */
    async function verifySubmissionWriter() {
      await requireWriter(file, lease);

      await requireIdentity(project, lease);

      // Corrections keep the edits from earlier attempts.

      /** The lease covers an external checkout and the attempt number is one. */
      function isFirstExternalSubmission() {
        return lease.ownership === "external" && attempt === 1;
      }

      if (isFirstExternalSubmission()) {
        await verifyBase(lease.path, lease.request);
      }
    },
  );
});

/** Reject a stale release receipt or any subsequent claim on the same checkout. */
async function requireReleasedCheckout(file: string, lease: Lease) {
  if ((await record(file)) !== null) {
    throw new LeaseConflict();
  }

  if ((await record(reservation(file, lease.identity))) !== null) {
    throw new LeaseConflict();
  }

  if ((await record(releasedReceiptPath(file))) !== receipt(lease)) {
    throw new LeaseConflict();
  }
}

/** Hold the lease lock across the policy check, identity check and operation. */
function useCheckout<A>(
  project: Project,
  lease: Lease,
  validate: typeof requireWriter,
  operation: (roots: Roots) => Promise<A>,
) {
  /** Check ownership and identity while the lease file is locked. */
  async function accessCheckout(file: string, roots: Roots) {
    await validate(file, lease);

    // A replacement worktree can occupy the same path even with a matching receipt.
    await requireIdentity(project, lease);

    return operation(roots);
  }

  return withLeaseFile(project, lease, accessCheckout);
}

/** Run only while this generation holds both the receipt and writer reservation. */
export function withActiveCheckout<A>(
  project: Project,
  lease: Lease,
  operation: (roots: Roots) => Promise<A>,
) {
  return useCheckout(project, lease, requireWriter, operation);
}

/** Run only after a matching release and before a subsequent owner takes the path. */
export function withReleasedCheckout<A>(
  project: Project,
  lease: Lease,
  operation: (roots: Roots) => Promise<A>,
) {
  return useCheckout(project, lease, requireReleasedCheckout, operation);
}

/** Support phase-based callers while keeping both access policies independently callable. */
export function withCheckout<A>(
  project: Project,
  lease: Lease,
  phase:
    /** Active access requires the current writer receipt and reservation. */
    | "active"
    /** Released access requires a matching release receipt and no lease or writer reservation. */
    | "released",
  operation: (roots: Roots) => Promise<A>,
) {
  const access = phase === "released" ? withReleasedCheckout : withActiveCheckout;

  return access(project, lease, operation);
}
