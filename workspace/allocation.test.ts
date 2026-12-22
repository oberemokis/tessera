import { spawnSync } from "node:child_process";
import { fixtureGit } from "./git-fixture.ts";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, expect, it } from "vitest";
import { registerProject, provision } from "./roots.ts";
import {
  allocate,
  inspectExternal,
  leaseLockPath,
  leaseReceiptPath,
  release,
  renew,
  retireExternal,
  type Lease,
} from "./allocation.ts";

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
