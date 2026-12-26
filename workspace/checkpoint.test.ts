import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Effect } from "effect";
import { beforeEach, afterEach, expect, it } from "vitest";
import { allocate, release, renew } from "./allocation.ts";
import { registerProject } from "./roots.ts";
import { git } from "./git-root.ts";
import { checkpoint, compareCandidate, restore, dispose, whileCandidate } from "./checkpoint.ts";

let root: string;
let parent: string;

beforeEach(
  /** Create a temporary Git repository with committed source and ignore rules. */
  async function createCheckpointRepository() {
    parent = realpathSync(mkdtempSync(join(tmpdir(), "checkpoint-")));

    root = join(parent, "project");

    await git(parent, "init", "-q", root);

    writeFileSync(join(root, ".gitignore"), "/.tessera/local/\nignored\n");

    writeFileSync(join(root, "source"), "base");

    await git(root, "add", "source", ".gitignore");

    await git(
      root,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );
  },
);

afterEach(
  /** Remove the entire temporary workspace after each checkpoint test. */
  function removeCheckpointWorkspace() {
    return rmSync(parent, {
      recursive: true,
      force: true,
    });
  },
);

/** Pin the caller's worktree so checkpoint cleanup cannot take ownership. */
function suppliedWorktree(path: string) {
  return {
    ownership: "external",
    path,
  };
}

/** Let the allocator choose and manage the checkout location. */
function allocatedWorktree() {
  return {
    ownership: "managed",
  };
}

/** Pin the repository revision before preparing either kind of checkout. */
async function checkoutBase() {
  const project = await Effect.runPromise(registerProject(root));

  const base = (await git(root, "rev-parse", "HEAD")).trim();

  return {
    project,
    base,
  };
}

/** Lease the selected checkout at the pinned revision. */
async function leaseCheckout(
  { project, base }: Awaited<ReturnType<typeof checkoutBase>>,
  owner:
    /** A project-local worktree owned by the allocator. */
    | ReturnType<typeof allocatedWorktree>
    /** A caller-owned path that must survive disposal. */
    | ReturnType<typeof suppliedWorktree>,
) {
  const request = {
    taskId: "TASK-a",
    executionId: "EXEC-one",
    base,
    dirty: "reject",
    setup: [],
    ...owner,
  };

  const lease = await Effect.runPromise(allocate(project, request, {}));

  return {
    project,
    lease,
  };
}

/** Let allocation create the managed checkout. */
async function managedFixture() {
  const checkout = await checkoutBase();

  return leaseCheckout(checkout, allocatedWorktree());
}

/** Give allocation an existing detached checkout that the caller owns. */
async function externalFixture() {
  const checkout = await checkoutBase();

  const path = join(parent, "external");

  await git(root, "worktree", "add", "--detach", path, checkout.base);

  return leaseCheckout(checkout, suppliedWorktree(path));
}

const slow = {
  timeout: 60000,
};

const inputs = {
  nextStage: "review",
  approved: ["new"],
  artifacts: ["a".repeat(64)],
};

const done = {
  session: "stopped",
  retentionExpired: true,
  blocked: false,
  action: "cleanup",
} as const;

it(
  "restores approved bytes separately and invalidates a pass on source or artifact drift",
  slow,

  /** Source or artifact changes invalidate matches, but restoration still recovers approved files separately. */
  async function restoreApprovedFilesSeparately() {
    const { project, lease } = await managedFixture();

    const source = join(lease.path, "source");

    writeFileSync(source, "candidate");

    writeFileSync(join(lease.path, "new"), "approved");

    const index = await git(lease.path, "ls-files", "--stage");

    const saved = await Effect.runPromise(checkpoint(project, lease, inputs));

    /** Compare the active checkout against its checkpoint, defaulting to the original artifact digests. */
    const compare = (artifacts = inputs.artifacts) =>
      Effect.runPromise(compareCandidate(project, lease, saved, artifacts));

    expectCandidateMatch((await compare()).matches, true);

    expectCandidateMatch((await compare(["b".repeat(64)])).matches, false);

    writeFileSync(source, "user edit");

    expectCandidateChanges(await compare(), {
      matches: false,
      changed: ["source"],
    });

    const restored = await Effect.runPromise(restore(project, saved));

    expectNextStage(restored.nextStage, "review");

    expectCheckpointFile(readFileSync(join(restored.path, "source"), "utf8"), "candidate");

    expectCheckpointFile(readFileSync(join(restored.path, "new"), "utf8"), "approved");

    expectCheckpointFile(readFileSync(source, "utf8"), "user edit");

    expectIndexContents(await git(lease.path, "ls-files", "--stage"), index);

    await Effect.runPromise(release(project, lease));

    expectDisposalResult(await Effect.runPromise(dispose(project, lease, saved, done)), "retained");

    expectEditedSourcePresent(existsSync(source), true);
  },
);

/**
 * Check whether the current candidate still matches the approved checkpoint.
 * @param observed - Match decision after comparing the candidate.
 * @param expected - Whether the earlier approval still applies.
 * @returns Nothing; a mismatch fails the test.
 */
function expectCandidateMatch(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/**
 * Check that the candidate comparison reports the changed paths.
 * @param observed - Comparison result.
 * @param expected - Match flag and paths invalidating the approval.
 * @returns Nothing; a mismatch fails the test.
 */
function expectCandidateChanges(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

/**
 * Check where a restored checkout resumes.
 * @param observed - Stage recorded by restoration.
 * @param expected - Stage required by the checkpoint.
 * @returns Nothing; a mismatch fails the test.
 */
function expectNextStage(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/**
 * Check file contents after checkpoint recovery or cleanup.
 * @param observed - Text read from the checkout.
 * @param expected - Contents required at that path.
 * @returns Nothing; a mismatch fails the test.
 */
function expectCheckpointFile(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/**
 * Check which entries the checkpoint or live index retained.
 * @param observed - Stored or live Git index entries.
 * @param expected - Index entries captured before the operation.
 * @returns Nothing; a mismatch fails the test.
 */
function expectIndexContents(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/**
 * Check how the allocator disposed of a checkout.
 * @param observed - Disposition reported by cleanup.
 * @param expected - Disposition required by ownership, policy and local changes.
 * @returns Nothing; a mismatch fails the test.
 */
function expectDisposalResult(
  observed: Effect.Success<ReturnType<typeof dispose>>,
  expected: Effect.Success<ReturnType<typeof dispose>>,
) {
  expect(observed).toBe(expected);
}

/** The edited source file remains on disk after attempted cleanup. */
function expectEditedSourcePresent(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

it(
  "requires the released generation, confirmed stop and retention expiry before cleanup",
  slow,

  /** Cleanup requires release of the current lease generation, confirmed stop, and expired retention. */
  async function enforceLeaseCleanupRules() {
    const { project, lease } = await managedFixture();

    const saved = await Effect.runPromise(checkpoint(project, lease, inputs));

    const next = await Effect.runPromise(renew(project, lease));

    /** Apply the supplied disposal policy to the renewed lease and saved checkpoint. */
    const cleanup = (policy: unknown) => Effect.runPromise(dispose(project, next, saved, policy));

    expectDisposalResult(await cleanup(done), "retained");

    await Effect.runPromise(release(project, next));

    expectDisposalResult(await Effect.runPromise(dispose(project, lease, saved, done)), "retained");

    for (const change of [
      {
        session: "active",
      },
      {
        session: "cancelling",
      },
      {
        session: "cancelled",
      },
      {
        blocked: true,
      },
      {
        retentionExpired: false,
      },
      {
        action: "retain",
      },
    ]) {
      expectDisposalResult(
        await cleanup({
          ...done,
          ...change,
        }),
        "retained",
      );
    }

    expectDisposalResult(
      await cleanup({
        ...done,
        action: "archive",
      }),
      "archived",
    );

    expectCheckoutPresent(existsSync(next.path), true);

    expectDisposalResult(await cleanup(done), "removed");

    expectCheckoutPresent(existsSync(next.path), false);

    expectNextStage((await Effect.runPromise(restore(project, saved))).nextStage, "review");
  },
);

/**
 * Check whether the checkout still exists after cleanup.
 * @param observed - Presence of the checkout directory.
 * @param expected - Whether the directory must remain on disk.
 * @returns Nothing; a mismatch fails the test.
 */
function expectCheckoutPresent(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

it(
  "retains unexpected ignored files and edits hidden from Git status",
  slow,
  /** Cleanup preserves unexpected ignored files and edits that Git status misses. */
  async function preserveHiddenCheckoutChanges() {
    const { project, lease } = await managedFixture();

    const saved = await Effect.runPromise(checkpoint(project, lease, inputs));

    await Effect.runPromise(release(project, lease));

    /** Request cleanup of the released checkout after session stop and retention expiry. */
    const clean = () => Effect.runPromise(dispose(project, lease, saved, done));

    const ignored = join(lease.path, "ignored");

    writeFileSync(ignored, "private");

    expectDisposalResult(await clean(), "retained");

    expectCheckpointFile(readFileSync(ignored, "utf8"), "private");

    rmSync(ignored);

    await git(lease.path, "update-index", "--assume-unchanged", "source");

    writeFileSync(join(lease.path, "source"), "hidden");

    expectCleanGitStatus(await git(lease.path, "status", "--porcelain"), "");

    expectDisposalResult(await clean(), "retained");

    expectCheckoutPresent(existsSync(lease.path), true);
  },
);

/** Git status reports no changes despite the hidden source edit. */
function expectCleanGitStatus(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

it(
  "never removes an external checkout",
  slow,
  /** Cleanup never removes a checkout under external ownership. */
  async function protectExternalCheckout() {
    const { project, lease } = await externalFixture();

    const saved = await Effect.runPromise(checkpoint(project, lease, inputs));

    await Effect.runPromise(release(project, lease));

    expectDisposalResult(await Effect.runPromise(dispose(project, lease, saved, done)), "retained");

    expectCheckoutPresent(existsSync(lease.path), true);
  },
);

it(
  "reports index-only drift and restores the original stage metadata",
  slow,
  /** Staging alone invalidates the match, while restoration returns the original index metadata. */
  async function detectIndexOnlyChanges() {
    const { project, lease } = await managedFixture();

    writeFileSync(join(lease.path, "source"), "same bytes");

    const original = await git(lease.path, "ls-files", "--stage", "-z");

    const saved = await Effect.runPromise(checkpoint(project, lease, inputs));

    await git(lease.path, "add", "source");

    const staged = await git(lease.path, "ls-files", "--stage", "-z");

    expectStagingChangesIndex(staged, original);

    const result = await Effect.runPromise(
      compareCandidate(project, lease, saved, inputs.artifacts),
    );

    expectCandidateChanges(result, {
      matches: false,
      changed: ["source"],
    });

    const restored = await Effect.runPromise(restore(project, saved));

    expectIndexContents(restored.index, original);

    expectIndexContents(await git(lease.path, "ls-files", "--stage", "-z"), staged);
  },
);

/** Staging the source changes its Git index entry. */
function expectStagingChangesIndex(observed: string, expected: string) {
  expect(observed).not.toBe(expected);
}

const guardedCandidates = [
  {
    title: "runs the operation once for the checked content and returns its result",
    file: "source",
    content: "base",
    revision: undefined,
    outcome: {
      matches: true,
      result: "delivered",
    },
    runs: 1,
  },
  {
    title: "names a changed file and never runs the operation",
    file: "source",
    content: "edited",
    revision: undefined,
    outcome: {
      matches: false,
      changed: ["source"],
    },
    runs: 0,
  },
  {
    title: "never runs the operation beside a file that no checkpoint can hold",
    file: "added",
    content: "unapproved",
    revision: undefined,
    outcome: {
      matches: false,
      changed: [],
    },
    runs: 0,
  },
  {
    title: "never runs the operation for a revision other than the saved HEAD",
    file: "source",
    content: "base",
    revision: "f".repeat(40),
    outcome: {
      matches: false,
      changed: [],
    },
    runs: 0,
  },
];

for (const candidate of guardedCandidates) {
  it(
    candidate.title,
    slow,
    /** The operation runs only for the saved content at the saved HEAD. */
    async function guardOperationByContent() {
      const { project, lease } = await managedFixture();

      const saved = await Effect.runPromise(checkpoint(project, lease, inputs));

      writeFileSync(join(lease.path, candidate.file), candidate.content);

      let runs = 0;

      /** Count the run and return a value that the caller must receive. */
      async function deliverCandidate() {
        runs += 1;

        return "delivered";
      }

      const outcome = await Effect.runPromise(
        whileCandidate(
          project,
          lease,
          saved,
          inputs.artifacts,
          candidate.revision ?? lease.request.base,
          deliverCandidate,
        ),
      );

      expectGuardedOutcome(outcome, candidate.outcome);

      expectOperationRuns(runs, candidate.runs);
    },
  );
}

/** The caller receives either the operation's result or the changed paths, never both. */
function expectGuardedOutcome(observed: unknown, expected: object) {
  expect(observed).toEqual(expected);
}

/** The guarded operation ran the required number of times. */
function expectOperationRuns(observed: number, expected: number) {
  expect(observed).toBe(expected);
}

it(
  "holds the lease lock while the operation runs",
  slow,
  /** Neither renewal nor release can pass between the comparison and the end of the operation. */
  async function holdLeaseThroughOperation() {
    const { project, lease } = await managedFixture();

    const saved = await Effect.runPromise(checkpoint(project, lease, inputs));

    /** Try to change the lease from inside the operation and report both refusals. */
    async function changeLeaseDuringOperation() {
      const renewal = await Effect.runPromise(Effect.flip(renew(project, lease)));

      const releasing = await Effect.runPromise(Effect.flip(release(project, lease)));

      return [renewal._tag, releasing._tag];
    }

    const outcome = await Effect.runPromise(
      whileCandidate(
        project,
        lease,
        saved,
        inputs.artifacts,
        lease.request.base,
        changeLeaseDuringOperation,
      ),
    );

    expectGuardedOutcome(outcome, {
      matches: true,
      result: ["LeaseConflict", "LeaseConflict"],
    });

    // The lock ends with the operation, so the unchanged writer can release afterwards.
    await Effect.runPromise(release(project, lease));
  },
);
