import { Effect } from "effect";
import { type Change, type Installation, stoppedAt } from "./acceptance-contract.ts";
import { holdsRawFiles, sortedJson } from "./acceptance-evidence.ts";
import {
  type FinishedRun,
  type FrozenSettings,
  mayAdvance,
  type StoredPlan,
} from "./acceptance-work.ts";
import type { Run, Ticket } from "./core/guided.ts";
import { sha256 } from "./digest.ts";
import { type GuidedHost, readGuided } from "./guided.ts";
import type { Lease, Project } from "./workspace/allocation.ts";
import { checkpoint, whileCandidate } from "./workspace/checkpoint.ts";
import type { VerifiedWork } from "./workspace/delivery.ts";
import { git } from "./workspace/git-root.ts";

/** Hand the committed change to the engineering stages. */
export type CommittedWork = {
  /** Name the last cursor of the run that the change belongs to. */
  readonly ticket: Ticket;

  /** Supply the plan that the stages follow. */
  readonly stored: StoredPlan;

  /** Supply base, commit and diff as a reviewer receives them. */
  readonly change: Change;

  /** Supply the lease. The route still holds it, and the checkout stands at the commit. */
  readonly lease: Lease;

  /** Name the check report of the run by its SHA-256 hex digest. The operator owns it. */
  readonly report: string;

  /** Supply the settings that the run froze at its start. They name its checks. */
  readonly settings: FrozenSettings;
};

/** Name the checkout with everything that proves its content and permits a commit. */
type HeldWork = {
  /** Supply the policies that must still let the run advance. */
  readonly guided: GuidedHost;

  /** Name the last cursor of the run. */
  readonly ticket: Ticket;

  /** Supply the settings that the run froze at its start. */
  readonly settings: FrozenSettings;

  /** Identify the main checkout. */
  readonly project: Project;

  /** Supply the lease of the present writer. */
  readonly lease: Lease;

  /** Name the checkpoint of the checked content. */
  readonly checkpointId: string;

  /** Name the commit that the checkout must stand at. */
  readonly base: string;
};

/** Run one Git operation under the lease lock, only while the checkout has the checked content. */
const whileUnchanged = Effect.fn(function* <A>(
  { project, lease, checkpointId, base }: HeldWork,
  operation: () => Promise<A>,
) {
  const outcome = yield* whileCandidate(project, lease, checkpointId, [], base, operation);

  if (!outcome.matches) {
    return yield* stoppedAt("commit", "WorkChanged");
  }

  return outcome.result;
});

/**
 * Read the exact diff between two revisions, or between a revision and the files of a checkout.
 * @param checkout Directory in which Git runs.
 * @param base Revision to compare with.
 * @param commit Second revision. Without it the tracked files of the checkout count.
 * @returns The Git diff, which is empty if nothing differs.
 */
export function readDiff(checkout: string, base: string, ...commit: [] | [string]) {
  // Settings of the repository must not replace the diff with the output of another program.
  const exact = ["--binary", "--full-index", "--no-ext-diff", "--no-textconv"];

  // Other settings of the repository would change the names, and equal commits need equal bytes.
  const prefixes = ["--src-prefix=a/", "--dst-prefix=b/"];

  return git(checkout, "diff", ...exact, ...prefixes, base, ...commit);
}

/** Keep hooks of the repository out of every Git command that writes. */
const withoutHooks = ["-c", "core.hooksPath=/dev/null"];

/** Name the program as author and committer, whatever the repository configures. */
const asProgram = [
  "-c",
  "author.name=Tessera",
  "-c",
  "author.email=tessera@example.invalid",
  "-c",
  "committer.name=Tessera",
  "-c",
  "committer.email=tessera@example.invalid",
];

/** Commit the tracked files on the detached HEAD. The checkpoint has already refused other files. */
async function commitTracked(checkout: string, message: string) {
  const options = ["--quiet", "--all", "--no-gpg-sign", "--message", message];

  await git(checkout, ...withoutHooks, ...asProgram, "commit", ...options);

  return (await git(checkout, "rev-parse", "HEAD")).trim();
}

/**
 * Commit only if the run may still advance. The lease lock reports every rejection of its operation
 * as a failed allocation, so a refusal is the value `null` instead.
 */
async function commitPermitted({ guided, ticket, settings, lease }: HeldWork, message: string) {
  if (!mayAdvance(guided, ticket, settings)) {
    return null;
  }

  return commitTracked(lease.path, message);
}

/** Describe the commit with one digest over its base, its ID and its diff. */
function describeChange(base: string, commit: string, diff: string): Change {
  const identified = {
    base,
    commit,
    diff,
  };

  return {
    ...identified,
    digest: sha256(sortedJson(identified)),
  };
}

/** Tell whether the commit has only the base as parent and holds exactly the described diff. */
async function holdsChange(checkout: string, { base, commit, diff }: Change) {
  const parents = await git(checkout, "rev-parse", `${commit}^@`);

  const committed = await readDiff(checkout, base, commit);

  return parents === `${base}\n` && committed === diff;
}

/** Commit the checked content and prove that the commit holds nothing else. */
const commitChange = Effect.fn(function* (held: HeldWork, message: string) {
  const { base } = held;
  const { path } = held.lease;

  /** Read what the checked content changes. */
  function readChecked() {
    return readDiff(path, base);
  }

  /** Commit the checked content, unless a policy refuses it now. */
  function commitChecked() {
    return commitPermitted(held, message);
  }

  const diff = yield* whileUnchanged(held, readChecked);

  // The check can pass without any edit, and Git refuses an empty commit with a general failure.
  if (diff === "") {
    return yield* stoppedAt("commit", "RunEnded");
  }

  const commit = yield* whileUnchanged(held, commitChecked);

  if (commit === null) {
    return yield* stoppedAt("commit", "NotAccepted");
  }

  const change = describeChange(base, commit, diff);

  /** Compare the commit itself with the diff that was read before it. */
  function compareCommit() {
    return holdsChange(path, change);
  }

  const holdsOnlyChange = yield* Effect.tryPromise(compareCommit);

  // An editor ignores the lease lock, so a file can change between the comparison and the commit.
  if (!holdsOnlyChange) {
    return yield* stoppedAt("commit", "WorkChanged");
  }

  return change;
});

/** Name the commit with the source branch, if the run may still advance. */
const nameCommit = Effect.fn(function* (
  { project, source }: Installation,
  { guided, ticket, settings }: HeldWork,
  commit: string,
) {
  /** Create the branch without an upstream. */
  function createBranch() {
    const branch = ["branch", "--no-track", source, commit];

    // The reflog names an identity too. Without one Git can wait seconds for the name of the host.
    return git(project.root, ...withoutHooks, ...asProgram, ...branch);
  }

  if (!mayAdvance(guided, ticket, settings)) {
    return yield* stoppedAt("commit", "NotAccepted");
  }

  yield* Effect.tryPromise(createBranch);
});

/** Take the check report of a run that succeeded with exactly this checkpoint. */
function reportOf({ progress }: Run, checkpointId: string) {
  if (progress._tag !== "succeeded") {
    return undefined;
  }

  return progress.revision === checkpointId ? progress.evidence : undefined;
}

/**
 * Commit the checked content and name the commit with the source branch. The checkout stays
 * detached and leased. The route can stop for these reasons:
 *
 * - `RunEnded` at `run`: the run did not succeed with exactly this checkpoint.
 * - `RunEnded` at `commit`: the checked work changes no file.
 * - `WorkChanged` at `commit`: the checkout lost the checked content, or the commit holds other
 *   content because a file changed while Git made it.
 * - `NotAccepted` at `commit`: a policy of the guided host no longer lets the run advance. Both are
 *   asked before the commit and again before the branch.
 * @param installation Trusted host, project, issue and source branch.
 * @param stored Plan that names the base.
 * @param finished Run that ended with checked work.
 * @returns Everything that the engineering stages need.
 */
export const commitWork = Effect.fn(function* (
  installation: Installation,
  stored: StoredPlan,
  { ticket, lease, checkpointId }: FinishedRun,
) {
  const { guided, project, issue } = installation;
  const { base, runId } = stored.plan;

  const run = yield* readGuided(guided, ticket);

  const report = reportOf(run, checkpointId);

  if (report === undefined) {
    return yield* stoppedAt("run", "RunEnded");
  }

  const settings = run.definition.snapshot;

  const held: HeldWork = {
    guided,
    ticket,
    settings,
    project,
    lease,
    checkpointId,
    base,
  };

  const message = `Apply the checked change for ${issue}\n\nRun: ${runId}`;

  const change = yield* commitChange(held, message);

  yield* nameCommit(installation, held, change.commit);

  return {
    ticket,
    stored,
    change,
    lease,
    report,
    settings,
  } satisfies CommittedWork;
});

/** Name every failure of the commit. Errors of the product keep their own types. */
export type CommitFailure = Effect.Error<ReturnType<typeof commitWork>>;

/** Tell whether the checkout differs from its commit, even where Git does not report it. */
async function differsFromCommit(checkout: string, commit: string) {
  try {
    const status = await git(
      checkout,
      "status",
      "--porcelain",
      "--ignored",
      "--untracked-files=all",
    );

    // The status does not name a tracked file that is gone under the flag `skip-worktree`.
    return status !== "" || !(await holdsRawFiles(checkout, commit));
  } catch {
    // The caller then reports the failure that it already has.
    return false;
  }
}

/** Name every failure of a checkpoint. */
type CheckpointFailure = Effect.Error<ReturnType<typeof checkpoint>>;

/** Save the files of the checkout, and report it as changed if it does not hold the commit. */
const saveCommit = Effect.fn(function* (
  { project }: Installation,
  { lease, change }: CommittedWork,
  artifacts: readonly string[],
) {
  /** Look for a change of the checkout that explains why no checkpoint could hold it. */
  const explainFailure = Effect.fn(function* (failure: CheckpointFailure) {
    /** Compare the checkout after the failure. */
    function compareCheckout() {
      return differsFromCommit(lease.path, change.commit);
    }

    const hasChanged = yield* Effect.promise(compareCheckout);

    if (hasChanged) {
      return yield* stoppedAt("commit", "WorkChanged", failure);
    }

    return yield* Effect.fail(failure);
  });

  // The lease lock reports a refused file like a failed Git command, so the tag does not tell.
  return yield* checkpoint(project, lease, {
    nextStage: "requirements",
    approved: [],
    artifacts,
  }).pipe(Effect.catchTag("AllocationFailed", explainFailure));
});

/**
 * Archive the checkout at the commit and prove that it holds exactly the files of the commit,
 * because an edit can follow the commit. A file that was added, changed or removed since then, or
 * that Git converts for the checkout, stops the route with `WorkChanged` at `commit`.
 * @param installation Trusted project.
 * @param work Committed change, whose checkout is still leased.
 * @returns The lease and the checkpoint, as the delivery compares them.
 */
export const archiveCommit = Effect.fn(function* (installation: Installation, work: CommittedWork) {
  const { lease, report } = work;
  const { commit } = work.change;

  const artifacts = [report];

  const checkpointId = yield* saveCommit(installation, work, artifacts);

  /** Compare the tracked files as Git sees them, and then every file by its raw bytes. */
  async function holdsCommit() {
    const diff = await readDiff(lease.path, commit);

    return diff === "" && (await holdsRawFiles(lease.path, commit));
  }

  const outcome = yield* whileCandidate(
    installation.project,
    lease,
    checkpointId,
    artifacts,
    commit,
    holdsCommit,
  );

  const isProven = outcome.matches && outcome.result;

  if (!isProven) {
    return yield* stoppedAt("commit", "WorkChanged");
  }

  return {
    lease,
    checkpointId,
    artifacts,
  } satisfies VerifiedWork;
});
