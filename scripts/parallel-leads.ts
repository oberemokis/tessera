import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { sha256 } from "../digest.ts";
import { grants, permissions, record, verifyFiles } from "./lead-permissions.ts";
import {
  type Child,
  configure,
  inactive,
  metadata,
  placeLead,
  recoverLead,
  registerSpecialist,
  revokePair,
  verifyController,
  verifyDispatcher,
  verifyFamily,
  verifyIdle,
  verifyProfiles,
} from "./lead-sessions.ts";

/** The pattern supplies four mandatory fields and an optional session. */
function complete(
  fields: readonly (string | undefined)[],
): fields is readonly [string, string, string, string, string | undefined] {
  const [lead, issue, base, digest] = fields;

  return (
    fields.length === 5 &&
    Boolean(lead && issue && base && digest && Number.isSafeInteger(Number(issue)))
  );
}

/** Accept only controller-generated identities. Never pass issue text to the shell. */
function assignment(value: string) {
  const pattern =
    /^(lead-[a-z0-9-]+-([1-9]\d*)):([a-f0-9]{40}):([a-f0-9]{64})(?::(ses_[a-zA-Z0-9_-]+))?$/u;
  const fields = pattern.exec(value)?.slice(1) ?? [];

  if (!complete(fields)) {
    throw Error("Expected lead-module-number:base:packet-digest[:session]");
  }

  const [lead, issue, base, digest, session] = fields;

  return {
    lead,
    issue,
    base,
    digest,
    session,
  };
}

/** Decode every argument before checking cross-turn constraints. */
function parseAssignments(args: readonly string[]) {
  return args.map(assignment);
}

// Three pairs leave space for the controller within the eight-agent budget.
const maxPairs = 3;

/** Limit a single invocation to the shared capacity. */
function validRound(size: number) {
  return size >= 1 && size <= maxPairs;
}

/** A turn reserves one lead and one specialist within the eight-agent budget. */
function assignments(args: readonly string[]) {
  if (!validRound(args.length)) {
    throw Error("Expected one to three lead turns");
  }

  const turns = parseAssignments(args);
  const seen = new Set<string>();

  /** A shared issue or session could give two writers the same checkout. */
  function duplicate(issue: string, session: string | undefined) {
    return seen.has(issue) || (session !== undefined && seen.has(session));
  }

  for (const { issue, session } of turns) {
    if (duplicate(issue, session)) {
      throw Error("Duplicate issue or session");
    }

    seen.add(issue);

    if (session) {
      seen.add(session);
    }
  }

  return turns;
}

/**
 * Inspect Git without inheriting repository, index or worktree selectors.
 * @param cwd Canonical checkout whose Git registration is being checked.
 * @param args Git subcommand and arguments supplied by the controller.
 * @returns Trimmed local Git output.
 */
function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", "core.fsmonitor=false", ...args], {
    cwd,
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_OPTIONAL_LOCKS: "0",
    },
    encoding: "utf8",
    timeout: 10_000,
  }).trim();
}

/** Only a directory at its canonical location may receive private handoffs. */
function realDirectory(path: string) {
  return realpathSync(path) === path && lstatSync(path).isDirectory();
}

/** Require a real, ignored directory in this checkout, without symlink traversal. */
function handoff(root: string) {
  const path = join(root, ".handoff");

  if (!realDirectory(path)) {
    throw Error("Invalid handoff directory");
  }

  git(root, "check-ignore", "-q", ".handoff/");

  return path;
}

/** A validated role can only name a checked-in project profile. */
function agentPath(name: string) {
  return `.opencode/agents/${name}.md`;
}

/** Match the exact check entry point used during integration. */
function supportsChecks(value: unknown) {
  return (
    record(value) &&
    record(value.scripts) &&
    value.scripts["check:parallel"] === "bun scripts/parallel-check.ts"
  );
}

/** Isolate the installed profile's instructions from its metadata. */
function profilePrompt(source: string) {
  const prompt = /^---\n[\s\S]*?\n---\n([\s\S]+)$/u.exec(source)?.[1]?.trim();

  if (!prompt) {
    throw Error("Invalid lead profile");
  }

  return prompt;
}

/** Require the same nested role definitions in both checkouts. */
function matchingProfile(source: string, path: string) {
  return source.includes("\nmode: subagent\n") && source === readFileSync(path, "utf8");
}

/** Reject old bases even if a global agent has the same name. */
function checkedProfile(cwd: string, worker: string) {
  const profile = agentPath("tessera-lead");
  const required = [profile, agentPath(worker), "package.json", "scripts/parallel-check.ts"];
  const paths = git(cwd, "ls-tree", "--name-only", "HEAD", "--", ...required).split("\n");

  for (const path of required) {
    if (!paths.includes(path)) {
      throw Error(`Missing parallel support: ${path}`);
    }
  }

  git(
    cwd,
    "diff",
    "--quiet",
    "HEAD",
    "--",
    profile,
    agentPath(worker),
    "scripts/parallel-check.ts",
  );

  // A dependency change can edit the manifest while preserving the original check command.
  if (!supportsChecks(metadata(git(cwd, "show", "HEAD:package.json")))) {
    throw Error("Missing parallel support: base checks");
  }

  if (!supportsChecks(metadata(readFileSync(join(cwd, "package.json"), "utf8")))) {
    throw Error("Missing parallel support: check:parallel");
  }

  for (const path of [profile, agentPath(worker)]) {
    const source = readFileSync(join(cwd, path), "utf8");
    if (!matchingProfile(source, path)) {
      throw Error("Mismatched subagent profile");
    }
  }

  return profilePrompt(readFileSync(join(cwd, profile), "utf8"));
}

/** Require the Git administration directory to point back to this exact checkout. */
function verifyPointer(cwd: string, common: string) {
  const admin = git(cwd, "rev-parse", "--absolute-git-dir");
  const backPointer = join(admin, "gitdir");

  /** Only a canonical worktree record in this repository can own the index. */
  function ownsIndex() {
    return (
      dirname(admin) === join(common, "worktrees") &&
      realDirectory(admin) &&
      privatePacket(backPointer) &&
      resolve(admin, readFileSync(backPointer, "utf8").trimEnd()) === join(cwd, ".git")
    );
  }

  if (!ownsIndex()) {
    throw Error("Mismatched worktree");
  }
}

/** Check the checkout directly rather than trusting a path supplied by a packet. */
function verifyCheckout(root: string, cwd: string, base: string) {
  if (!isWorktree(cwd)) {
    throw Error("Invalid lead worktree");
  }

  const records = git(root, "worktree", "list", "--porcelain", "-z").split("\0");

  if (!records.includes(`worktree ${cwd}`)) {
    throw Error("Expected a registered worktree");
  }

  const common = git(root, "rev-parse", "--path-format=absolute", "--git-common-dir");
  const actual = git(
    cwd,
    "rev-parse",
    "--path-format=absolute",
    "--show-toplevel",
    "--git-common-dir",
    "HEAD",
  );

  /** The checkout must remain on the recorded commit without a writable branch. */
  function assignedCheckout() {
    return actual === `${cwd}\n${common}\n${base}` && !git(cwd, "branch", "--show-current");
  }

  if (!assignedCheckout()) {
    throw Error("Expected a detached worktree at the assigned base");
  }

  // A copied .git file can pass the registry, HEAD and common directory checks.
  verifyPointer(cwd, common);
}

/** Reject links, aliases and ordinary clones before asking Git for identity. */
function isWorktree(cwd: string) {
  return realpathSync(cwd) === cwd && privatePacket(join(cwd, ".git"));
}

/** Require a nonempty regular file with no other hard links. */
function privatePacket(packet: string) {
  const info = lstatSync(packet);

  return info.isFile() && info.nlink === 1 && info.size > 0;
}

/** Hash the same bytes we decode, after checking ownership and file identity. */
function readGrant(cwd: string, digest: string) {
  const path = join(handoff(cwd), "turn.json");
  git(cwd, "check-ignore", "-q", ".handoff/turn.json");

  if (!privatePacket(path)) {
    throw Error("Invalid turn packet");
  }

  const bytes = readFileSync(path);
  if (sha256(bytes) !== digest) {
    throw Error("Invalid turn packet");
  }

  return grants(metadata(bytes.toString("utf8")));
}

/** Build both controller-scoped session identities and their worktree and receipt paths. */
function pairing(controller: string, turn: ReturnType<typeof assignment>) {
  const root = process.cwd();
  const cwd = join(root, ".worktrees", turn.lead);
  verifyCheckout(root, cwd, turn.base);

  const grant = readGrant(cwd, turn.digest);
  const scopes = permissions(grant);
  const leadID = `ses_${sha256(`${controller}:${turn.lead}`).slice(0, 32)}`;
  const childID = `ses_${sha256(`${leadID}:${turn.digest}`).slice(0, 32)}`;
  const title = `${turn.lead.slice(5)}-${grant.turn}`;

  const lead: Child = {
    id: leadID,
    agent: "tessera-lead",
    parentID: controller,
    title: turn.lead,
    permissions: scopes.lead,
  };
  const child: Child = {
    id: childID,
    agent: grant.role,
    parentID: leadID,
    title,
    permissions: scopes.child,
  };

  const binding = {
    controller,
    worktree: cwd,
    lead: turn.lead,
    leadID,
    role: grant.role,
    title,
    childID,
    base: turn.base,
    digest: turn.digest,
    resumed: turn.session !== undefined,
  };

  const directory = handoff(root);
  const receipt = join(directory, `${turn.lead}-${turn.digest}`);
  const history = join(directory, leadID);

  return {
    binding,
    grant,
    registered: join(receipt, "registered"),
    drift: join(receipt, "drift"),
    lead,
    child,
    cwd,
    receipt,
    history,
    attempt: join(history, grant.turn),
    active: join(directory, "active-leads", turn.issue),
    expectedSession: turn.session,
  };
}

/** A checked assignment with explicit parent links, grants and private receipt paths. */
type Pair = ReturnType<typeof pairing>;

/** Validate a historical binding before trusting its specialist ID. */
function recordedChild(entry: unknown, leadID: string) {
  if (!record(entry)) {
    return;
  }

  if (entry.leadID !== leadID) {
    return;
  }

  return typeof entry.childID === "string" ? entry.childID : undefined;
}

/** Read the recorded children, including released attempts, without following a link. */
function recordedChildren(pair: Pair) {
  if (!realDirectory(pair.history)) {
    throw Error("Invalid lead history");
  }

  const children = new Set<string>();

  for (const attempt of readdirSync(pair.history)) {
    const path = join(pair.history, attempt);
    if (!privatePacket(path)) {
      throw Error("Invalid lead receipt");
    }

    const entry = metadata(readFileSync(path, "utf8"));
    const childID = recordedChild(entry, pair.lead.id);
    if (!childID) {
      throw Error("Unverified lead history");
    }

    children.add(childID);
  }

  return children;
}

/** Reuse only the canonical history owned by the checkpointed lead. */
function ownsHistory(pair: Pair) {
  return realDirectory(pair.history) && pair.expectedSession === pair.lead.id;
}

/** Require an exact checkpoint match before reusing a lead for a new stage. */
function checkResume(pair: Pair) {
  if (existsSync(pair.history)) {
    if (!ownsHistory(pair)) {
      throw Error("Unverified lead session");
    }

    verifyIdle(pair.cwd, [inactive(pair.lead)]);
    verifyFamily(pair.cwd, pair.lead, recordedChildren(pair));
  } else if (pair.expectedSession) {
    throw Error("Unknown lead session");
  }
}

/** Both pending and consumed attempts bar another registration. */
function reserved(pair: Pair) {
  return existsSync(pair.active) || existsSync(pair.receipt) || existsSync(pair.attempt);
}

/** Check all siblings before reserving any server-side identity. */
function checkFresh(pair: Pair) {
  if (reserved(pair)) {
    throw Error("Reconcile active issue or consumed turn");
  }

  checkResume(pair);
}

/** A resumed turn must identify this controller's lead. */
function matchesResume(pair: Pair) {
  return pair.expectedSession === undefined || pair.expectedSession === pair.lead.id;
}

/** Require exact ownership of the active issue, including the original resume suffix. */
function checkReservation(pair: Pair) {
  if (!matchesResume(pair)) {
    throw Error("Unverified handoff receipt");
  }

  checkBinding(pair.active, pair);
}

/** Only the exact private record can authorize service changes. */
function matchesBinding(path: string, pair: Pair) {
  return privatePacket(path) && readFileSync(path, "utf8") === JSON.stringify(pair.binding);
}

/** Refuse altered, linked or unrelated records, even during recovery. */
function checkBinding(path: string, pair: Pair) {
  if (!matchesBinding(path, pair)) {
    throw Error("Unverified handoff receipt");
  }
}

/** Neither persistent directory may redirect an operation through a link. */
function canonicalLedgers(pair: Pair) {
  return realDirectory(pair.receipt) && realDirectory(pair.history);
}

/** Confirm all three durable copies of the assignment before using a session. */
function checkReceipt(pair: Pair) {
  checkReservation(pair);

  if (!canonicalLedgers(pair)) {
    throw Error("Unverified handoff receipt");
  }

  checkBinding(join(pair.receipt, "binding.json"), pair);
  checkBinding(pair.attempt, pair);
}

/** A dangling link is an existing entry and must fail its normal ownership check. */
function entryExists(path: string) {
  const info = lstatSync(path, {
    throwIfNoEntry: false,
  });

  return info !== undefined;
}

/** Publish a complete record while holding the controller lock. */
function saveBinding(path: string, pair: Pair) {
  if (entryExists(path)) {
    checkBinding(path, pair);
    return;
  }

  // A crash before rename leaves only an ignored draft outside the active set and history.
  const draft = join(dirname(pair.receipt), ".binding-" + randomUUID());
  writeFileSync(draft, JSON.stringify(pair.binding), {
    mode: 0o600,
    flag: "wx",
  });

  renameSync(draft, path);
}

/** Create a missing ledger directory, rejecting links to another checkout. */
function ensureLedger(path: string) {
  if (!existsSync(path)) {
    mkdirSync(path, privateDirectory);
  }

  if (!realDirectory(path)) {
    throw Error("Invalid lead ledger");
  }
}

/** Rebuild only missing records from the original active reservation, before registration. */
function completeReservation(pair: Pair) {
  checkReservation(pair);
  ensureLedger(pair.receipt);
  saveBinding(join(pair.receipt, "binding.json"), pair);

  if (!pair.expectedSession) {
    ensureLedger(pair.history);
  }

  if (!realDirectory(pair.history)) {
    throw Error("Invalid lead history");
  }

  saveBinding(pair.attempt, pair);
}

/** Record the active issue first so any interruption has a single recovery key. */
function reserve(pair: Pair) {
  saveBinding(pair.active, pair);
  completeReservation(pair);
}

/** Keep retries from treating a previous revocation as evidence of an intact turn. */
function requireClearance(pair: Pair) {
  if (entryExists(pair.drift)) {
    throw Error("Owner audit required");
  }
}

/** Check both parent links and every previous specialist before using a grant. */
function checkActive(pair: Pair) {
  checkReceipt(pair);
  requireClearance(pair);
  verifyIdle(pair.cwd, [pair.lead, pair.child]);
  verifyFamily(pair.cwd, pair.lead, recordedChildren(pair), pair.child);
}

/** Complete a dormant registration with the exact reserved IDs. No grants or prompts. */
function bindDormant(pair: Pair, locate: typeof placeLead) {
  const lead = inactive(pair.lead);
  const child = inactive(pair.child);

  if (pair.expectedSession) {
    verifyIdle(pair.cwd, [lead]);
  } else {
    locate(lead, pair.cwd);
  }

  registerSpecialist(child, pair.cwd);
  verifyIdle(pair.cwd, [lead, child]);
  verifyFamily(pair.cwd, lead, recordedChildren(pair), child);

  // Once this marker exists, even recovery must never create or move either session.
  mkdirSync(pair.registered, privateDirectory);
}

/** Consume this attempt immediately before its first service mutation. */
function prepare(pair: Pair) {
  reserve(pair);
  bindDormant(pair, placeLead);

  configure(pair.child);
  configure(pair.lead);
  checkActive(pair);
}

/** Revoke the recorded pair before inspecting siblings that could prevent its release. */
function release(pair: Pair) {
  /** Persist before either permission update can erase the original discrepancy. */
  function recordDrift() {
    console.error("Owner audit required");
    if (!entryExists(pair.drift)) {
      mkdirSync(pair.drift, privateDirectory);
    }
  }

  revokePair(pair.cwd, pair.lead, pair.child, recordDrift);

  verifyFamily(pair.cwd, pair.lead, recordedChildren(pair), inactive(pair.child));
  requireClearance(pair);
  unlinkSync(pair.active);
}

/** Close a registered pair without creating sessions, moving them or renewing grants. */
function closeTurn(pair: Pair) {
  checkReceipt(pair);

  if (!existsSync(pair.registered)) {
    throw Error("Reconcile incomplete registration");
  }

  if (!realDirectory(pair.registered)) {
    throw Error("Invalid registration marker");
  }

  release(pair);
}

/** Complete an interrupted reservation and dormant registration, then revoke the pair. */
function reconcile(pair: Pair) {
  checkReservation(pair);
  ensureLedger(pair.receipt);

  if (!entryExists(pair.registered)) {
    completeReservation(pair);
    bindDormant(pair, recoverLead);
  }

  closeTurn(pair);
}

/** Keep the checkout exclusive to the controller with pending turns. */
function ownedBy(binding: unknown, controller: string) {
  return record(binding) && binding.controller === controller;
}

/** The active set spans calls and includes all outstanding and uncertain turns. */
function checkCapacity(directory: string, controller: string, size: number) {
  const active = readdirSync(directory);

  if (active.length + size > maxPairs) {
    throw Error("At most three reserved lead pairs");
  }

  for (const issue of active) {
    const file = join(directory, issue);
    if (!privatePacket(file)) {
      throw Error("Invalid active lead");
    }

    const binding = metadata(readFileSync(file, "utf8"));
    if (!ownedBy(binding, controller)) {
      throw Error("Foreign controller");
    }
  }
}

/** Resolve every assignment independently before any server changes. */
function checkBatch(controller: string, turns: ReturnType<typeof assignments>) {
  /** Bind the submitted claim to the current controller checkout. */
  function resolvePair(turn: ReturnType<typeof assignment>) {
    return pairing(controller, turn);
  }

  return turns.map(resolvePair);
}

const privateDirectory = {
  mode: 0o700,
};

/** Never follow a link to another controller's reservation ledger. */
function activeDirectory(directory: string) {
  const active = join(directory, "active-leads");
  if (!existsSync(active)) {
    mkdirSync(active, privateDirectory);
  }

  if (!realDirectory(active)) {
    throw Error("Invalid active directory");
  }

  return active;
}

/** Operations that may bind, inspect or retire a single turn. */
type Action =
  /** Grant access for a new attempt. */
  | "prepare"
  /** Check live dispatch preconditions. */
  | "verify"
  /** Revoke a registered pair. */
  | "release"
  /** Close a turn even if dormant registration was interrupted. */
  | "reconcile";

/** Inspect the lead wherever it could start and the specialist in its own worktree. */
function preflight(pair: Pair) {
  verifyFiles(pair.cwd, pair.grant);

  const leadPrompt = checkedProfile(pair.cwd, pair.child.agent);
  const profiles = new Map<string, string>();
  profiles.set(pair.lead.agent, leadPrompt);
  verifyProfiles(process.cwd(), profiles);

  const worker = join(pair.cwd, agentPath(pair.child.agent));
  profiles.set(pair.child.agent, profilePrompt(readFileSync(worker, "utf8")));
  verifyProfiles(pair.cwd, profiles);
}

/** Preflight the full batch before consuming the first attempt. */
function prepareBatch(controller: string, pairs: readonly Pair[], active: string) {
  checkCapacity(active, controller, pairs.length);

  for (const pair of pairs) {
    checkFresh(pair);
  }

  for (const pair of pairs) {
    prepare(pair);
  }
}

/** Dispatch depends on current inputs and effective profiles; revocation never does. */
function forDispatch(action: Action) {
  return action === "prepare" || action === "verify";
}

/** Never print a partial batch. On failure each active receipt identifies one recovery. */
function execute(action: Action, controller: string, pairs: readonly Pair[], active: string) {
  const owner = verifyController(process.cwd(), controller);

  if (forDispatch(action)) {
    verifyDispatcher(owner);
    for (const pair of pairs) {
      preflight(pair);
    }
  }

  switch (action) {
    case "prepare":
      prepareBatch(controller, pairs, active);
      break;
    case "verify":
      for (const pair of pairs) {
        checkActive(pair);
      }
      break;
    case "release":
      for (const pair of pairs) {
        closeTurn(pair);
      }
      break;
    case "reconcile":
      for (const pair of pairs) {
        reconcile(pair);
      }
      break;
  }

  for (const pair of pairs) {
    console.log(JSON.stringify(pair.binding));
  }
}

/** Reject unknown verbs before inspecting the service or touching receipts. */
function validAction(value: string | undefined): value is Action {
  return value === "prepare" || value === "verify" || value === "release" || value === "reconcile";
}

/** Session IDs become a single API path segment. */
function validController(value: string | undefined): value is string {
  return value !== undefined && /^ses_[a-zA-Z0-9_-]+$/u.test(value);
}

/** Accept only known lifecycle commands with a controller-provided session ID. */
function main() {
  const [action, controller, ...args] = process.argv.slice(2);
  if (!validAction(action)) {
    throw Error("Expected leads prepare|verify|release|reconcile controller assignments");
  }

  if (!validController(controller)) {
    throw Error("Expected controller session ID");
  }

  const owner = process.env.OPENCODE_SESSION_ID;
  if (owner !== controller) {
    throw Error("Controller session mismatch");
  }

  const turns = assignments(args);
  const root = process.cwd();
  const directory = handoff(root);
  const lock = join(directory, "leads.lock");

  git(root, "check-ignore", "-q", ".worktrees/");
  mkdirSync(lock, privateDirectory);

  try {
    execute(action, controller, checkBatch(controller, turns), activeDirectory(directory));
  } finally {
    rmdirSync(lock);
  }
}

main();
