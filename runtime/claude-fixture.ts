import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Say how the stand-in for Claude Code answers. A test can change it between two starts. */
export type ClaudeBehavior = {
  /** The version that `--version` prints. */
  readonly version: string;

  /** Whether `auth status` reports a login. */
  readonly loggedIn: boolean;

  /** How a session ends. `silent` exits without a result, like a killed process. */
  readonly ending: "completed" | "failed" | "silent";

  /** Whether a session waits for `release` before it ends. */
  readonly holds: boolean;

  /** Whether an interrupt ends a session. Otherwise the session ignores it. */
  readonly stops: boolean;

  /** A tool that the first event names in addition to the requested ones, or null. */
  readonly extraTool: string | null;

  /** A file that a session writes into its working directory, or null. */
  readonly writes: {
    /** The path of the file in the working directory. */
    readonly path: string;

    /** The whole content of the file. */
    readonly text: string;
  } | null;
};

/** One start of a session, as the stand-in saw it. */
export type ClaudeStart = {
  /** The arguments behind the name of the program. */
  readonly args: readonly string[];

  /** The names of the environment variables, sorted. */
  readonly environment: readonly string[];

  /** The working directory. */
  readonly directory: string;

  /** Everything that arrived on the standard input. */
  readonly prompt: string;

  /** The process ID of the stand-in. */
  readonly pid: number;
};

/** A new and logged-in installation whose sessions end at once with a success. */
const usual: ClaudeBehavior = {
  version: "2.1.358",
  loggedIn: true,
  ending: "completed",
  holds: false,
  stops: true,
  extraTool: null,
  writes: null,
};

/**
 * The program of the stand-in. It speaks the event format that was measured with Claude Code
 * 2.1.358, and keeps every start beside itself.
 */
const program = String.raw`
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const { join, dirname } = require("node:path");
const { randomUUID } = require("node:crypto");

const home = dirname(process.argv[1]);
const args = process.argv.slice(2);
const behavior = JSON.parse(readFileSync(join(home, "behavior.json"), "utf8"));

const after = (name) => args[args.indexOf(name) + 1];
const emit = (event) => process.stdout.write(JSON.stringify(event) + "\n");

if (args[0] === "--version") {
  console.log(behavior.version + " (Claude Code)");
  process.exit(0);
}

if (args[0] === "auth") {
  console.log(JSON.stringify({ loggedIn: behavior.loggedIn, email: "canary@example.invalid", orgName: "canary" }));
  process.exit(behavior.loggedIn ? 0 : 1);
}

const session = after("--session-id");
const used = join(home, "session-" + session);

if (existsSync(used)) {
  console.error("Error: Session ID " + session + " is already in use.");
  process.exit(1);
}

const prompt = readFileSync(0, "utf8");

writeFileSync(used, "");
appendFileSync(join(home, "starts.jsonl"), JSON.stringify({
  args, environment: Object.keys(process.env).sort(), directory: process.cwd(), prompt, pid: process.pid,
}) + "\n");

const requested = after("--tools").split(",").filter(Boolean);

const finish = (fields) => {
  emit({ type: "result", session_id: session, uuid: randomUUID(), num_turns: 1, total_cost_usd: 0, permission_denials: [], ...fields });
  process.exit(0);
};

process.on("SIGINT", () => {
  if (behavior.stops) {
    finish({ subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_streaming" });
  }
});

emit({
  type: "system", subtype: "init", session_id: session, cwd: process.cwd(), model: "stand-in", mcp_servers: [],
  tools: behavior.extraTool ? [...requested, behavior.extraTool] : requested, claude_code_version: behavior.version,
});

const end = () => {
  if (behavior.writes) {
    writeFileSync(join(process.cwd(), behavior.writes.path), behavior.writes.text);
  }

  emit({ type: "assistant", session_id: session, message: { content: [{ type: "text", text: "answer canary" }] } });

  if (behavior.ending === "silent") {
    process.exit(0);
  }

  const completed = behavior.ending === "completed";

  finish({
    subtype: completed ? "success" : "error_during_execution", is_error: !completed,
    terminal_reason: completed ? "completed" : "api_error", result: "answer canary",
  });
};

const released = join(home, "release");

if (behavior.holds) {
  setInterval(() => existsSync(released) && end(), 20);
} else {
  end();
}
`;

/** Read one line of the ledger. The stand-in wrote it, so its form is known. */
function parseStart(line: string): ClaudeStart {
  return JSON.parse(line);
}

/** Tell whether a line holds an entry. The ledger ends with a line feed. */
function isEntry(line: string) {
  return line !== "";
}

/** Tell whether an error says that no process has this ID. */
function isMissingProcess(cause: unknown) {
  return cause instanceof Error && "code" in cause && cause.code === "ESRCH";
}

/** Kill one started process. A process that has already ended is fine. */
function killStart({ pid }: ClaudeStart) {
  try {
    process.kill(pid, "SIGKILL");
  } catch (cause) {
    if (!isMissingProcess(cause)) {
      throw cause;
    }
  }
}

/**
 * Install a stand-in for Claude Code in a directory of its own. It needs no login and no tokens.
 * @param changes - What differs from a usual installation.
 * @returns The path of the program, its private state directory, the ledger and the controls.
 */
export function claudeInstallation(changes: Partial<ClaudeBehavior> = {}) {
  const home = mkdtempSync(join(tmpdir(), "tessera-claude-"));

  const executable = join(home, "claude");

  const stateDirectory = join(home, "state");

  const ledger = join(home, "starts.jsonl");

  /** Replace the behavior for every later start. */
  function behave(next: Partial<ClaudeBehavior>) {
    const behavior = {
      ...usual,
      ...next,
    };

    writeFileSync(join(home, "behavior.json"), JSON.stringify(behavior));
  }

  /** List every start of a session, the first one first. */
  function starts(): readonly ClaudeStart[] {
    if (!existsSync(ledger)) {
      return [];
    }

    return readFileSync(ledger, "utf8").split("\n").filter(isEntry).map(parseStart);
  }

  /** Let every waiting session end. */
  function release() {
    writeFileSync(join(home, "release"), "");
  }

  /** Kill what still runs and remove the installation. */
  function dispose() {
    starts().forEach(killStart);

    rmSync(home, {
      recursive: true,
      force: true,
    });
  }

  mkdirSync(stateDirectory, {
    mode: 0o700,
  });

  // The system starts the file itself, so the process list shows its path and its arguments.
  // Like the installed Claude Code, it reads no settings of Bun from its working directory.
  const interpreter = `/usr/bin/env -S ${process.execPath} --no-env-file --config=/dev/null`;

  writeFileSync(executable, `#!${interpreter}\n${program}`);

  chmodSync(executable, 0o755);

  behave(changes);

  return {
    executable,
    stateDirectory,
    behave,
    starts,
    release,
    dispose,
  };
}
