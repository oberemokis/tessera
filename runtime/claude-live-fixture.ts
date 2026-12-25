import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  rmSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ClaudeOptions, ClaudeTool } from "./claude.ts";

/**
 * The installed Claude Code that live cases may start, or undefined. Such a case uses the login of
 * the person who runs it, so it runs only on request.
 */
export const liveProgram = process.env.TESSERA_TEST_CLAUDE;

/** Name one started session and its process. */
export type LiveSession = {
  /** The process that leads the group of the session. */
  readonly pid: number;

  /** The UUID of the session. */
  readonly session: string;
};

/** Signal the whole group of a session. */
function signalGroup({ pid }: LiveSession, signal: NodeJS.Signals) {
  process.kill(-pid, signal);
}

/** Read the command of a process. A process that has ended has none. */
function commandOf(pid: number) {
  try {
    return execFileSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], {
      encoding: "utf8",
    });
  } catch {
    return "";
  }
}

/** Kill a session that still runs. Another process can have taken over the ID of an ended one. */
function killLeftover(started: LiveSession) {
  if (commandOf(started.pid).includes(started.session)) {
    signalGroup(started, "SIGKILL");
  }
}

/** Remove the record that Claude Code keeps of one session, and its directory if it held no more. */
function removeRecord({ session }: LiveSession) {
  const projects = join(homedir(), ".claude", "projects");

  for (const project of readdirSync(projects)) {
    const record = join(projects, project, `${session}.jsonl`);

    if (!existsSync(record)) {
      continue;
    }

    rmSync(record);

    if (readdirSync(join(projects, project)).length === 0) {
      rmdirSync(join(projects, project));
    }
  }
}

/**
 * Prepare the installed Claude Code for one live case.
 * @param executable - The absolute path of the program.
 * @returns The options of the adapter and the controls of a started session.
 */
export function liveInstallation(executable: string) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "tessera-claude-live-")));

  const stateDirectory = join(home, "state");

  const started: LiveSession[] = [];

  /** Choose the smallest model and allow every action of the case. */
  function options(tools: readonly ClaudeTool[]): ClaudeOptions {
    return {
      executable,
      model: "haiku",
      tools,
      stateDirectory,

      /** Allow the case to use its own sessions. */
      allow: () => true,
    };
  }

  /** Remember a session, so that its process and its record go away with the case. */
  function track(session: LiveSession) {
    started.push(session);
  }

  /**
   * Stop the clock of a session. It makes no progress until `resume`, so the case does not depend
   * on the time that the model needs.
   */
  function hold(session: LiveSession) {
    track(session);

    signalGroup(session, "SIGSTOP");
  }

  /** Let a held session go on. */
  function resume(session: LiveSession) {
    signalGroup(session, "SIGCONT");
  }

  /** Kill what still runs, then remove the records and the private files. */
  function dispose() {
    started.forEach(killLeftover);

    started.forEach(removeRecord);

    rmSync(home, {
      recursive: true,
      force: true,
    });
  }

  mkdirSync(stateDirectory, {
    mode: 0o700,
  });

  return {
    options,
    track,
    hold,
    resume,
    dispose,
  };
}
