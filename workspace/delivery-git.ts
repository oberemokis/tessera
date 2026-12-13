import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";
import { git, gitCommand } from "./git-root.ts";
import type { DeliveryPlan } from "./delivery-plan.ts";
import type { Outcome } from "./delivery-log.ts";

const options = ["--no-replace-objects", "--no-lazy-fetch", "-c", "core.hooksPath=/dev/null"];

function ref(branch: string) {
  return "refs/heads/" + branch;
}

async function branch(root: string, name: string) {
  const format = "%(refname)%00%(objectname)%00%(objecttype)%00%(symref)%00%(worktreepath)";
  const output = await git(root, ...options, "for-each-ref", "--format=" + format, ref(name));
  const [fullName, revision, type, link, path] = output.split("\0");

  if (fullName !== ref(name) || type !== "commit" || link || !revision) return null;

  return { revision, occupied: path !== "\n" };
}

/** Inspect the current tip separately from the result of a historical operation. */
export async function targetTip(root: string, plan: DeliveryPlan) {
  const target = await branch(root, plan.scope.target);

  return target?.revision ?? null;
}

async function parentMatches(root: string, plan: DeliveryPlan) {
  // Read the actual commit headers, without replace refs, grafts or an implicit merge.
  const commit = await git(root, ...options, "cat-file", "commit", plan.scope.candidate);
  const end = commit.indexOf("\n\n");
  if (end < 0) return false;

  // Git recognizes parent lines only immediately after the tree, not among later headers.
  const [tree, parent, ...rest] = commit.slice(0, end).split("\n");
  if (!tree?.startsWith("tree ") || tree.length !== "tree ".length + plan.base.length) return false;
  if (parent !== `parent ${plan.base}`) return false;

  return !rest.some((line) => line.startsWith("parent "));
}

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

  return names
    .split("\0")
    .some((name) => /(?:^|\/)\.env(?:\.|\/|$)|^\.tessera\/local(?:\/|$)/iu.test(name));
}

async function matchesTree(root: string, revision: string, path: string, tree: string | null) {
  const entry = await git(root, ...options, "ls-tree", "-z", revision, "--", path);

  return tree === null ? entry === "" : entry === `040000 tree ${tree}\t${path}\0`;
}

async function matchesSpecification(root: string, plan: DeliveryPlan) {
  const { path, before, after } = plan.specification;

  if (!(await matchesTree(root, plan.base, path, before))) return false;

  return matchesTree(root, plan.scope.candidate, path, after);
}

async function refConflict(root: string, plan: DeliveryPlan) {
  const target = await branch(root, plan.scope.target);
  if (target?.revision !== plan.base) return "Target";
  if (target.occupied) return "Occupied";

  const source = await branch(root, plan.source);
  if (source?.revision !== plan.scope.candidate) return "Candidate";

  return null;
}

/** Refuse divergence instead of creating a merge whose bytes were never tested. */
export async function obstruction(root: string, plan: DeliveryPlan) {
  const reason = await refConflict(root, plan);
  if (reason) return reason;

  if (!(await parentMatches(root, plan))) return "Conflict";
  if (await includesPrivatePaths(root, plan)) return "Private";
  if (!(await matchesSpecification(root, plan))) return "Specification";

  return null;
}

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

async function transaction(root: string, plan: DeliveryPlan, nonce: string, signal: AbortSignal) {
  const task = startUpdate(root, nonce);
  const { stdin, stdout } = task.child;
  if (!stdin || !stdout) {
    await task;
    return null;
  }

  const replies = createInterface({ input: stdout });
  let outcome: Outcome | null = null;

  async function* commands() {
    yield prepare(plan);

    for await (const line of replies) {
      if (line !== "prepare: ok") continue;

      // With both refs locked, catch a same-OID symbolic replacement or a late checkout.
      const reason = await refConflict(root, plan);
      if (reason) outcome = { status: "blocked", reason };

      yield reason || signal.aborted ? "abort\n" : "commit\n";
      return;
    }
  }

  const [exit, sent] = await Promise.allSettled([task, pipeline(commands(), stdin)]);
  if (exit.status === "rejected") throw exit.reason;
  if (sent.status === "rejected") throw sent.reason;

  if (exit.value.stdout.endsWith("commit: ok\n")) return { status: "integrated" } as const;

  return outcome;
}

function marker(nonce: string) {
  return `integration-${nonce}`;
}

/** Only an operation-specific reflog entry and a matching tip can resolve a missing reply. */
export async function witnessed(
  root: string,
  plan: DeliveryPlan,
  nonce: string,
  tip: string | null,
) {
  if (tip !== plan.scope.candidate) return false;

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

function failedPreparation(error: unknown) {
  return (
    error instanceof Error &&
    "code" in error &&
    error.code === 128 &&
    "stdout" in error &&
    error.stdout === "start: ok\n"
  );
}

/** Lock the source and compare-and-swap the target together. Never retry a failed child. */
export async function advance(
  root: string,
  plan: DeliveryPlan,
  nonce: string,
  signal: AbortSignal,
): Promise<Outcome | null> {
  try {
    return await transaction(root, plan, nonce, signal);
  } catch (error) {
    // Only a rejection before prepare rules out commit. Other failures need a witness.
    if (!failedPreparation(error)) return null;

    const reason = await refConflict(root, plan);
    return reason ? { status: "blocked", reason } : null;
  }
}
