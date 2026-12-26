import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { type FileHandle, open, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { type Duration, Effect, Schedule } from "effect";
import { hasNodeCode } from "../node-error.ts";
import { RuntimeFailure } from "./runtime.ts";

/** Identify one process. The system reuses process IDs, so the start time belongs to it. */
export type ChildIdentity = {
  /** Receive the process ID, which is also the ID of the group that the child leads. */
  readonly pid: number;

  /** Receive the start time in UTC with whole seconds, its words separated by one space. */
  readonly startedAt: string;
};

/** Describe one child of Claude Code for one session. */
export type ChildSpec = {
  /** Supply the absolute path of the program. */
  readonly executable: string;

  /** Supply the alias or the full name of the model. */
  readonly model: string;

  /** List the only tools that the child may have. An empty list allows none. */
  readonly tools: readonly string[];

  /** Supply the absolute path of the private directory outside of every worktree. */
  readonly stateDirectory: string;

  /** Supply the absolute path of the leased directory, in which only the child works. */
  readonly directory: string;

  /** Supply the UUID of the session. It names the files and identifies the process. */
  readonly session: string;

  /** Supply the text that the child reads from its standard input. */
  readonly prompt: string;
};

/** Describe a child to somebody who only looks for it, and who may not know the prompt. */
type SearchedChild = Omit<ChildSpec, "prompt">;

/** Receive what a search of the process list found. */
export type ChildSearch =
  /** The child runs with this identity. */
  | ChildIdentity
  /** No process is this child. */
  | "gone";

/** Receive what became of a child after an interrupt. */
export type InterruptOutcome =
  /** The child has ended, or it was not there to receive a signal. */
  | "gone"
  /** The child was still running at the deadline. */
  | "alive";

/** Allow only the present account to read and write a file. */
const privateMode = 0o600;

/** Locate the program that starts the child and ends before it. */
const launcherPath = join(import.meta.dirname, "claude-launch.ts");

/** List what the child inherits. A key or a plugin directory of the host must not reach it. */
const inheritedNames = ["HOME", "PATH", "USER", "LANG", "TMPDIR"];

/** Limit the process list, in bytes. Single commands can exceed 100 KiB. */
const listLimit = 64 * 1024 * 1024;

/** Limit the time for one process list, in milliseconds. */
const listDeadline = 10_000;

/** Wait this long between two searches for an interrupted child. */
const searchPause = "100 millis";

/** Wait this long before another look at a started child that does not show its arguments yet. */
const lookPause = "50 millis";

/** Limit these further looks. Together they take a few seconds. */
const lookLimit = 40;

/** Report that the runtime cannot do this, without the cause, which can quote a path. */
function unavailable() {
  return new RuntimeFailure({
    reason: "Unavailable",
  });
}

/** Report that a child may exist, without the cause, which can quote a path. */
function uncertain() {
  return new RuntimeFailure({
    reason: "UnknownOutcome",
  });
}

/**
 * Build the arguments of a child. The start and the search share this list, because a search
 * recognizes the child by it.
 * @param child The child to start or to find.
 * @returns The arguments behind the program. Every user can read them, so the prompt is missing.
 */
export function childArguments({ model, tools, session }: SearchedChild): readonly string[] {
  return [
    "-p",
    "--model",
    model,
    "--safe-mode",
    "--restricted",
    "--strict-mcp-config",
    "--setting-sources",
    "",
    "--permission-mode",
    "acceptEdits",
    "--permission-prompts",
    "none",
    "--tools",
    tools.join(","),
    "--output-format",
    "stream-json",
    "--verbose",
    "--session-id",
    session,
  ];
}

/**
 * Build the whole environment of the child. A question to the program needs the same one, because
 * a key of the host could change the answer.
 * @returns The few inherited names and their values. One that the host has not set is left out.
 */
export function childEnvironment() {
  const environment: Record<string, string> = {
    DISABLE_AUTOUPDATER: "1",
  };

  for (const name of inheritedNames) {
    const value = process.env[name];

    if (value !== undefined) {
      environment[name] = value;
    }
  }

  return environment;
}

/** Name one of the three private files of a session. */
type FileSuffix =
  /** The prompt, which the child reads. */
  | "in"
  /** The events, which the child prints. */
  | "out"
  /** The standard error output, which is never shown to a client. */
  | "err";

/**
 * Locate a private file of a session.
 * @param child The session and the directory of its files.
 * @param suffix The file to locate.
 * @returns The absolute path. The file may not exist.
 */
export function sessionFile(
  { stateDirectory, session }: Pick<ChildSpec, "stateDirectory" | "session">,
  suffix: FileSuffix,
) {
  return join(stateDirectory, `${session}.${suffix}`);
}

/**
 * Save the prompt for a later start and replace an older one. It starts nothing.
 * @param spec The child that will read the prompt.
 * @returns Nothing, or `Unavailable` if the file could not be written.
 */
export function savePrompt(spec: ChildSpec): Effect.Effect<void, RuntimeFailure> {
  const path = sessionFile(spec, "in");

  /** Replace the file in one step, because the child of another host may be about to read it. */
  async function replaceFile() {
    const draft = `${path}.${randomUUID()}`;

    try {
      // A new file, because an existing one would keep its own mode.
      await writeFile(draft, spec.prompt, {
        flag: "wx",
        mode: privateMode,
      });

      await rename(draft, path);
    } catch (cause) {
      await rm(draft, {
        force: true,
      });

      throw cause;
    }
  }

  return Effect.tryPromise({
    try: replaceFile,
    catch: unavailable,
  });
}

/** Close the handle of the host. The child has its own. This never fails. */
function closeFile(handle: FileHandle) {
  /** Close what can be closed. */
  async function close() {
    try {
      await handle.close();
    } catch {
      // The host wrote nothing, so no data is lost. The outcome of the start matters more.
    }
  }

  return Effect.promise(close);
}

/** Tell an earlier start from a file that cannot be opened. */
function openFailure(cause: unknown) {
  // Only a start creates the output files, so the child of an earlier one may exist.
  return hasNodeCode(cause, "EEXIST") ? uncertain() : unavailable();
}

/** Say how a private file is opened. */
type OpenFlags =
  /** Read a file that exists. */
  | "r"
  /** Create a file and refuse one that exists. */
  | "wx";

/** Open a private file until the end of the scope. */
function openFile(path: string, flags: OpenFlags) {
  /** Ask the system for the handle. */
  function requestHandle() {
    return open(path, flags, privateMode);
  }

  const opened = Effect.tryPromise({
    try: requestHandle,
    catch: openFailure,
  });

  return Effect.acquireRelease(opened, closeFile);
}

/** Supply the open files that become the standard streams of the child. */
type SessionFiles = {
  /** Supply the prompt, open for reading. */
  readonly prompt: FileHandle;

  /** Supply the new event file, open for writing. */
  readonly events: FileHandle;

  /** Supply the new file for the standard error output, open for writing. */
  readonly errors: FileHandle;
};

/** Start the launcher outside of the leased directory, whose files Bun would run or read. */
function spawnLauncher(spec: ChildSpec, { prompt, events, errors }: SessionFiles) {
  const command = [launcherPath, spec.directory, spec.executable, ...childArguments(spec)];

  return spawn(process.execPath, command, {
    cwd: spec.stateDirectory,
    env: childEnvironment(),
    stdio: [prompt.fd, events.fd, errors.fd, "pipe"],
  });
}

/** Run the launcher to its end and return its report. It rejects only if nothing was started. */
async function runLauncher(spec: ChildSpec, files: SessionFiles) {
  const launcher = spawnLauncher(spec, files);

  const pipe = launcher.stdio[3];

  let report = "";

  /** Keep one part of the report. */
  function keep(part: string) {
    report += part;
  }

  // Bun has no pipe here if the launcher could not start. The error event then ends the wait.
  if (pipe instanceof Readable) {
    pipe.setEncoding("utf8").on("data", keep);
  }

  await once(launcher, "close");

  return report;
}

/** Match the report of a started child. */
const startedPattern = /^[1-9]\d*\n$/u;

/** Match the report of an error that prevented the start. */
const refusedPattern = /^[A-Z][A-Z0-9_]*\n$/u;

/** Read the process ID from the report of the launcher. */
function readReport(report: string): Effect.Effect<number, RuntimeFailure> {
  if (startedPattern.test(report)) {
    return Effect.succeed(Number(report));
  }

  // Without a complete report the launcher may have ended after the start of the child.
  return Effect.fail(refusedPattern.test(report) ? unavailable() : uncertain());
}

/** Start the child through the launcher and return its process ID. */
function launchChild(spec: ChildSpec): Effect.Effect<number, RuntimeFailure> {
  const launched = Effect.gen(
    /** Open the three files, run the launcher with them and judge its report. */
    function* launchWithFiles() {
      // A missing prompt has to fail before the event file exists, which blocks every later start.
      const prompt = yield* openFile(sessionFile(spec, "in"), "r");

      const events = yield* openFile(sessionFile(spec, "out"), "wx");

      const errors = yield* openFile(sessionFile(spec, "err"), "wx");

      /** Run the launcher with the open files. */
      function run() {
        return runLauncher(spec, {
          prompt,
          events,
          errors,
        });
      }

      const report = yield* Effect.tryPromise({
        try: run,
        catch: unavailable,
      });

      return yield* readReport(report);
    },
  );

  return Effect.scoped(launched);
}

/** Receive one line of the process list. */
type ListedProcess = ChildIdentity & {
  /** Receive the ID of the process group. */
  readonly group: number;

  /** Receive the program with its arguments, joined by one space. It can be empty. */
  readonly command: string;
};

/** Match the process ID, the group, the five words of the start time and the command. */
const processPattern =
  /^ *(\d+) +(\d+) +([A-Z][a-z]{2} +[A-Z][a-z]{2} +\d{1,2} +\d{2}:\d{2}:\d{2} +\d{4})(?: (.*))?$/su;

/** Read one line of the process list, or return null if it has another form. */
function parseProcess(line: string) {
  const match = processPattern.exec(line);

  if (!match) {
    return null;
  }

  const [, pid = "", group = "", start = "", command = ""] = match;

  return {
    pid: Number(pid),
    group: Number(group),
    startedAt: start.replaceAll(/ +/gu, " "),
    command,
  };
}

/** Accept a line that could be read. */
function isListed(entry: ReturnType<typeof parseProcess>): entry is ListedProcess {
  return entry !== null;
}

/** Read the whole process list, or return null if any part of it is missing or unreadable. */
function parseProcesses(list: string) {
  const lines = list.split("\n");

  // `ps` ends every line with a line feed, so other text at the end is an incomplete line.
  const isCut = lines.pop() !== "";

  // `ps` lists at least itself. An empty list would otherwise prove the end of every child.
  const isUnusable = isCut || lines.length === 0;

  if (isUnusable) {
    return null;
  }

  const processes = lines.map(parseProcess);

  return processes.every(isListed) ? processes : null;
}

/** Run a program and collect its output. */
const runProgram = promisify(execFile);

/** List all processes. An interruption ends `ps` through the signal. */
async function listProcesses(signal: AbortSignal) {
  const { stdout } = await runProgram("ps", ["-ww", "-Ao", "pid=,pgid=,lstart=,command="], {
    encoding: "utf8",
    // `ps` prints the start time in the language and time zone of its caller.
    env: {
      PATH: process.env.PATH,
      LC_ALL: "C",
      TZ: "UTC",
    },
    maxBuffer: listLimit,
    timeout: listDeadline,
    signal,
  });

  return stdout;
}

/** Search the process list for a child whose identity is accepted. */
function searchChild(
  child: SearchedChild,
  accepts: (identity: ChildIdentity) => boolean,
): Effect.Effect<ChildSearch, RuntimeFailure> {
  const ending = ` ${childArguments(child).join(" ")}`;

  /** Recognize a child. A shell or the launcher can carry the same words, but leads no group. */
  function isCandidate({ pid, group, command }: ListedProcess) {
    return pid === group && command.endsWith(ending);
  }

  /** Find the only candidate in the list. */
  function judgeList(list: string): Effect.Effect<ChildSearch, RuntimeFailure> {
    const processes = parseProcesses(list);

    if (processes === null) {
      return Effect.fail(unavailable());
    }

    const [candidate, ...others] = processes.filter(isCandidate);

    // Nothing shows which of two candidates is the child.
    if (others.length > 0) {
      return Effect.fail(unavailable());
    }

    if (candidate === undefined) {
      return Effect.succeed("gone");
    }

    const { pid, startedAt } = candidate;

    const identity: ChildIdentity = {
      pid,
      startedAt,
    };

    return Effect.succeed(accepts(identity) ? identity : "gone");
  }

  return Effect.tryPromise({
    try: listProcesses,
    catch: unavailable,
  }).pipe(Effect.flatMap(judgeList));
}

/**
 * Search the process of a child.
 * @param child The child to find. Its prompt is not needed.
 * @param saved The identity from the start. Without it, the arguments alone identify the child.
 * @returns The identity, or `"gone"` if no process has the arguments and the saved identity. It
 * fails as `Unavailable` if the process list is unreadable or holds two candidates.
 */
export function findChild(
  child: SearchedChild,
  saved?: ChildIdentity,
): Effect.Effect<ChildSearch, RuntimeFailure> {
  /** Accept the saved identity, or any if none was saved. */
  function isSaved({ pid, startedAt }: ChildIdentity) {
    if (saved === undefined) {
      return true;
    }

    return pid === saved.pid && startedAt === saved.startedAt;
  }

  return searchChild(child, isSaved);
}

/** Tell whether a process of this account still runs. */
function isRunning(pid: number) {
  try {
    return process.kill(pid, 0);
  } catch {
    // The process has ended, or its ID already belongs to somebody else.
    return false;
  }
}

/** Search a started child until it shows its arguments or ends. */
function searchStarted(
  spec: ChildSpec,
  started: number,
): Effect.Effect<ChildSearch, RuntimeFailure> {
  /** Accept only the process that the launcher reported. */
  function isStarted({ pid }: ChildIdentity) {
    return pid === started;
  }

  /** Detect a running child without its arguments. macOS lists a starting script as `(env)`. */
  function isHidden(found: ChildSearch) {
    return found === "gone" && isRunning(started);
  }

  /** Refuse to call a child ended that still runs after the last look. */
  function judgeLastLook(found: ChildSearch) {
    return isHidden(found) ? Effect.fail(uncertain()) : Effect.succeed(found);
  }

  return searchChild(spec, isStarted).pipe(
    Effect.repeat({
      while: isHidden,
      times: lookLimit,
      schedule: Schedule.spaced(lookPause),
    }),
    Effect.flatMap(judgeLastLook),
  );
}

/**
 * Start the child of a session once. It goes on when this process or its terminal ends.
 * @param spec The child. `savePrompt` has to run before.
 * @returns The identity, or `"gone"` if the child ended before it could be read. `Unavailable`
 * means that no child was started. `UnknownOutcome` means that one may exist: this one, if its
 * process could not be recognized, or one of an earlier start, whose event file blocks this one.
 */
export function startChild(spec: ChildSpec): Effect.Effect<ChildSearch, RuntimeFailure> {
  /** Read the identity of the started process. */
  function identify(started: number) {
    // The child exists by now, so an unreadable list must not look like a refused start.
    return searchStarted(spec, started).pipe(Effect.mapError(uncertain));
  }

  return launchChild(spec).pipe(Effect.flatMap(identify));
}

/** Detect a group without a live process. macOS denies the signal while a process is unreaped. */
function isEndedGroup(cause: unknown) {
  return hasNodeCode(cause, "ESRCH") || hasNodeCode(cause, "EPERM");
}

/** Send SIGINT to a whole group. The next search decides whether it has ended. */
function interruptGroup(leader: number) {
  /** Send the signal, unless the group ended after the search. */
  function sendSignal() {
    try {
      process.kill(-leader, "SIGINT");
    } catch (cause) {
      if (!isEndedGroup(cause)) {
        throw cause;
      }
    }
  }

  return Effect.try({
    try: sendSignal,
    catch: unavailable,
  });
}

/** Search again and again until the child is gone. The caller limits the time. */
function awaitEnd(
  identity: ChildIdentity,
  child: SearchedChild,
): Effect.Effect<"gone", RuntimeFailure> {
  return Effect.gen(
    /** Pause between two searches, because each one lists all processes. */
    function* searchUntilGone() {
      let found: ChildSearch = yield* findChild(child, identity);

      while (found !== "gone") {
        yield* Effect.sleep(searchPause);

        found = yield* findChild(child, identity);
      }

      return found;
    },
  );
}

/** Report a child that the deadline found running. */
function reportAlive(): Effect.Effect<"alive"> {
  return Effect.succeed("alive");
}

/**
 * Interrupt a child and wait for its end. A process with another identity gets no signal.
 * @param identity The saved identity of the child.
 * @param child The child, whose arguments the process has to carry as well.
 * @param deadline The longest wait after the signal. Only tests change it.
 * @returns `"gone"` if no such process is left, or `"alive"` if it still runs at the deadline.
 */
export function interruptChild(
  identity: ChildIdentity,
  child: SearchedChild,
  deadline: Duration.Input = "10 seconds",
): Effect.Effect<InterruptOutcome, RuntimeFailure> {
  return Effect.gen(
    /** Search before the signal, because the ID can belong to another process by now. */
    function* interruptFoundChild() {
      const found: ChildSearch = yield* findChild(child, identity);

      if (found === "gone") {
        return found;
      }

      yield* interruptGroup(found.pid);

      return yield* awaitEnd(identity, child).pipe(
        Effect.timeoutOrElse({
          duration: deadline,
          orElse: reportAlive,
        }),
      );
    },
  );
}
