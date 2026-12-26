import { spawnSync } from "node:child_process";
import { fixtureGit } from "./git-fixture.ts";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cause, Data, Deferred, Effect, Exit, Fiber, Schema as S } from "effect";
import { afterEach, beforeEach, expect, it } from "vitest";
import { AttemptId, ExecutionId, OperationId } from "../core/vocabulary.ts";
import {
  decideWork,
  type BlockReason,
  type NextAction,
  type WorkDecision,
  type WorkObservation,
  type WorkRecord,
  type WorkUnit,
} from "../runtime/work.ts";
import { registerProject, provision } from "./roots.ts";
import {
  allocate,
  holdForSubmission,
  inspectExternal,
  leaseLockPath,
  leaseReceiptPath,
  release,
  releaseAccounted,
  renew,
  retireExternal,
  withActiveCheckout,
  withReleasedCheckout,
  type AccountedWork,
  type Lease,
  type WriterOutstanding,
} from "./allocation.ts";
import { checkpoint } from "./checkpoint.ts";

let root: string;
let sandbox: string;

/** Run Git in the specified directory and return trimmed output or throw on failure. */
function git(path: string, ...args: string[]) {
  return fixtureGit(sandbox, path, ...args).trim();
}

beforeEach(
  /** Initialize a temporary Git repository and commit its ignore rules. */
  function createProjectSandbox() {
    sandbox = realpathSync(mkdtempSync(join(tmpdir(), "allocation-")));

    root = join(sandbox, "project");

    git(sandbox, "init", "-q", root);

    writeFileSync(join(root, ".gitignore"), "/.tessera/local/\nignored\n");

    git(root, "add", ".gitignore");

    git(
      root,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );
  },
);

afterEach(
  /** Remove the sandbox and all its contents after each test. */
  function removeProjectSandbox() {
    return rmSync(sandbox, {
      recursive: true,
      force: true,
    });
  },
);

/** Return the registered project, provisioned paths, and a managed allocation request targeting HEAD. */
async function fixture() {
  const project = await Effect.runPromise(registerProject(root));

  const paths = await Effect.runPromise(provision(project, root));

  const base = git(root, "rev-parse", "HEAD");

  const request = {
    taskId: "TASK-a",
    executionId: "EXEC-one",
    ownership: "managed",
    base,
    dirty: "reject",
    setup: ["CI"],
  };

  return {
    project,
    paths,
    request,
  };
}

const slow = {
  timeout: 60000,
};

it(
  "pins a detached commit and only passes approved inputs after explicit dirty consent",
  slow,

  /** Allocate a detached checkout with approved inputs after consent to exclude local changes. */
  async function allocateCommittedSnapshot() {
    const { project, request, paths } = await fixture();

    writeFileSync(join(root, "draft"), "local");

    writeFileSync(join(root, "ignored"), "private");

    const approved = {
      CI: "true",
      other: "not requested",
    };

    const dirty = {
      ...request,
      dirty: "committed-only",
    };

    /** Return the allocation error and reject the promise if allocation succeeds. */
    const rejected = (input: unknown) =>
      Effect.runPromise(Effect.flip(allocate(project, input, approved)));

    expectAllocationFailure((await rejected(request))._tag, "DirtyBase");

    expectAllocationFailure(
      (
        await rejected({
          ...dirty,
          setup: ["other"],
        })
      )._tag,
      "InvalidAllocation",
    );

    expectAllocationFailure(
      (
        await rejected({
          ...dirty,
          base: "0".repeat(40),
        })
      )._tag,
      "BaseMismatch",
    );

    expectManagedWorktrees(readdirSync(paths.worktrees), []);

    const lease = await Effect.runPromise(allocate(project, dirty, approved));

    expectOnlyApprovedInput(lease.environment, {
      CI: "true",
    });

    expectRequestedCommit(git(lease.path, "rev-parse", "HEAD"), request.base);

    expectDetachedHead(git(lease.path, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");

    expectFileIncluded(existsSync(join(lease.path, "draft")), false);

    expectFileIncluded(existsSync(join(lease.path, "ignored")), false);

    expectWorkspaceStatus(git(root, "status", "--porcelain"), "?? draft");
  },
);

/**
 * Check the reason for rejecting a workspace operation.
 * @param observed - Error tag from the attempted operation.
 * @param expected - Required failure for this lease or request.
 * @returns Nothing; a mismatch fails the test.
 */
function expectAllocationFailure(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/**
 * Check that the allocator left no managed worktrees.
 * @param observed - Names in the managed worktree directory.
 * @param expected - Expected empty directory listing.
 * @returns Nothing; a mismatch fails the test.
 */
function expectManagedWorktrees(observed: readonly string[], expected: readonly []) {
  expect(observed).toEqual(expected);
}

/** The lease environment contains only CI with the supplied text value true. */
function expectOnlyApprovedInput(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** The leased worktree points to the requested base commit. */
function expectRequestedCommit(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** The leased worktree points directly to a commit rather than a branch. */
function expectDetachedHead(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/**
 * Check whether a local file reached the allocated worktree.
 * @param observed - Presence of the file in the worktree.
 * @param expected - Presence allowed by the allocation request.
 * @returns Nothing; a mismatch fails the test.
 */
function expectFileIncluded(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/**
 * Check the state of the original project after allocation.
 * @param observed - Git porcelain status of the project root.
 * @param expected - Changes that must remain in the project.
 * @returns Nothing; a mismatch fails the test.
 */
function expectWorkspaceStatus(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

it(
  "recovers setup in place and fences stale releases without owning the external tree",
  slow,

  /** Retry setup in place, reject stale releases, and preserve the external worktree. */
  async function recoverExternalSetup() {
    const { project, paths, request } = await fixture();

    const path = join(sandbox, "external");

    git(root, "worktree", "add", "-q", "--detach", path, "HEAD");

    const note = join(path, "note");

    writeFileSync(note, "user work");

    const input = {
      ...request,
      ownership: "external",
      path,
      dirty: "preserve",
    };

    const before = git(root, "worktree", "list", "--porcelain");

    const failure = await Effect.runPromise(Effect.flip(allocate(project, input, {})));

    expectAllocationFailure(failure._tag, "SetupUnavailable");

    const lease = await Effect.runPromise(
      allocate(project, input, {
        CI: "true",
      }),
    );

    expectExternalOwnershipRetained(lease, {
      path,
      ownership: "external",
    });

    const other = {
      ...input,
      executionId: "EXEC-two",
    };

    expectAllocationFailure(
      (
        await Effect.runPromise(
          Effect.flip(
            allocate(project, other, {
              CI: "true",
            }),
          ),
        )
      )._tag,
      "LeaseConflict",
    );

    const next = await Effect.runPromise(renew(project, lease));

    expectRenewedGeneration(next.generation, lease.generation);

    expectAllocationFailure(
      (await Effect.runPromise(Effect.flip(release(project, lease))))._tag,
      "LeaseConflict",
    );

    await Effect.runPromise(release(project, next));

    expectPreservedNote(readFileSync(note, "utf8"), "user work");

    expectUnchangedWorktreeList(git(root, "worktree", "list", "--porcelain"), before);

    expectManagedWorktrees(readdirSync(paths.worktrees), []);
  },
);

/** The recovered lease keeps the supplied path and external ownership. */
function expectExternalOwnershipRetained(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** Renewal gives the external lease a different generation. */
function expectRenewedGeneration(observed: string, expected: string) {
  expect(observed).not.toBe(expected);
}

/**
 * Check that a lease change preserved a user note.
 * @param observed - Text of the note after changing the lease.
 * @param expected - Original text of the note.
 * @returns Nothing; a mismatch fails the test.
 */
function expectPreservedNote(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** Git reports identical worktree details before allocation and after release. */
function expectUnchangedWorktreeList(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** Start a worker that exits with status 79 while holding the checkout lock. */
function crashWithLock(lease: Lease) {
  const worker = `
    import { Effect } from "effect";
    import { withActiveCheckout } from "./workspace/allocation.ts";
    import { registerProject } from "./workspace/roots.ts";

    const project = await Effect.runPromise(registerProject(process.argv[1]));
    const lease = JSON.parse(process.argv[2]);

    /** Exit from inside the protected operation so the parent must recover its lock. */
    async function abandonLock() {
      process.exit(79);
    }

    await Effect.runPromise(withActiveCheckout(project, lease, abandonLock));
  `;

  const child = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", worker, root, JSON.stringify(lease)],
    {
      env: {
        HOME: sandbox,
        PATH: process.env.PATH,
      },
      timeout: 30000,
    },
  );

  /** The worker exits with status 79 while holding the checkout lock. */
  function expectWorkerExitStatus(
    observed: ReturnType<typeof spawnSync>["status"],
    diagnostic: string,
    expected: number,
  ) {
    expect(observed, diagnostic).toBe(expected);
  }

  expectWorkerExitStatus(child.status, child.stderr.toString(), 79);
}

it(
  "reconciles an abandoned lease lock only after confirmed worker exit",
  slow,
  /** Retry external lease retirement after confirming worker exit and removing the abandoned lock. */
  async function recoverAbandonedLeaseLock() {
    const { project, request, paths } = await fixture();

    const path = join(sandbox, "external");

    git(root, "worktree", "add", "-q", "--detach", path, "HEAD");

    const input = {
      ...request,
      ownership: "external",
      path,
      dirty: "preserve",
      setup: [],
    };

    const lease = await Effect.runPromise(allocate(project, input, {}));

    const note = join(path, "note");

    writeFileSync(note, "keep");

    crashWithLock(lease);

    const retire = retireExternal(project, lease);

    expectAllocationFailure((await Effect.runPromise(Effect.flip(retire)))._tag, "LeaseConflict");

    const file = leaseReceiptPath(paths.state, path);

    const receipt: unknown = JSON.parse(readFileSync(file, "utf8"));

    expectIntactLeaseReceipt(receipt, [lease.generation, lease.identity, lease.request]);

    expectWriterReceiptLink(
      readFileSync(join(paths.state, "writer-" + lease.identity), "utf8"),
      file,
    );

    rmdirSync(leaseLockPath(file));

    await Effect.runPromise(retire);

    const next = await Effect.runPromise(
      allocate(
        project,
        {
          ...input,
          executionId: "EXEC-two",
        },
        {},
      ),
    );

    await Effect.runPromise(retire);

    await Effect.runPromise(renew(project, next));

    expectPreservedNote(readFileSync(note, "utf8"), "keep");
  },
);

/** The receipt still records the lease generation, identity, and request in order. */
function expectIntactLeaseReceipt(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** The worktree's writer record still points to the lease receipt file. */
function expectWriterReceiptLink(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

it(
  "rejects shared external roots at inspection, allocation and reuse",
  slow,
  /** Reject group-writable external worktree roots during inspection, allocation, and renewal. */
  async function rejectGroupWritableRoots() {
    const { project, request } = await fixture();

    const path = join(sandbox, "external");

    git(root, "worktree", "add", "-q", "--detach", path, "HEAD");

    const input = {
      ...request,
      setup: [],
      ownership: "external",
      path,
    };

    chmodSync(path, 0o775);

    const inspection = inspectExternal(project, path, request.base);

    expectAllocationFailure(
      (await Effect.runPromise(Effect.flip(inspection)))._tag,
      "AllocationFailed",
    );

    expectAllocationFailure(
      (await Effect.runPromise(Effect.flip(allocate(project, input, {}))))._tag,
      "AllocationFailed",
    );

    chmodSync(path, 0o755);

    const lease = await Effect.runPromise(allocate(project, input, {}));

    chmodSync(path, 0o775);

    expectAllocationFailure(
      (await Effect.runPromise(Effect.flip(renew(project, lease))))._tag,
      "AllocationFailed",
    );
  },
);

it(
  "refuses a replacement at an approved external path before reserving it",
  slow,
  /** Reject a replacement worktree before reservation, then allocate it with its inspected identity. */
  async function rejectUnapprovedReplacement() {
    const { project, request } = await fixture();

    const path = join(sandbox, "external");

    /** Create a detached external worktree at the project's current commit. */
    const add = () => git(root, "worktree", "add", "-q", "--detach", path, "HEAD");

    add();

    const original = await Effect.runPromise(inspectExternal(project, path, request.base));

    git(root, "worktree", "move", path, join(sandbox, "moved"));

    add();

    const input = {
      ...request,
      setup: [],
      ownership: "external",
      path,
      expectedIdentity: original.identity,
    };

    const error = await Effect.runPromise(Effect.flip(allocate(project, input, {})));

    expectAllocationFailure(error._tag, "LeaseConflict");

    const replacement = await Effect.runPromise(inspectExternal(project, path, request.base));

    const updated = {
      ...input,
      expectedIdentity: replacement.identity,
    };

    const lease = await Effect.runPromise(allocate(project, updated, {}));

    expectReplacementIdentity(lease.identity, replacement.identity);
  },
);

/** The new lease matches the replacement worktree's inspected identity. */
function expectReplacementIdentity(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

it(
  "isolates concurrent executions and resumes only the failed tree without resetting it",
  slow,

  /** Keep concurrent worktrees separate and resume failed setup without resetting retained files. */
  async function isolateConcurrentExecutions() {
    const { project, request, paths } = await fixture();

    /** Allocate a managed worktree for the specified execution with CI set to true. */
    const start = (executionId: string) =>
      Effect.runPromise(
        allocate(
          project,
          {
            ...request,
            executionId,
          },
          {
            CI: "true",
          },
        ),
      );

    // Exercise the first-use race as well as concurrent Git allocation.
    rmSync(paths.local, {
      recursive: true,
    });

    const [one, two] = await Promise.all([start("EXEC-one"), start("EXEC-two")]);

    expectConcurrentLeases(one, two.generation, two.path);

    writeFileSync(join(one.path, "result"), "one");

    writeFileSync(join(two.path, "result"), "two");

    expectAllocationFailure(
      (
        await Effect.runPromise(
          Effect.flip(
            allocate(project, request, {
              CI: "true",
            }),
          ),
        )
      )._tag,
      "LeaseConflict",
    );

    expectWorktreeOutput(readFileSync(join(one.path, "result"), "utf8"), "one");

    expectWorktreeOutput(readFileSync(join(two.path, "result"), "utf8"), "two");

    const third = {
      ...request,
      executionId: "EXEC-three",
    };

    expectAllocationFailure(
      (await Effect.runPromise(Effect.flip(allocate(project, third, {}))))._tag,
      "SetupUnavailable",
    );

    /** Build the full path for an entry in the worktree directory. */
    function worktreeEntryPath(name: string) {
      return join(paths.worktrees, name);
    }

    /** Return true when the path differs from both active worktree paths. */
    function matchesNeitherLeasedPath(path: string) {
      return path !== one.path && path !== two.path;
    }

    /** Find the first worktree path that matches neither successful allocation. */
    function findRetainedWorktree() {
      return readdirSync(paths.worktrees).map(worktreeEntryPath).find(matchesNeitherLeasedPath);
    }

    const retained = findRetainedWorktree();

    expectFailedTreeRetained(retained, true);

    writeFileSync(join(retained, "result"), "retained");

    expectRetainedWorktreeReused((await start("EXEC-three")).path, retained);

    expectWorktreeOutput(readFileSync(join(retained, "result"), "utf8"), "retained");

    expectWorkspaceStatus(git(root, "status", "--porcelain"), "");

    /** A failed setup must leave a nonempty worktree path available for recovery. */
    function expectFailedTreeRetained(
      observed: ReturnType<typeof findRetainedWorktree>,
      expected: true,
    ): asserts observed is string {
      if (Boolean(observed) !== expected) {
        throw Error("Missing failed tree");
      }
    }

    /** Independent writers need distinct generations and worktrees. */
    function expectConcurrentLeases(
      observed: typeof one,
      expectedGeneration: string,
      expectedPath: string,
    ) {
      expect(observed.generation).not.toBe(expectedGeneration);
      expect(observed.path).not.toBe(expectedPath);
    }
  },
);

/**
 * Check that worktree output still belongs to the correct execution.
 * @param observed - Contents of the worktree result file.
 * @param expected - Output written by that execution.
 * @returns Nothing; a mismatch fails the test.
 */
function expectWorktreeOutput(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** Retrying the third execution reuses the worktree retained after setup failed. */
function expectRetainedWorktreeReused(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

it(
  "blocks a second writer after a worktree move",
  slow,
  /** Block a second writer at the new path until the original lease ends. */
  async function blockSecondWriterAfterMove() {
    const { project, request } = await fixture();

    const path = join(sandbox, "original");

    const moved = join(sandbox, "moved");

    git(root, "worktree", "add", "-q", "--detach", path, "HEAD");

    const input = {
      ...request,
      ownership: "external",
      path,
      setup: [],
    };

    const first = await Effect.runPromise(allocate(project, input, {}));

    git(root, "worktree", "move", path, moved);

    const second = {
      ...input,
      path: moved,
      executionId: "EXEC-two",
    };

    expectAllocationFailure(
      (await Effect.runPromise(Effect.flip(allocate(project, second, {}))))._tag,
      "LeaseConflict",
    );

    await Effect.runPromise(release(project, first));

    const reassigned = await Effect.runPromise(allocate(project, second, {}));

    expectReassignedLease(reassigned, moved, first.generation);

    /** Taking over a moved checkout requires a fresh lease generation. */
    function expectReassignedLease(
      observed: typeof reassigned,
      expectedPath: string,
      expectedPriorGeneration: string,
    ) {
      expect(observed.path).toBe(expectedPath);
      expect(observed.generation).not.toBe(expectedPriorGeneration);
    }
  },
);

it(
  "refuses a replacement checkout during setup recovery",
  slow,
  /** Reject setup recovery when a different checkout occupies the original path. */
  async function rejectReplacementDuringRecovery() {
    const { project, request } = await fixture();

    const path = join(sandbox, "original");

    git(root, "worktree", "add", "-q", "--detach", path, "HEAD");

    const input = {
      ...request,
      ownership: "external",
      path,
    };

    expectAllocationFailure(
      (await Effect.runPromise(Effect.flip(allocate(project, input, {}))))._tag,
      "SetupUnavailable",
    );

    git(root, "worktree", "move", path, join(sandbox, "moved"));

    git(root, "worktree", "add", "-q", "--detach", path, "HEAD");

    expectAllocationFailure(
      (
        await Effect.runPromise(
          Effect.flip(
            allocate(project, input, {
              CI: "true",
            }),
          ),
        )
      )._tag,
      "LeaseConflict",
    );
  },
);

it(
  "renews after a legitimate commit without changing the original base",
  slow,
  /** Renew the lease after a new commit without changing its original base. */
  async function renewAfterCommit() {
    const { project, request } = await fixture();

    const lease = await Effect.runPromise(
      allocate(project, request, {
        CI: "true",
      }),
    );

    git(
      lease.path,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "next",
      "--allow-empty",
    );

    const next = await Effect.runPromise(renew(project, lease));

    expectOriginalBasePreserved(next.request.base, request.base);

    expectHeadDiffersFromBase(git(next.path, "rev-parse", "HEAD"), request.base);
  },
);

/** The renewed lease request still specifies the original base commit. */
function expectOriginalBasePreserved(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** The renewed worktree's HEAD differs from the original base commit. */
function expectHeadDiffersFromBase(observed: string, expected: string) {
  expect(observed).not.toBe(expected);
}

/** Enroll one unit of the same attempt under the supplied key. */
function unit(key: string, kind: WorkUnit["kind"], needs: WorkUnit["needs"] = "outcome"): WorkUnit {
  return {
    operationId: S.decodeUnknownSync(OperationId)("OP-1"),
    attemptId: S.decodeUnknownSync(AttemptId)("ATTEMPT-1"),
    key,
    kind,
    needs,
  };
}

/** Report a unit which has, unless stated otherwise, succeeded and exited. */
function seen(key: string, overrides: Partial<WorkObservation> = {}): WorkObservation {
  return {
    key,
    outcome: "succeeded",
    process: "exited",
    ...overrides,
  };
}

/** Gather the units and reports of an attempt that nobody cancelled. */
function workRecord(
  units: readonly WorkUnit[],
  observations: readonly WorkObservation[],
): WorkRecord {
  return {
    units,
    observations,
    cancelled: false,
  };
}

/** Record the intent to cancel the same attempt. */
function cancelling(work: WorkRecord): WorkRecord {
  return {
    ...work,
    cancelled: true,
  };
}

/** Add a later report to the same record. */
function withReport(work: WorkRecord, report: WorkObservation): WorkRecord {
  return {
    ...work,
    observations: [...work.observations, report],
  };
}

/** Account for one execution with the real decision on each of its recorded attempts. */
function accountOf(
  executionId: AccountedWork["executionId"],
  ...records: readonly WorkRecord[]
): AccountedWork {
  return {
    executionId,
    attempts: records.map(decideWork),
  };
}

/** Account for the execution of the lease each time a release asks. */
function accountFor(lease: Lease, work: WorkRecord) {
  return Effect.sync(
    /** Decide what the recorded facts allow. */
    function decideFromRecord() {
      return accountOf(lease.request.executionId, work);
    },
  );
}

/** Decide like `accountFor` and count how often a release asks. */
function countedAccount(lease: Lease, work: WorkRecord) {
  const runs = {
    count: 0,
  };

  const account = Effect.sync(
    /** Count this request and decide what the recorded facts allow. */
    function countAndDecide() {
      runs.count += 1;

      return accountOf(lease.request.executionId, work);
    },
  );

  return {
    account,
    runs,
  };
}

const turnUnit = unit("turn", "turn");

const completedWork = workRecord([turnUnit], [seen("turn")]);

/** Allocate a managed checkout for the first execution. */
async function managedCheckout() {
  const { project, paths, request } = await fixture();

  const input = {
    ...request,
    setup: [],
  };

  const lease = await Effect.runPromise(allocate(project, input, {}));

  return {
    project,
    paths,
    request,
    lease,
  };
}

/** What a test needs from a managed checkout. */
type ManagedCheckout = Awaited<ReturnType<typeof managedCheckout>>;

/** Allocate an external checkout of the same project for an execution of its own. */
async function externalCheckout({ project, request }: ManagedCheckout) {
  const path = join(sandbox, "external");

  git(root, "worktree", "add", "-q", "--detach", path, "HEAD");

  const input = {
    ...request,
    executionId: "EXEC-external",
    ownership: "external",
    path,
    dirty: "preserve",
    setup: [],
  };

  const lease = await Effect.runPromise(allocate(project, input, {}));

  return {
    input,
    lease,
  };
}

/** Put a synthetic file into a checkout and return its path. */
function leaveNote(checkout: string) {
  const note = join(checkout, "note");

  writeFileSync(note, "synthetic work");

  return note;
}

/** Stand for a checkout operation that only proves that it ran. */
async function reachCheckout() {
  return "reached";
}

/** Describe a failure that names its own category. */
type TaggedFailure = {
  /** Name the category. */
  readonly _tag: string;
};

/** Name the refusal of an operation, or say that it was admitted. */
function outcomeOf<Value, Failure extends TaggedFailure, Services>(
  operation: Effect.Effect<Value, Failure, Services>,
) {
  /** Report an operation that was let through. */
  function admitted() {
    return "admitted";
  }

  /** Report the tag of the refusal. */
  function refusalTag(failure: Failure) {
    return failure._tag;
  }

  return Effect.match(operation, {
    onSuccess: admitted,
    onFailure: refusalTag,
  });
}

/** A checkout operation ran under the access that the lease allows. */
function expectReached(observed: string) {
  expect(observed).toBe("reached");
}

/** No lock directory remains beside the lease receipt of the checkout. */
function expectLockRemoved({ paths, lease }: ManagedCheckout) {
  expect(existsSync(leaseLockPath(leaseReceiptPath(paths.state, lease.path)))).toBe(false);
}

/** The record used by a release test ends in an advance with the named result. */
function expectAdvance(observed: WorkDecision, result: string) {
  expect(observed).toHaveProperty("decision", "advance");
  expect(observed).toHaveProperty("result", result);
}

/** A release asked for the account exactly this often. */
function expectAccountRuns(observed: number, expected: number) {
  expect(observed).toBe(expected);
}

/** One record with nothing outstanding and the result that it advances with. */
type SettledCase = {
  /** Name the result of the attempt for the test title. */
  readonly result: string;

  /** The facts from which the account decides. */
  readonly work: WorkRecord;
};

const settledWork: readonly SettledCase[] = [
  {
    result: "completed",
    work: completedWork,
  },
  {
    result: "failed",
    work: workRecord(
      [turnUnit],
      [
        seen("turn", {
          outcome: "failed",
        }),
      ],
    ),
  },
  {
    result: "cancelled",
    work: cancelling(completedWork),
  },
];

it.each(settledWork)(
  "releases a managed checkout once after a $result advance and keeps its files",
  releaseSettledCheckout,
  slow.timeout,
);

/** Release the lease, read the released checkout and refuse to release the same lease again. */
async function releaseSettledCheckout({ result, work }: SettledCase) {
  expectAdvance(decideWork(work), result);

  const { project, lease } = await managedCheckout();

  const note = leaveNote(lease.path);

  const { account, runs } = countedAccount(lease, work);

  await Effect.runPromise(releaseAccounted(project, lease, account));

  expectPreservedNote(readFileSync(note, "utf8"), "synthetic work");

  expectReached(await Effect.runPromise(withReleasedCheckout(project, lease, reachCheckout)));

  const again = await Effect.runPromise(Effect.flip(releaseAccounted(project, lease, account)));

  expectAllocationFailure(again._tag, "LeaseConflict");

  expectAccountRuns(runs.count, 1);
}

it(
  "releases an external checkout once so that another execution can take its path",
  slow,
  /** Hold the path until the accounted release, then give it to another execution. */
  async function releaseExternalCheckout() {
    const managed = await managedCheckout();

    const { project } = managed;

    const { input, lease } = await externalCheckout(managed);

    const note = leaveNote(lease.path);

    const competitor = allocate(
      project,
      {
        ...input,
        executionId: "EXEC-two",
      },
      {},
    );

    expectAllocationFailure(
      (await Effect.runPromise(Effect.flip(competitor)))._tag,
      "LeaseConflict",
    );

    const { account, runs } = countedAccount(lease, completedWork);

    await Effect.runPromise(releaseAccounted(project, lease, account));

    const again = await Effect.runPromise(Effect.flip(releaseAccounted(project, lease, account)));

    expectAllocationFailure(again._tag, "LeaseConflict");

    expectAccountRuns(runs.count, 1);

    const next = await Effect.runPromise(competitor);

    expectTakenPath(next.path, lease.path);

    expectPreservedNote(readFileSync(note, "utf8"), "synthetic work");
  },
);

/** Another execution holds the path that was released. */
function expectTakenPath(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** Write out the refusal of a release while the named units are unfinished. */
function waiting(...keys: readonly string[]): WriterOutstanding["decision"] {
  return {
    decision: "wait",
    keys,
  };
}

/** Write out the refusal of a release while one unit is uncertain. */
function blocked(
  key: string,
  reason: BlockReason,
  next: NextAction,
): WriterOutstanding["decision"] {
  return {
    decision: "block",
    key,
    reason,
    next,
  };
}

/** One record that still holds the checkout, and the same record once nothing holds it. */
type UnaccountedCase = {
  /** Name what is unaccounted for, as the end of the test title. */
  readonly situation: string;

  /** The record while a writer may remain. */
  readonly open: WorkRecord;

  /** The same record with the missing end added. */
  readonly settled: WorkRecord;

  /** The decision that the refusal carries. */
  readonly decision: WriterOutstanding["decision"];
};

const runningChild = workRecord(
  [turnUnit, unit("child", "child")],
  [
    seen("turn"),
    seen("child", {
      outcome: "pending",
      process: "running",
    }),
  ],
);

const failedCheckRunning = workRecord(
  [unit("worker", "worker", "check")],
  [
    seen("worker", {
      check: "failed",
      process: "running",
    }),
  ],
);

const unprovenStop = workRecord(
  [unit("worker", "worker")],
  [
    seen("worker", {
      process: "unverifiable",
    }),
  ],
);

const unknownRelease = workRecord(
  [unit("worker", "worker")],
  [
    seen("worker", {
      release: "unknown",
    }),
  ],
);

const unknownOutcome = workRecord(
  [unit("worker", "worker")],
  [
    seen("worker", {
      outcome: "unknown",
    }),
  ],
);

const unreported = workRecord([turnUnit], []);

const cancelledWithCommand = cancelling(
  workRecord(
    [turnUnit, unit("child", "child"), unit("command", "command")],
    [
      seen("turn", {
        outcome: "cancelled",
      }),
      seen("child"),
      seen("command", {
        outcome: "pending",
        process: "running",
      }),
    ],
  ),
);

const unaccountedWork: readonly UnaccountedCase[] = [
  {
    situation: "a child runs after its parent ended",
    open: runningChild,
    settled: withReport(runningChild, seen("child")),
    decision: waiting("child"),
  },
  {
    situation: "a worker process runs after its task succeeded with a failed check",
    open: failedCheckRunning,
    settled: withReport(
      failedCheckRunning,
      seen("worker", {
        check: "failed",
      }),
    ),
    decision: waiting("worker"),
  },
  {
    situation: "the stop of a worker is unproven",
    open: unprovenStop,
    settled: withReport(unprovenStop, seen("worker")),
    decision: blocked("worker", "exit-unproven", "confirm-exit"),
  },
  {
    situation: "the release of an ended worker is unknown",
    open: unknownRelease,
    settled: withReport(
      unknownRelease,
      seen("worker", {
        release: "released",
      }),
    ),
    decision: blocked("worker", "release-unknown", "confirm-release"),
  },
  {
    situation: "the outcome of an ended worker is unknown",
    open: unknownOutcome,
    settled: withReport(unknownOutcome, seen("worker")),
    decision: blocked("worker", "outcome-unknown", "reattach"),
  },
  {
    situation: "a unit has no report",
    open: unreported,
    settled: withReport(unreported, seen("turn")),
    decision: blocked("turn", "missing", "reattach"),
  },
  {
    situation: "a command of a cancelled attempt runs after its child succeeded late",
    open: cancelledWithCommand,
    settled: withReport(
      cancelledWithCommand,
      seen("command", {
        outcome: "cancelled",
      }),
    ),
    decision: waiting("command"),
  },
  {
    situation: "no unit is enrolled",
    open: workRecord([], []),
    settled: completedWork,
    decision: waiting(),
  },
];

/** A release is refused with the unchanged decision of the account. */
function expectOutstanding(observed: TaggedFailure, decision: WriterOutstanding["decision"]) {
  expect(observed).toHaveProperty("_tag", "WriterOutstanding");
  expect(observed).toHaveProperty("decision", decision);
}

it.each(unaccountedWork)(
  "keeps both kinds of lease while $situation",
  keepUnaccountedCheckouts,
  slow.timeout,
);

/**
 * Refuse to release a managed and an external checkout, then release both once the end is added.
 * The managed one shows the access that a lease allows; only the external one can be taken over.
 * Each is released only once, and no file or registration of Git is lost on the way.
 */
async function keepUnaccountedCheckouts({ open, settled, decision }: UnaccountedCase) {
  const managed = await managedCheckout();

  const { project, lease } = managed;

  const external = await externalCheckout(managed);

  const note = leaveNote(lease.path);

  const externalNote = leaveNote(external.lease.path);

  // The note of the user comes after the allocation, which refuses a dirty main checkout.
  const userNote = leaveNote(root);

  const registration = git(root, "worktree", "list", "--porcelain");

  const competitor = allocate(
    project,
    {
      ...external.input,
      executionId: "EXEC-two",
    },
    {},
  );

  const refused = await Effect.runPromise(
    Effect.flip(releaseAccounted(project, lease, accountFor(lease, open))),
  );

  const externalRefused = await Effect.runPromise(
    Effect.flip(releaseAccounted(project, external.lease, accountFor(external.lease, open))),
  );

  expectOutstanding(refused, decision);

  expectOutstanding(externalRefused, decision);

  expectReached(await Effect.runPromise(withActiveCheckout(project, lease, reachCheckout)));

  expectAllocationFailure((await Effect.runPromise(Effect.flip(competitor)))._tag, "LeaseConflict");

  const early = withReleasedCheckout(project, lease, reachCheckout);

  expectAllocationFailure((await Effect.runPromise(Effect.flip(early)))._tag, "LeaseConflict");

  expectPreservedNote(readFileSync(note, "utf8"), "synthetic work");

  expectPreservedNote(readFileSync(externalNote, "utf8"), "synthetic work");

  await Effect.runPromise(releaseAccounted(project, lease, accountFor(lease, settled)));

  await Effect.runPromise(
    releaseAccounted(project, external.lease, accountFor(external.lease, settled)),
  );

  expectReached(await Effect.runPromise(early));

  const again = releaseAccounted(project, lease, accountFor(lease, settled));

  const externalAgain = releaseAccounted(
    project,
    external.lease,
    accountFor(external.lease, settled),
  );

  expectAllocationFailure(await Effect.runPromise(outcomeOf(again)), "LeaseConflict");

  expectAllocationFailure(await Effect.runPromise(outcomeOf(externalAgain)), "LeaseConflict");

  const next = await Effect.runPromise(competitor);

  expectTakenPath(next.path, external.lease.path);

  expectPreservedNote(readFileSync(note, "utf8"), "synthetic work");

  expectPreservedNote(readFileSync(externalNote, "utf8"), "synthetic work");

  expectPreservedNote(readFileSync(userNote, "utf8"), "synthetic work");

  expectUnchangedWorktreeList(git(root, "worktree", "list", "--porcelain"), registration);
}

/** Every attempt to change the lease while the account ran was refused. */
function expectRefusals(observed: readonly string[], expected: readonly string[]) {
  expect(observed).toEqual(expected);
}

it(
  "holds the lease lock while the account runs and removes it afterwards",
  slow,
  /** Try to change the lease from inside the account, then again after the release returned. */
  async function lockLeaseDuringAccount() {
    const checkout = await managedCheckout();

    const { project, lease } = checkout;

    const refusals: string[] = [];

    const account = Effect.gen(
      /** Note what happens to each competing change, then leave a unit unaccounted for. */
      function* competeForLease() {
        refusals.push(yield* outcomeOf(renew(project, lease)));

        refusals.push(yield* outcomeOf(release(project, lease)));

        refusals.push(yield* outcomeOf(Effect.scoped(holdForSubmission(project, lease, 1))));

        return accountOf(lease.request.executionId, unreported);
      },
    );

    const refused = await Effect.runPromise(Effect.flip(releaseAccounted(project, lease, account)));

    expectRefusals(refusals, ["LeaseConflict", "LeaseConflict", "LeaseConflict"]);

    expectAllocationFailure(refused._tag, "WriterOutstanding");

    expectLockRemoved(checkout);

    await Effect.runPromise(Effect.scoped(holdForSubmission(project, lease, 1)));

    const next = await Effect.runPromise(renew(project, lease));

    await Effect.runPromise(release(project, next));
  },
);

/** Say that the host of the native work could not be observed. */
class HostUnreachable extends Data.TaggedError("HostUnreachable") {}

/** The release fails with the very failure of the account. */
function expectAccountFailure(observed: unknown, expected: HostUnreachable) {
  expect(observed).toBe(expected);
}

/** The lease is unlocked and active, and a settled account still releases it. */
async function expectLeaseKept(checkout: ManagedCheckout) {
  const { project, lease } = checkout;

  expectLockRemoved(checkout);

  expectReached(await Effect.runPromise(withActiveCheckout(project, lease, reachCheckout)));

  await Effect.runPromise(releaseAccounted(project, lease, accountFor(lease, completedWork)));

  expectReached(await Effect.runPromise(withReleasedCheckout(project, lease, reachCheckout)));
}

it(
  "keeps the lease and passes on the failure of the account unchanged",
  slow,
  /** Fail the account with a failure of its own and go on using the lease. */
  async function keepLeaseAfterFailedAccount() {
    const checkout = await managedCheckout();

    const failure = new HostUnreachable();

    const refused = await Effect.runPromise(
      Effect.flip(releaseAccounted(checkout.project, checkout.lease, Effect.fail(failure))),
    );

    expectAccountFailure(refused, failure);

    await expectLeaseKept(checkout);
  },
);

/** The release ended because it was interrupted, not with a result or a failure. */
function expectInterrupted(observed: Exit.Exit<unknown, unknown>) {
  expect(Exit.isFailure(observed) && Cause.hasInterruptsOnly(observed.cause)).toBe(true);
}

/** Start a release whose account never answers and interrupt it once the account has started. */
function interruptDuringAccount({ project, lease }: ManagedCheckout) {
  return Effect.gen(
    /** Wait for the account to start, interrupt the release and return how it ended. */
    function* interruptWaitingRelease() {
      const started = yield* Deferred.make<void>();

      const account = Effect.andThen(Deferred.succeed(started, undefined), Effect.never);

      const fiber = yield* Effect.forkChild(releaseAccounted(project, lease, account));

      // A release that never asks for the account ends by itself, so this wait cannot hang.
      yield* Effect.raceFirst(Deferred.await(started), Fiber.await(fiber));

      yield* Fiber.interrupt(fiber);

      return yield* Fiber.await(fiber);
    },
  );
}

it(
  "keeps the lease when interrupted while the account runs",
  slow,
  /** Interrupt a release that waits for its account and go on using the lease. */
  async function keepLeaseAfterInterruption() {
    const checkout = await managedCheckout();

    expectInterrupted(await Effect.runPromise(interruptDuringAccount(checkout)));

    await expectLeaseKept(checkout);
  },
);

it(
  "refuses a lease of an earlier generation before it asks for the account",
  slow,
  /** Present the lease from before a renewal, then release with the present one. */
  async function refuseEarlierGeneration() {
    const { project, lease } = await managedCheckout();

    const next = await Effect.runPromise(renew(project, lease));

    const { account, runs } = countedAccount(lease, completedWork);

    const stale = releaseAccounted(project, lease, account);

    expectAllocationFailure((await Effect.runPromise(Effect.flip(stale)))._tag, "LeaseConflict");

    expectAccountRuns(runs.count, 0);

    await Effect.runPromise(releaseAccounted(project, next, account));

    expectAccountRuns(runs.count, 1);
  },
);

const otherExecution = S.decodeUnknownSync(ExecutionId)("EXEC-other");

/** One record that the account of another execution decides from. */
type ForeignCase = {
  /** Name the state of the foreign work, as the end of the test title. */
  readonly situation: string;

  /** The facts from which the other execution decides. */
  readonly work: WorkRecord;
};

const foreignWork: readonly ForeignCase[] = [
  {
    situation: "is complete",
    work: completedWork,
  },
  {
    situation: "still runs",
    work: runningChild,
  },
];

it.each(foreignWork)(
  "refuses the account of another execution whose work $situation",
  refuseForeignAccount,
  slow.timeout,
);

/** Present an account of another execution and go on using the lease. */
async function refuseForeignAccount({ work }: ForeignCase) {
  const checkout = await managedCheckout();

  const account = Effect.succeed(accountOf(otherExecution, work));

  const refused = await Effect.runPromise(
    Effect.flip(releaseAccounted(checkout.project, checkout.lease, account)),
  );

  expectAllocationFailure(refused._tag, "LeaseConflict");

  await expectLeaseKept(checkout);
}

/** The attempts of one execution which do not release its lease. */
type AttemptsCase = {
  /** Name the attempts, as the end of the test title. */
  readonly situation: string;

  /** The record of each attempt, in the order of the account. */
  readonly records: readonly WorkRecord[];

  /** The decision that the refusal carries. */
  readonly decision: WriterOutstanding["decision"];
};

const unreleasedAttempts: readonly AttemptsCase[] = [
  {
    situation: "there is no attempt",
    records: [],
    decision: waiting(),
  },
  {
    situation: "the second attempt still runs",
    records: [completedWork, runningChild],
    decision: waiting("child"),
  },
  {
    situation: "the first attempt still runs",
    records: [runningChild, completedWork],
    decision: waiting("child"),
  },
  {
    situation: "a running attempt comes before a blocked one",
    records: [runningChild, unprovenStop],
    decision: waiting("child"),
  },
  {
    situation: "a blocked attempt comes before a running one",
    records: [unprovenStop, runningChild],
    decision: blocked("worker", "exit-unproven", "confirm-exit"),
  },
];

it.each(unreleasedAttempts)(
  "keeps the lease when $situation",
  keepLeaseOfUnfinishedAttempts,
  slow.timeout,
);

/** Refuse the release with the first decision that holds the lease, then go on using it. */
async function keepLeaseOfUnfinishedAttempts({ records, decision }: AttemptsCase) {
  const checkout = await managedCheckout();

  const account = Effect.succeed(accountOf(checkout.lease.request.executionId, ...records));

  const refused = await Effect.runPromise(
    Effect.flip(releaseAccounted(checkout.project, checkout.lease, account)),
  );

  expectOutstanding(refused, decision);

  await expectLeaseKept(checkout);
}

it(
  "releases the lease when every attempt advances",
  slow,
  /** Account for two completed attempts of the same execution. */
  async function releaseAfterEveryAttempt() {
    const { project, lease } = await managedCheckout();

    const account = Effect.succeed(
      accountOf(lease.request.executionId, completedWork, completedWork),
    );

    await Effect.runPromise(releaseAccounted(project, lease, account));

    expectReached(await Effect.runPromise(withReleasedCheckout(project, lease, reachCheckout)));
  },
);

/** One place from which a repository takes the hooks that Git runs. */
type HookCase = {
  /** Name where the hook comes from, as the end of the test title. */
  readonly source: string;

  /** Prepare the hooks directory and return its path. */
  readonly prepare: () => string;
};

/** Use the hooks directory inside the Git directory of the repository. */
function repositoryHooks() {
  const hooks = join(root, ".git", "hooks");

  mkdirSync(hooks, {
    recursive: true,
  });

  return hooks;
}

/** Point the configuration of the repository at a hooks directory of its own. */
function configuredHooks() {
  const hooks = join(sandbox, "hooks");

  mkdirSync(hooks);

  git(root, "config", "core.hooksPath", hooks);

  return hooks;
}

/** Install a checkout hook and return the marker that it writes outside every checkout. */
function installCheckoutHook(hooks: string) {
  const marker = join(sandbox, "hook-ran");

  writeFileSync(join(hooks, "post-checkout"), `#!/bin/sh\n: > '${marker}'\n`, {
    mode: 0o700,
  });

  return marker;
}

/** The marker of the hook exists exactly if Git ran the hook. */
function expectHookRun(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

const hookSources: readonly HookCase[] = [
  {
    source: "the Git directory",
    prepare: repositoryHooks,
  },
  {
    source: "core.hooksPath",
    prepare: configuredHooks,
  },
];

it.each(hookSources)(
  "runs no checkout hook from $source while it allocates",
  allocateWithoutHook,
  slow.timeout,
);

/** Allocate beside an installed hook, then show that a plain Git checkout runs it. */
async function allocateWithoutHook({ prepare }: HookCase) {
  const { project, request } = await fixture();

  const marker = installCheckoutHook(prepare());

  const input = {
    ...request,
    setup: [],
  };

  await Effect.runPromise(allocate(project, input, {}));

  expectHookRun(existsSync(marker), false);

  git(root, "worktree", "add", "-q", "--detach", join(sandbox, "plain"), "HEAD");

  expectHookRun(existsSync(marker), true);
}

/** The places that a change of the checkout tree involves. */
type Trees = {
  /** The path that the lease names. */
  readonly path: string;

  /** Where Git moves the original tree. */
  readonly moved: string;

  /** Where a replacement goes when the original returns. */
  readonly aside: string;
};

/** One way in which the path of a lease stops holding its checkout. */
type TreeChange = {
  /** Name the state of the checkout, as the end of the test title. */
  readonly situation: string;

  /** Change the tree at the path of the lease. */
  readonly change: (trees: Trees) => void;

  /** Bring the original tree back to the path of the lease. */
  readonly restore: (trees: Trees) => void;

  /** The refusal of every operation that reads the checkout at the path of the lease. */
  readonly refusal:
    /** The path holds no checkout that can be verified. */
    | "AllocationFailed"
    /** The path holds a checkout with another identity. */
    | "LeaseConflict";
};

/** Move the original tree to another path. */
function moveTree({ path, moved }: Trees) {
  git(root, "worktree", "move", path, moved);
}

/** Move the original tree back to its path. */
function returnTree({ path, moved }: Trees) {
  git(root, "worktree", "move", moved, path);
}

/** Let another linked worktree with a note of its own take the path. */
function replaceTree(trees: Trees) {
  moveTree(trees);

  git(root, "worktree", "add", "-q", "--detach", trees.path, "HEAD");

  writeFileSync(join(trees.path, "note"), "replacement work");
}

/** Move the replacement aside and return the original tree. */
function removeReplacement(trees: Trees) {
  git(root, "worktree", "move", trees.path, trees.aside);

  returnTree(trees);
}

/** Leave a symbolic link to the moved tree at the path. */
function relinkTree(trees: Trees) {
  moveTree(trees);

  symlinkSync(trees.moved, trees.path);
}

/** Remove the symbolic link and return the original tree. */
function unlinkTree(trees: Trees) {
  unlinkSync(trees.path);

  returnTree(trees);
}

const treeChanges: readonly TreeChange[] = [
  {
    situation: "moved away",
    change: moveTree,
    restore: returnTree,
    refusal: "AllocationFailed",
  },
  {
    situation: "replaced by another worktree",
    change: replaceTree,
    restore: removeReplacement,
    refusal: "LeaseConflict",
  },
  {
    situation: "relinked to the moved tree",
    change: relinkTree,
    restore: unlinkTree,
    refusal: "AllocationFailed",
  },
];

/** The input of the checkpoint that is taken before a change of the tree. */
const beforeChange = {
  nextStage: "review",
  approved: ["note"],
  artifacts: [],
};

/** Another input for the same content, so that an admitted checkpoint would add an archive. */
const duringChange = {
  ...beforeChange,
  nextStage: "resume",
};

/** Take a checkpoint of an external checkout with a note, then change its tree. */
async function changedCheckout({ change }: TreeChange) {
  const managed = await managedCheckout();

  const { project, paths } = managed;

  const { input, lease } = await externalCheckout(managed);

  leaveNote(lease.path);

  const candidate = await Effect.runPromise(checkpoint(project, lease, beforeChange));

  const trees = {
    path: lease.path,
    moved: join(sandbox, "moved"),
    aside: join(sandbox, "aside"),
  };

  change(trees);

  return {
    project,
    paths,
    input,
    lease,
    candidate,
    trees,
  };
}

/** Read every file of a flat checkout tree, or say that there is none at the path. */
function contentsOf(tree: string) {
  if (!existsSync(tree)) {
    return "absent";
  }

  /** Pair the name of a file with its text. */
  function fileText(name: string) {
    return [name, readFileSync(join(tree, name), "utf8")];
  }

  return readdirSync(tree).sort().map(fileText);
}

/** Tell whether a state file is a checkpoint archive. */
function isArchive(name: string) {
  return name.startsWith("checkpoint-");
}

/** Read both places of the checkout and the names of the checkpoint archives. */
function observeTrees({ path, moved }: Trees, state: string) {
  return {
    path: contentsOf(path),
    moved: contentsOf(moved),
    archives: readdirSync(state).filter(isArchive).sort(),
  };
}

/** A changed tree refuses the lease and admits no second execution at either place. */
function expectTreeRefusals(observed: object, expected: object) {
  expect(observed).toEqual(expected);
}

/** The refused operations changed no file and added no archive. */
function expectUntouchedTrees(observed: object, expected: object) {
  expect(observed).toEqual(expected);
}

/** The restored tree gives the checkpoint ID that it gave before the change. */
function expectSameCandidate(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

it.each(treeChanges)(
  "writes nothing while the checkout is $situation and resumes the same lease afterwards",
  resumeRestoredTree,
  slow.timeout,
);

/** Refuse the lease while the tree is changed, then use it again once the tree is back. */
async function resumeRestoredTree(treeChange: TreeChange) {
  const { project, paths, input, lease, candidate, trees } = await changedCheckout(treeChange);

  const second = {
    ...input,
    executionId: "EXEC-two",
  };

  const competitor = allocate(project, second, {});

  const follower = allocate(
    project,
    {
      ...second,
      path: trees.moved,
    },
    {},
  );

  const changed = observeTrees(trees, paths.state);

  const refused = {
    active: await Effect.runPromise(outcomeOf(withActiveCheckout(project, lease, reachCheckout))),
    renew: await Effect.runPromise(outcomeOf(renew(project, lease))),
    checkpoint: await Effect.runPromise(outcomeOf(checkpoint(project, lease, duringChange))),
    competitor: await Effect.runPromise(outcomeOf(competitor)),
    follower: await Effect.runPromise(outcomeOf(follower)),
  };

  expectTreeRefusals(refused, {
    active: treeChange.refusal,
    renew: treeChange.refusal,
    checkpoint: treeChange.refusal,
    competitor: treeChange.refusal,
    follower: "LeaseConflict",
  });

  expectUntouchedTrees(observeTrees(trees, paths.state), changed);

  treeChange.restore(trees);

  expectReached(await Effect.runPromise(withActiveCheckout(project, lease, reachCheckout)));

  expectSameCandidate(await Effect.runPromise(checkpoint(project, lease, beforeChange)), candidate);

  expectAllocationFailure(
    await Effect.runPromise(outcomeOf(checkpoint(project, lease, duringChange))),
    "admitted",
  );

  const next = await Effect.runPromise(renew(project, lease));

  await Effect.runPromise(release(project, next));

  expectAllocationFailure(await Effect.runPromise(outcomeOf(competitor)), "admitted");
}
