import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";
import { hasNodeCode } from "../node-error.ts";
import { git, gitCommand } from "./git-root.ts";
import type { DeliveryPlan } from "./delivery-plan.ts";
import { integrated, blocked, type Outcome } from "./delivery-log.ts";

const options = [
  "--no-replace-objects",
  "--no-lazy-fetch",
  "-c",
  "core.hooksPath=/dev/null",
  // Git trusts the parents that a commit-graph file claims, so a forged file could fake ancestry.
  "-c",
  "core.commitGraph=false",
];

/**
 * Qualify a local branch for exact ref comparisons.
 * @param branch Short local branch name.
 * @returns Full ref under refs/heads/.
 */
function ref(branch: string) {
  return "refs/heads/" + branch;
}

/** Return a direct branch's revision and checkout status, or null for invalid references. */
async function branch(root: string, name: string) {
  const format = "%(refname)%00%(objectname)%00%(objecttype)%00%(symref)%00%(worktreepath)";

  const output = await git(root, ...options, "for-each-ref", "--format=" + format, ref(name));

  const [fullName, revision, type, link, path] = output.split("\0");

  /** The reference has a mismatched name, non-commit type, symbolic target, or missing revision. */
  function lacksExactBranchCommit() {
    return fullName !== ref(name) || type !== "commit" || link || !revision;
  }

  if (lacksExactBranchCommit()) {
    return null;
  }

  return {
    revision,
    occupied: path !== "\n",
  };
}

/** Inspect the current tip separately from the result of a historical operation. */
export async function targetTip(root: string, plan: DeliveryPlan) {
  const target = await branch(root, plan.scope.target);

  return target?.revision ?? null;
}

/** Verify that the candidate's only parent matches the planned base commit. */
async function parentMatches(root: string, plan: DeliveryPlan) {
  // Read the actual commit headers, without replace refs, grafts or an implicit merge.
  const commit = await git(root, ...options, "cat-file", "commit", plan.scope.candidate);

  const end = commit.indexOf("\n\n");
  if (end < 0) {
    return false;
  }

  // Git recognizes parent lines only immediately after the tree, not among later headers.
  const [tree, parent, ...rest] = commit.slice(0, end).split("\n");

  /** The first header lacks the tree prefix or has the wrong length. */
  function hasMalformedTreeHeader() {
    return !tree?.startsWith("tree ") || tree.length !== "tree ".length + plan.base.length;
  }

  if (hasMalformedTreeHeader()) {
    return false;
  }

  if (parent !== `parent ${plan.base}`) {
    return false;
  }

  /** Identify another parent header after the expected base parent. */
  function isAdditionalParentHeader(line: string) {
    return line.startsWith("parent ");
  }

  return !rest.some(isAdditionalParentHeader);
}

/** Match .env components, dotted variants or the root .tessera/local subtree in any case. */
function isPrivatePath(name: string) {
  return /(?:^|\/)\.env(?:\.|\/|$)|^\.tessera\/local(?:\/|$)/iu.test(name);
}

/** Detect changes to environment paths or private project state between base and candidate. */
async function includesPrivatePaths(root: string, plan: DeliveryPlan) {
  const names = await git(
    root,
    ...options,
    "diff-tree",
    "-r",
    "--name-only",
    "--no-renames",
    "-z",
    plan.base,
    plan.scope.candidate,
    "--",
  );

  return names.split("\0").some(isPrivatePath);
}

/** Verify the revision contains the expected directory tree or omits the path. */
async function matchesTree(
  root: string,
  revision: string,
  path: string,
  tree:
    /** The supplied tree ID identifies the directory expected at this path. */
    | string
    /** Callers supply null when the path must not exist. */
    | null,
) {
  const entry = await git(root, ...options, "ls-tree", "-z", revision, "--", path);

  return tree === null ? entry === "" : entry === `040000 tree ${tree}\t${path}\0`;
}

/** Compare the base and candidate specification trees with their respective planned states. */
async function matchesSpecification(root: string, plan: DeliveryPlan) {
  const { path, before, after } = plan.specification;

  if (!(await matchesTree(root, plan.base, path, before))) {
    return false;
  }

  return matchesTree(root, plan.scope.candidate, path, after);
}

/** Report target mismatch, target checkout, or source mismatch in that order; otherwise return null. */
async function refConflict(root: string, plan: DeliveryPlan) {
  const target = await branch(root, plan.scope.target);
  if (target?.revision !== plan.base) {
    return "Target";
  }

  if (target.occupied) {
    return "Occupied";
  }

  const source = await branch(root, plan.source);
  if (source?.revision !== plan.scope.candidate) {
    return "Candidate";
  }

  return null;
}

/** Refuse divergence instead of creating a merge whose bytes were never tested. */
export async function obstruction(root: string, plan: DeliveryPlan) {
  const reason = await refConflict(root, plan);
  if (reason) {
    return reason;
  }

  if (!(await parentMatches(root, plan))) {
    return "Conflict";
  }

  if (await includesPrivatePaths(root, plan)) {
    return "Private";
  }

  if (!(await matchesSpecification(root, plan))) {
    return "Specification";
  }

  return null;
}

/** Build transaction commands to verify the source and conditionally advance the target. */
function prepare(plan: DeliveryPlan) {
  const { target, candidate } = plan.scope;

  return [
    "start",
    `verify ${ref(plan.source)} ${candidate}`,
    `update ${ref(target)} ${candidate} ${plan.base}`,
    "prepare",
    "",
  ].join("\n");
}

/** Start a Git reference update with an operation-specific reflog marker. */
function startUpdate(root: string, nonce: string) {
  return gitCommand(
    root,
    ...options,
    "update-ref",
    "--stdin",
    "--no-deref",
    "--create-reflog",
    "-m",
    marker(nonce),
  );
}

/** Run the branch transaction and distinguish integration, blocking, and unresolved replies. */
async function transaction(root: string, plan: DeliveryPlan, nonce: string, signal: AbortSignal) {
  const task = startUpdate(root, nonce);

  /** The bidirectional streams used for an atomic update. */
  type RequiredStreams = {
    /** Commands are sent through this writable stream. */
    stdin: NonNullable<typeof task.child.stdin>;
    /** Git acknowledges each transaction phase on this stream. */
    stdout: NonNullable<typeof task.child.stdout>;
  };

  /** Both directions of the Git protocol must be open before sending commands. */
  function hasTransactionStreams(
    child: typeof task.child,
  ): child is typeof task.child & RequiredStreams {
    return !!child.stdin && !!child.stdout;
  }

  if (!hasTransactionStreams(task.child)) {
    await task;

    return null;
  }

  const { stdin, stdout } = task.child;

  const replies = createInterface({
    input: stdout,
  });

  let outcome:
    /** A known outcome reports integration or identifies the conflict blocking delivery. */
    | Outcome
    /** Null means the transaction lacks a confirmed outcome. */
    | null = null;

  /** Send preparation commands, then commit or abort after rechecking the locked branches. */
  async function* commands() {
    yield prepare(plan);

    for await (const line of replies) {
      if (line !== "prepare: ok") {
        continue;
      }

      // With both refs locked, catch a same-OID symbolic replacement or a late checkout.
      const reason = await refConflict(root, plan);

      if (reason) {
        outcome = blocked(reason);
      }

      /** A branch conflict exists or the cancellation signal has fired. */
      function hasConflictOrCancellation() {
        return reason || signal.aborted;
      }

      yield hasConflictOrCancellation() ? "abort\n" : "commit\n";

      return;
    }
  }

  const [exit, sent] = await Promise.allSettled([task, pipeline(commands(), stdin)]);
  if (exit.status === "rejected") {
    throw exit.reason;
  }

  if (sent.status === "rejected") {
    throw sent.reason;
  }

  if (exit.value.stdout.endsWith("commit: ok\n")) {
    return integrated();
  }

  return outcome;
}

/**
 * Format the operation-specific witness shared by Git updates and lost-reply recovery.
 * @param nonce Unique value from the reserved delivery intent.
 * @returns Exact reflog message, without a line terminator.
 */
function marker(nonce: string) {
  return `integration-${nonce}`;
}

/** Only an operation-specific reflog entry and a matching tip can resolve a missing reply. */
export async function witnessed(
  root: string,
  plan: DeliveryPlan,
  nonce: string,
  tip:
    /** Callers supply the current target commit ID for comparison with the candidate. */
    | string
    /** A missing target tip prevents the reflog from confirming integration. */
    | null,
) {
  if (tip !== plan.scope.candidate) {
    return false;
  }

  // Filter in Git so unrelated history cannot exhaust the child output buffer.
  const message = marker(nonce);

  const entry = await git(
    root,
    ...options,
    "reflog",
    "show",
    "--basic-regexp",
    `--grep-reflog=^${message}$`,
    "--max-count=1",
    "--format=%H%x00%gs",
    ref(plan.scope.target),
    "--",
  );

  return entry === `${tip}\0${message}\n`;
}

/** Recognize Git exit code 128 with only the start acknowledgment on standard output. */
function failedPreparation(error: unknown) {
  if (!(error instanceof Error)) {
    return false;
  }

  return hasNodeCode(error, 128) && "stdout" in error && error.stdout === "start: ok\n";
}

/** Lock the source and compare-and-swap the target together. Never retry a failed child. */
export async function advance(
  root: string,
  plan: DeliveryPlan,
  nonce: string,
  signal: AbortSignal,
): Promise<
  /** A confirmed outcome reports successful integration or identifies a blocking branch conflict. */
  | Outcome
  /** Null leaves the update unresolved without triggering another attempt. */
  | null
> {
  try {
    return await transaction(root, plan, nonce, signal);
  } catch (error) {
    // Only a rejection before prepare rules out commit. Other failures need a witness.
    if (!failedPreparation(error)) {
      return null;
    }

    const reason = await refConflict(root, plan);

    return reason ? blocked(reason) : null;
  }
}

/** Ask Git a question that exit code 1 denies. Return the output, or null for a denial. */
async function askGit(root: string, ...args: string[]) {
  try {
    return await git(root, ...options, ...args);
  } catch (error) {
    if (hasNodeCode(error, 1)) {
      return null;
    }

    // Any other code leaves the question open, so it must not pass as a denial.
    throw error;
  }
}

/**
 * Check whether a repository holds a commit.
 * @param root Directory in which Git runs.
 * @param revision Complete object ID.
 * @returns False for an absent object and for an object of another type.
 */
export async function isCommit(root: string, revision: string): Promise<boolean> {
  const commit = await askGit(root, "rev-parse", "--verify", "--quiet", `${revision}^{commit}`);

  // For a tag object, Git answers with the commit behind it.
  return commit === `${revision}\n`;
}

/**
 * Check whether one commit contains another one in its history. A commit contains itself.
 * @param root Directory in which Git runs.
 * @param ancestor Object ID of the older commit.
 * @param revision Object ID of the newer commit.
 * @returns Whether the history contains the older commit. An unreadable commit rejects.
 */
export async function isAncestor(
  root: string,
  ancestor: string,
  revision: string,
): Promise<boolean> {
  const answer = await askGit(root, "merge-base", "--is-ancestor", ancestor, revision);

  return answer !== null;
}

/** Run Git with the given standard input. A failed command and an unread input both reject. */
async function gitWithInput(root: string, input: Iterable<string>, ...args: string[]) {
  const task = gitCommand(root, ...options, ...args);

  const { stdin } = task.child;

  if (!stdin) {
    await task;

    throw Error("Git has no standard input");
  }

  const [{ stdout }] = await Promise.all([task, pipeline(input, stdin)]);

  return stdout;
}

/**
 * Check whether at least one tip contains a commit. Tips that the repository lacks are ignored.
 * @param root Directory in which Git runs.
 * @param revision Object ID of a commit that the repository holds.
 * @param tips Object IDs of the tips to search. Without tips the answer is false.
 * @returns Whether a tip contains the commit.
 */
export async function isReachable(
  root: string,
  revision: string,
  tips: readonly string[],
): Promise<boolean> {
  /** Ask for the commit without everything that a tip contains. */
  function* request() {
    yield `${revision}\n`;

    for (const tip of tips) {
      yield `^${tip}\n`;
    }
  }

  // A host can have more branches than the arguments of a process can hold.
  const uncovered = await gitWithInput(
    root,
    request(),
    "rev-list",
    "--ignore-missing",
    "--max-count=1",
    "--stdin",
  );

  return uncovered === "";
}

/**
 * Detect a private path in any commit after the base, even if a later commit removes it again.
 * @param root Directory in which Git runs.
 * @param base Object ID of the commit before the range.
 * @param revision Object ID of the last commit of the range.
 * @returns Whether publishing the range would publish a private path.
 */
export async function hasPrivatePaths(
  root: string,
  base: string,
  revision: string,
): Promise<boolean> {
  // Compare a merge with each parent, because it can add a file that no parent has.
  const names = await git(
    root,
    ...options,
    "log",
    "--format=",
    "--name-only",
    "--no-renames",
    "-m",
    "-z",
    `${base}..${revision}`,
  );

  return names.split("\0").some(isPrivatePath);
}
