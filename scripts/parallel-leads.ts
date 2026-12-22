import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmdirSync,
} from "node:fs";
import { basename, delimiter, join } from "node:path";
import { sha256 } from "../digest.ts";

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

/** A single round cannot exceed the controller's maximum queue capacity. */
function validRound(size: number) {
  return size >= 1 && size <= 4;
}

/** A turn reserves one lead and one specialist within the eight-agent budget. */
function assignments(args: readonly string[]) {
  if (!validRound(args.length)) {
    throw Error("Expected one to four lead turns");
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

/** Query the checkout directly, without accepting Git arguments from a packet. */
function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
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

/** A turn may only run with the delivery tools committed at its assigned base. */
const profile = ".opencode/agents/tessera-lead.md";
const required = [profile, "package.json", "scripts/parallel-check.ts"];

/** Decode metadata without copying provider output into errors or logs.
 * @param text UTF-8 CLI output or file contents.
 * @returns Parsed data for validation at the boundary.
 */
function metadata(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw Error("Invalid parallel delivery metadata");
  }
}

/** Narrow external records before reading any field. */
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

/** Reject old bases even if a global agent has the same name. */
function checkedProfile(cwd: string) {
  const paths = git(cwd, "ls-tree", "--name-only", "HEAD", "--", ...required).split("\n");

  for (const path of required) {
    if (!paths.includes(path)) {
      throw Error(`Missing parallel support: ${path}`);
    }
  }

  git(cwd, "diff", "--quiet", "HEAD", "--", ...required);

  if (!supportsChecks(metadata(readFileSync(join(cwd, "package.json"), "utf8")))) {
    throw Error("Missing parallel support: check:parallel");
  }

  return profilePrompt(readFileSync(join(cwd, profile), "utf8"));
}

/** Bun links `node` to itself in a directory with this prefix while it runs a package script. */
function isBunLink(directory: string) {
  return basename(directory).startsWith("bun-node-");
}

/** Tools that OpenCode starts in a worktree must not run on Bun, which would read its settings. */
function openCodeEnvironment(): NodeJS.ProcessEnv {
  /** Keep every directory that the developer chose. */
  function isChosen(directory: string) {
    return !isBunLink(directory);
  }

  return {
    ...process.env,
    PATH: (process.env.PATH ?? "").split(delimiter).filter(isChosen).join(delimiter),
    // Bun names the same link here, and a tool may start Node.js through it.
    NODE: undefined,
    npm_node_execpath: undefined,
  };
}

/** Query only local metadata. A missing page or unsupported CLI must stop dispatch. */
function inspect(cwd: string, ...args: string[]): readonly unknown[] {
  const lookup = spawnSync("opencode", args, {
    cwd,
    env: openCodeEnvironment(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
  });

  // A raw CLI error may contain metadata about unrelated sessions.
  if (lookup.status !== 0) {
    throw Error("OpenCode lookup failed");
  }

  const result = metadata(lookup.stdout);

  if (!Array.isArray(result)) {
    throw Error("Invalid OpenCode metadata");
  }

  return result;
}

/** Reject provider overrides and an unexpected effort level. */
function approvedModel(model: unknown) {
  return (
    record(model) &&
    model.providerID === "claude-agent" &&
    model.id === "sonnet" &&
    model.variant === "high"
  );
}

/** Verify OpenCode loaded the intended primary role in this worktree. */
function verifyRole(cwd: string) {
  const prompt = checkedProfile(cwd);
  const agents = inspect(cwd, "debug", "agents");

  /** Compare effective instructions with the local tracked profile. */
  function matches(agent: unknown) {
    return (
      record(agent) &&
      agent.name === "tessera-lead" &&
      agent.mode === "primary" &&
      approvedModel(agent.model) &&
      typeof agent.system === "string" &&
      agent.system.trim() === prompt
    );
  }

  /** Compare the requested role only with the effective agent list. */
  function roleAvailable() {
    return agents.some(matches);
  }

  if (!roleAvailable()) {
    throw Error("Invalid effective lead");
  }
}

/** OpenCode creates missing IDs on run, so verify the checkpoint against live primaries. */
function verifySession(cwd: string, turn: ReturnType<typeof assignment>) {
  if (!turn.session) {
    return;
  }

  const sessions = inspect(cwd, "session", "list", "--format", "json", "--max-count", "1000");

  /** The controller supplies the ID; neither title nor directory alone proves ownership. */
  function matches(session: unknown) {
    return (
      record(session) &&
      session.id === turn.session &&
      session.title === turn.lead &&
      session.directory === cwd
    );
  }

  /** An incomplete session listing never grants permission to create a replacement. */
  function sessionAvailable() {
    return sessions.some(matches);
  }

  if (!sessionAvailable()) {
    throw Error(`Unverified session for ${turn.lead}`);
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
}

/** Reject links, aliases and ordinary clones before asking Git for identity. */
function isWorktree(cwd: string) {
  return realpathSync(cwd) === cwd && lstatSync(join(cwd, ".git")).isFile();
}

/** Require a nonempty regular file with no other hard links. */
function privatePacket(packet: string) {
  const info = lstatSync(packet);

  return info.isFile() && info.nlink === 1 && info.size > 0;
}

/** Only hash a file after confirming it belongs to this worktree. */
function matchesPacket(packet: string, digest: string) {
  return privatePacket(packet) && sha256(readFileSync(packet)) === digest;
}

/** Never attach an unverified packet to a session. */
function verifyPacket(cwd: string, digest: string) {
  const packet = join(handoff(cwd), "turn.md");

  if (!matchesPacket(packet, digest)) {
    throw Error("Invalid turn packet");
  }

  git(cwd, "check-ignore", "-q", ".handoff/turn.md");
}

/** Verify checkout identity and the exact packet before any sibling can start. */
function prepare(turn: ReturnType<typeof assignment>) {
  const root = process.cwd();
  const cwd = join(root, ".worktrees", turn.lead);

  verifyCheckout(root, cwd, turn.base);
  verifyPacket(cwd, turn.digest);
  verifyRole(cwd);
  verifySession(cwd, turn);

  return {
    ...turn,
    cwd,
    evidence: join(handoff(root), `${turn.lead}-${turn.digest}`),
  };
}

/** Roll back only empty receipts from this round if a later reservation fails. */
function reserve(turns: readonly ReturnType<typeof prepare>[]) {
  const created: string[] = [];

  try {
    for (const { evidence } of turns) {
      mkdirSync(evidence, {
        mode: 0o700,
      });
      created.push(evidence);
    }
  } catch (error) {
    for (const path of created) {
      rmdirSync(path);
    }

    throw error;
  }
}

/** Launch a single primary session with its own event and diagnostic streams. */
function dispatch(turn: ReturnType<typeof prepare>, events: number, errors: number) {
  const target = turn.session ? ["--session", turn.session] : ["--title", turn.lead];
  const args = [
    "run",
    "--agent",
    "tessera-lead",
    ...target,
    "--format",
    "json",
    "--file",
    ".handoff/turn.md",
    "Execute only the assigned turn and report back.",
  ];

  const child = spawn("opencode", args, {
    cwd: turn.cwd,
    env: openCodeEnvironment(),
    stdio: ["ignore", events, errors],
  });

  /** Process success still requires transcript and checkout reconciliation. */
  function wait(resolve: (success: boolean) => void, reject: (error: Error) => void) {
    /** Treat a signal as an uncertain effect, even if a partial reply exists. */
    function finish(code: number | null, signal: NodeJS.Signals | null) {
      console.log(`${turn.lead}: ${code === null ? signal : `exit ${code}`}`);
      resolve(code === 0);
    }

    child.once("error", reject);
    child.once("close", finish);
  }

  return new Promise<boolean>(wait);
}

/** The child inherits its descriptors; release the parent's copies immediately. */
async function start(turn: ReturnType<typeof prepare>) {
  const events = openSync(join(turn.evidence, "events.jsonl"), "wx", 0o600);

  try {
    const errors = openSync(join(turn.evidence, "stderr.log"), "wx", 0o600);

    try {
      return dispatch(turn, events, errors);
    } finally {
      closeSync(errors);
    }
  } finally {
    closeSync(events);
  }
}

/** Wait for a known exit and stop refilling on any uncertain launch. */
async function executeTurn(turn: ReturnType<typeof prepare>) {
  try {
    if (await start(turn)) {
      return true;
    }
  } catch {
    console.error(`Could not complete ${turn.lead}`);
  }

  console.error(`Reconcile ${turn.lead} before any retry`);
  process.exitCode = 1;
  return false;
}

/** Release an unused reservation only while no process has received this packet. */
function revalidate(waiting: ReturnType<typeof prepare>) {
  try {
    return prepare(waiting);
  } catch (error) {
    rmdirSync(waiting.evidence);
    throw error;
  }
}

/** Four assignments fit in one round; three pairs plus the controller can run at once. */
async function runRound(turns: readonly ReturnType<typeof prepare>[]) {
  reserve(turns);

  /** Launch each admitted pair before awaiting the first vacancy. */
  function initialTurns() {
    return turns.slice(0, 3).map(executeTurn);
  }

  const running = initialTurns();
  const waiting = turns[3];

  try {
    if (!waiting) {
      return;
    }

    const slotReleased = await Promise.race(running);

    if (!slotReleased) {
      rmdirSync(waiting.evidence);
      return;
    }

    // The packet, HEAD or session may have changed while waiting for a slot.
    await executeTurn(revalidate(waiting));
  } finally {
    await Promise.all(running);
  }
}

/** Do not reserve a single receipt until all assignments have passed. */
function preparedTurns(turns: readonly ReturnType<typeof assignment>[]) {
  return turns.map(prepare);
}

/** One round per controller checkout. An interrupted launcher leaves a lock for recovery. */
async function main() {
  const turns = assignments(process.argv.slice(2));
  const root = process.cwd();
  const lock = join(handoff(root), "leads.lock");

  git(root, "check-ignore", "-q", ".worktrees/");
  mkdirSync(lock, {
    mode: 0o700,
  });

  try {
    await runRound(preparedTurns(turns));
  } finally {
    rmdirSync(lock);
  }
}

await main();
