import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { inspect } from "node:util";
import { Effect, Result } from "effect";
import { expect, onTestFinished, test, vi } from "vitest";
import { readEnding } from "./claude-events.ts";
import { type ClaudeBehavior, type ClaudeStart, claudeInstallation } from "./claude-fixture.ts";
import {
  type ChildIdentity,
  type ChildSpec,
  childArguments,
  findChild,
  interruptChild,
  savePrompt,
  startChild,
} from "./claude-process.ts";
import { RuntimeFailure } from "./runtime.ts";

/** How long a case waits for a state of a process or a file, and how often it looks. */
const patience = {
  timeout: 5_000,
  interval: 20,
};

/** A start time that no child of this run can have. */
const otherStart = "Thu Jan  1 00:00:00 1970";

/** One installed stand-in with its controls. */
type Installation = ReturnType<typeof claudeInstallation>;

/** Tell whether a line holds text. */
function isText(line: string) {
  return line.trim() !== "";
}

/** List the lines that `ps` prints for these options. It fails if it selects no process. */
function processLines(options: readonly string[]) {
  return execFileSync("ps", options, {
    encoding: "utf8",
  })
    .split("\n")
    .filter(isText);
}

/** Tell whether an error says that no process has this ID. */
function isMissingProcess(cause: unknown) {
  return cause instanceof Error && "code" in cause && cause.code === "ESRCH";
}

/** Send a signal and tell whether the process was there to receive it. */
function signal(pid: number, name: "SIGKILL" | 0) {
  try {
    process.kill(pid, name);

    return true;
  } catch (cause) {
    if (!isMissingProcess(cause)) {
      throw cause;
    }

    return false;
  }
}

/** Kill every process that names this program, also one that never reached the ledger. */
function killPrograms(executable: string) {
  /** Tell whether a line of the process list names the program. */
  function namesProgram(line: string) {
    return line.includes(executable);
  }

  /** Kill the process of one line, which begins with its ID. */
  function killLine(line: string) {
    signal(Number.parseInt(line, 10), "SIGKILL");
  }

  processLines(["-ww", "-Ao", "pid=,command="]).filter(namesProgram).forEach(killLine);
}

/** Install a stand-in that ends with the case, together with every process it started. */
function installed(changes: Partial<ClaudeBehavior> = {}) {
  const installation = claudeInstallation(changes);

  /** Stop what still runs, then remove the files. */
  function removeInstallation() {
    killPrograms(installation.executable);

    installation.dispose();
  }

  onTestFinished(removeInstallation);

  return installation;
}

/** Make the leased directory of an installation and return its real path, as a child sees it. */
function leasedDirectory({ executable }: Installation) {
  const directory = join(dirname(executable), "work");

  mkdirSync(directory, {
    recursive: true,
  });

  return realpathSync(directory);
}

/** Describe a child of a new session, changed only where stated. */
function childSpec(installation: Installation, changes: Partial<ChildSpec> = {}): ChildSpec {
  return {
    executable: installation.executable,
    model: "haiku",
    tools: ["Read", "Write"],
    stateDirectory: installation.stateDirectory,
    directory: leasedDirectory(installation),
    session: randomUUID(),
    prompt: "prompt canary",
    ...changes,
  };
}

/** Name one of the three files of a session. */
function stateFile({ stateDirectory, session }: ChildSpec, suffix: "in" | "out" | "err") {
  return join(stateDirectory, `${session}.${suffix}`);
}

/** Read what the event file of a session says about its end. */
function endingState(spec: ChildSpec) {
  const events = readFileSync(stateFile(spec, "out"), "utf8");

  return readEnding(events, spec).state;
}

/** Wait until the event file of a session reports an end, and return which one. */
function awaitEnd(spec: ChildSpec) {
  /** Read the state and refuse an unfinished file. */
  function readEnd() {
    const state = endingState(spec);

    expect(state).not.toBe("open");

    return state;
  }

  return vi.waitFor(readEnd, patience);
}

/** Wait until a child wrote its first event. From then on it handles an interrupt. */
async function awaitFirstEvent(spec: ChildSpec) {
  /** Look for the first event in the event file. */
  function seeFirstEvent() {
    expect(readFileSync(stateFile(spec, "out"), "utf8")).toContain('"subtype":"init"');
  }

  await vi.waitFor(seeFirstEvent, patience);
}

/** Wait until the ledger holds this number of starts. */
function awaitStarts(installation: Installation, count: number) {
  /** Read the ledger and refuse any other number. */
  function readStarts(): readonly ClaudeStart[] {
    const starts = installation.starts();

    expect(starts).toHaveLength(count);

    return starts;
  }

  return vi.waitFor(readStarts, patience);
}

/** Save the prompt and start the child. */
function launch(spec: ChildSpec) {
  return Effect.runPromise(savePrompt(spec).pipe(Effect.andThen(startChild(spec))));
}

/** Start a child that waits for its release, and return its identity once it is ready. */
async function launchHeld(spec: ChildSpec): Promise<ChildIdentity> {
  const started = await launch(spec);

  if (started === "gone") {
    throw new Error("A held child has to be running after its start.");
  }

  await awaitFirstEvent(spec);

  return started;
}

/** Save the prompt and return the failure of a start that has to be refused. */
function refusedStart(spec: ChildSpec) {
  return Effect.runPromise(savePrompt(spec).pipe(Effect.andThen(Effect.flip(startChild(spec)))));
}

/** Read the session of a start, which is its last argument. */
function sessionOf({ args }: ClaudeStart) {
  return args.at(-1);
}

// 1. Arguments

/** The tools of a child and the text that names them. */
type ToolsRow = {
  /** Name the number of tools. */
  readonly list: string;

  /** The tools of the child. */
  readonly tools: readonly string[];

  /** The one argument behind `--tools`. */
  readonly argument: string;
};

const toolsRows: readonly ToolsRow[] = [
  {
    list: "two tools",
    tools: ["Read", "Write"],
    argument: "Read,Write",
  },
  {
    list: "no tool",
    tools: [],
    argument: "",
  },
];

test.each(toolsRows)(
  "builds the exact arguments for $list",

  /** Compare the whole list, which has no room for the prompt. */
  function buildsArguments({ tools, argument }) {
    const session = randomUUID();

    const spec: ChildSpec = {
      executable: "/opt/claude",
      model: "haiku",
      tools,
      stateDirectory: "/state",
      directory: "/work",
      session,
      prompt: "prompt canary",
    };

    const args = childArguments(spec);

    expect(args).toEqual([
      "-p",
      "--model",
      "haiku",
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
      argument,
      "--output-format",
      "stream-json",
      "--verbose",
      "--session-id",
      session,
    ]);
  },
);

// 2. Start

/** A prompt that has to arrive as it is. */
type PromptRow = {
  /** Name the kind of the text. */
  readonly text: string;

  /** The prompt of the child. */
  readonly prompt: string;
};

const promptRows: readonly PromptRow[] = [
  {
    text: "a plain line",
    prompt: "Read the file.",
  },
  {
    text: "line feeds, quotes and a leading dash",
    prompt: "--model opus\nsays \"yes\" and 'no'\n$HOME `id`\n",
  },
];

test.each(promptRows)(
  "starts one child with $text",

  /** Compare the returned identity and the whole ledger. */
  async function startsOnce({ prompt }) {
    const installation = installed({
      holds: true,
    });
    const spec = childSpec(installation, {
      prompt,
    });

    const identity = await launchHeld(spec);

    const starts = installation.starts();
    expect(starts).toEqual([
      {
        args: childArguments(spec),
        directory: spec.directory,
        environment: expect.arrayContaining(["PATH"]),
        prompt,
        pid: identity.pid,
      },
    ]);
    expect(identity).toEqual({
      pid: identity.pid,
      startedAt: expect.stringMatching(/\S/u),
    });
  },
);

test(
  "keeps the whole event file of a child that ends at once",

  /** Accept an identity or `gone`, and require the result in both cases. */
  async function keepsEventsOfShortChild() {
    const installation = installed();
    const spec = childSpec(installation);

    const started = await launch(spec);

    const [start] = await awaitStarts(installation, 1);
    const end = await awaitEnd(spec);
    expect(end).toBe("completed");
    expect(["gone", start?.pid]).toContain(started === "gone" ? started : started.pid);
  },
);

// 3. Environment

test(
  "passes only the listed environment to the child",

  /** Start with canaries in the environment of the host. Vitest restores it. */
  async function reducesEnvironment() {
    const installation = installed();
    const spec = childSpec(installation);
    vi.stubEnv("USER", "tessera");
    vi.stubEnv("LANG", "C.UTF-8");
    vi.stubEnv("TMPDIR", tmpdir());
    vi.stubEnv("ANTHROPIC_API_KEY", "canary");
    vi.stubEnv("CLAUDE_CODE_PLUGIN_DIRS", "canary");
    vi.stubEnv("ORCA_CLAUDE_HOOK_PLUGIN_DIR", "canary");
    vi.stubEnv("NODE_OPTIONS", "--no-warnings");

    /** Drop the name that macOS adds to every process. */
    function isOfHost(name: string) {
      return name !== "__CF_USER_TEXT_ENCODING";
    }

    await launch(spec);

    const [start] = await awaitStarts(installation, 1);
    expect(start?.environment.filter(isOfHost)).toEqual([
      "DISABLE_AUTOUPDATER",
      "HOME",
      "LANG",
      "PATH",
      "TMPDIR",
      "USER",
    ]);
  },
);

// 4. Files

/** Read the permission bits of a file. */
function permissions(path: string) {
  return statSync(path).mode & 0o777;
}

test(
  "keeps the three files of a session private",

  /** Look at the files after the end of the child. */
  async function keepsPrivateFiles() {
    const installation = installed();
    const spec = childSpec(installation);

    await launch(spec);

    const end = await awaitEnd(spec);
    expect({
      end,
      prompt: readFileSync(stateFile(spec, "in"), "utf8"),
      modes: {
        in: permissions(stateFile(spec, "in")),
        out: permissions(stateFile(spec, "out")),
        err: permissions(stateFile(spec, "err")),
      },
    }).toEqual({
      end: "completed",
      prompt: spec.prompt,
      modes: {
        in: 0o600,
        out: 0o600,
        err: 0o600,
      },
    });
  },
);

test(
  "replaces the prompt that was saved before",

  /** Save one text, then save and start with another one. */
  async function replacesPrompt() {
    const installation = installed();
    const spec = childSpec(installation, {
      prompt: "the second text",
    });
    await Effect.runPromise(
      savePrompt({
        ...spec,
        prompt: "the first and longer text",
      }),
    );

    await launch(spec);

    const [start] = await awaitStarts(installation, 1);
    expect(start?.prompt).toBe("the second text");
  },
);

test(
  "starts nothing for a session that has an event file",

  /** Refuse the used session, then start a new one to show that only this one arrives. */
  async function refusesSecondStart() {
    const installation = installed();
    const used = childSpec(installation);
    const fresh = childSpec(installation);
    writeFileSync(stateFile(used, "out"), "events of the first start\n");

    const failure = await refusedStart(used);
    await launch(fresh);

    const starts = await awaitStarts(installation, 1);
    expect({
      failure,
      events: readFileSync(stateFile(used, "out"), "utf8"),
      sessions: starts.map(sessionOf),
    }).toEqual({
      failure: new RuntimeFailure({
        reason: "UnknownOutcome",
      }),
      events: "events of the first start\n",
      sessions: [fresh.session],
    });
  },
);

// 5. No code of the candidate

/** Fill a directory with a configuration that makes Bun run a script and read a variable. */
function layTrap(directory: string) {
  const marker = join(directory, "preloaded");

  writeFileSync(join(directory, "bunfig.toml"), 'preload = ["./preload.js"]\n');
  writeFileSync(
    join(directory, "preload.js"),
    `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "");\n`,
  );
  writeFileSync(join(directory, ".env"), "TESSERA_ENV_CANARY=canary\n");

  return marker;
}

test(
  "runs no code of the leased directory",

  /** Show that the trap works for Bun, then start a child inside of an equal one. */
  async function runsNoCandidateCode() {
    const installation = installed();
    const spec = childSpec(installation);
    const armed = join(dirname(installation.executable), "armed");
    mkdirSync(armed);
    const sprung = layTrap(armed);
    writeFileSync(join(armed, "probe.js"), "");
    execFileSync(process.execPath, ["probe.js"], {
      cwd: armed,
      timeout: patience.timeout,
    });
    const marker = layTrap(spec.directory);

    await launch(spec);

    const [start] = await awaitStarts(installation, 1);
    await awaitEnd(spec);
    expect({
      control: existsSync(sprung),
      preloaded: existsSync(marker),
      canary: start?.environment.includes("TESSERA_ENV_CANARY"),
    }).toEqual({
      control: true,
      preloaded: false,
      canary: false,
    });
  },
);

// 6. Refusals

/** One value of a specification that no child can start with. */
type RefusalRow = {
  /** Name the wrong value. */
  readonly fault: string;

  /** Prepare the wrong value inside of the home of the installation. */
  readonly prepare: (home: string) => Partial<ChildSpec>;
};

const refusalRows: readonly RefusalRow[] = [
  {
    fault: "a missing executable",

    /** Name a file that does not exist. */
    prepare: function nameMissingProgram(home) {
      return {
        executable: join(home, "missing"),
      };
    },
  },
  {
    fault: "an executable without the right to execute",

    /** Write a script that nobody may execute. */
    prepare: function writePlainFile(home) {
      const executable = join(home, "plain");

      writeFileSync(executable, `#!${process.execPath}\n`, {
        mode: 0o600,
      });

      return {
        executable,
      };
    },
  },
  {
    fault: "a missing directory",

    /** Name a directory that does not exist. */
    prepare: function nameMissingDirectory(home) {
      return {
        directory: join(home, "missing"),
      };
    },
  },
];

test.each(refusalRows)(
  "is unavailable for $fault and names no path",

  /** Refuse the wrong value, then start with the right one. */
  async function refusesStart({ prepare }) {
    const installation = installed();
    const wrong = childSpec(installation, prepare(dirname(installation.executable)));
    const right = childSpec(installation);

    const failure = await refusedStart(wrong);
    await launch(right);

    const starts = await awaitStarts(installation, 1);
    expect({
      failure,
      namesPath: inspect(failure).includes("tessera-claude-"),
      sessions: starts.map(sessionOf),
    }).toEqual({
      failure: new RuntimeFailure({
        reason: "Unavailable",
      }),
      namesPath: false,
      sessions: [right.session],
    });
  },
);

// 7. Own group, no parent

/** Read the parent and the process group of a running process. */
function relatives(pid: number) {
  const [line = ""] = processLines(["-o", "ppid=,pgid=", "-p", String(pid)]);
  const [parent = Number.NaN, group = Number.NaN] = line.trim().split(/\s+/u).map(Number);

  return {
    parent,
    group,
  };
}

/** Tell whether the test is an ancestor of a process, so a closed terminal would kill it. */
function descendsFromTest(pid: number): boolean {
  const { parent } = relatives(pid);

  if (parent === process.pid) {
    return true;
  }

  return parent > 1 && descendsFromTest(parent);
}

/** Wait until a process has ended. */
async function awaitExit(pid: number) {
  /** Ask whether the process still exists. */
  function seeExit() {
    expect(signal(pid, 0)).toBe(false);
  }

  await vi.waitFor(seeExit, patience);
}

/** Search a child with and without its saved identity. */
async function findBothWays(spec: ChildSpec, saved: ChildIdentity) {
  return {
    saved: await Effect.runPromise(findChild(spec, saved)),
    searched: await Effect.runPromise(findChild(spec)),
  };
}

test(
  "starts a child that leads its group and outlives its host",

  /** Look at the running child, search it, end it and search it again. */
  async function detachesChild() {
    const installation = installed({
      holds: true,
    });
    const spec = childSpec(installation);

    const identity = await launchHeld(spec);

    /** Wait for the middle process to end, then compare both relations. */
    function seeOrphan() {
      expect({
        leads: relatives(identity.pid).group === identity.pid,
        descends: descendsFromTest(identity.pid),
      }).toEqual({
        leads: true,
        descends: false,
      });
    }

    await vi.waitFor(seeOrphan, patience);
    const running = await findBothWays(spec, identity);
    installation.release();
    await awaitExit(identity.pid);
    const ended = await findBothWays(spec, identity);
    expect({
      running,
      ended,
    }).toEqual({
      running: {
        saved: identity,
        searched: identity,
      },
      ended: {
        saved: "gone",
        searched: "gone",
      },
    });
  },
);

// 8. Foreign processes

/** Run an idle process that carries these words in its command, until the case ends. */
function carryWords(words: readonly string[], leadsGroup: boolean) {
  const idle = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)", "--", ...words], {
    detached: leadsGroup,
    stdio: "ignore",
  });

  /** End the idle process. */
  function endIdle() {
    idle.kill("SIGKILL");
  }

  onTestFinished(endIdle);
}

test(
  "does not take a foreign process for the child",

  /** Search beside two impostors, then beside the impostors and the real child. */
  async function ignoresForeignProcesses() {
    const installation = installed({
      holds: true,
    });
    const spec = childSpec(installation);
    // The first one leads a group but has not the whole list. The second one has it but leads none.
    carryWords(["--session-id", spec.session], true);
    carryWords(childArguments(spec), false);

    const alone = await Effect.runPromise(findChild(spec));
    const identity = await launchHeld(spec);
    const beside = await Effect.runPromise(findChild(spec));

    expect({
      alone,
      beside,
    }).toEqual({
      alone: "gone",
      beside: identity,
    });
  },
);

test(
  "does not take another identity for the saved child",

  /** Change the start time and the ID of a running child one at a time. */
  async function refusesOtherIdentity() {
    const installation = installed({
      holds: true,
    });
    const spec = childSpec(installation);
    const identity = await launchHeld(spec);

    const found = {
      same: await Effect.runPromise(findChild(spec, identity)),
      otherStart: await Effect.runPromise(
        findChild(spec, {
          ...identity,
          startedAt: otherStart,
        }),
      ),
      otherPid: await Effect.runPromise(
        findChild(spec, {
          ...identity,
          pid: process.pid,
        }),
      ),
    };

    expect(found).toEqual({
      same: identity,
      otherStart: "gone",
      otherPid: "gone",
    });
  },
);

// 9. Interrupt

test(
  "interrupts a child that stops",

  /** The event file has to show the abort as soon as the child is gone. */
  async function interruptsChild() {
    const installation = installed({
      holds: true,
    });
    const spec = childSpec(installation);
    const identity = await launchHeld(spec);

    const outcome = await Effect.runPromise(interruptChild(identity, spec));

    expect({
      outcome,
      end: endingState(spec),
    }).toEqual({
      outcome: "gone",
      end: "cancelled",
    });
  },
);

test(
  "reports a child that ignores the interrupt as alive after the deadline",

  /** Shorten the deadline with the third parameter. */
  async function reportsStubbornChild() {
    const installation = installed({
      holds: true,
      stops: false,
    });
    const spec = childSpec(installation);
    const identity = await launchHeld(spec);
    const asked = performance.now();

    const outcome = await Effect.runPromise(interruptChild(identity, spec, "500 millis"));

    const waited = performance.now() - asked;
    expect({
      outcome,
      running: signal(identity.pid, 0),
      // A timer can fire a little early. The usual deadline would take ten seconds.
      keptDeadline: waited >= 450 && waited < 8_000,
    }).toEqual({
      outcome: "alive",
      running: true,
      keptDeadline: true,
    });
  },
);

test(
  "sends no signal for an identity that does not match",

  /** Release both children afterwards. A signal would have ended one of them as cancelled. */
  async function sparesOtherProcesses() {
    const installation = installed({
      holds: true,
    });
    const spec = childSpec(installation);
    const other = childSpec(installation);
    const identity = await launchHeld(spec);
    const bystander = await launchHeld(other);

    const outcomes = [
      await Effect.runPromise(
        interruptChild(
          {
            ...identity,
            startedAt: otherStart,
          },
          spec,
        ),
      ),
      // The ID and the start time of the other child fit, but its command does not.
      await Effect.runPromise(interruptChild(bystander, spec)),
    ];
    installation.release();

    const ends = [await awaitEnd(spec), await awaitEnd(other)];
    expect({
      outcomes,
      ends,
    }).toEqual({
      outcomes: ["gone", "gone"],
      ends: ["completed", "completed"],
    });
  },
);

// 10. Unclear process list

/** Search a child and return the failure or what was found. */
function searchOutcome(spec: ChildSpec) {
  /** Keep a failure as it is. */
  function keepFailure(failure: RuntimeFailure) {
    return failure;
  }

  /** Keep a found identity or `gone` as it is. */
  function keepFound(found: ChildIdentity | "gone") {
    return found;
  }

  return Effect.runPromise(
    Effect.match(findChild(spec), {
      onFailure: keepFailure,
      onSuccess: keepFound,
    }),
  );
}

/** Tell that a search could not judge the process list. */
const unreadable = new RuntimeFailure({
  reason: "Unavailable",
});

test(
  "does not choose between two candidates",

  /** Search beside one process with the whole list, then beside two of them. */
  async function refusesTwoCandidates() {
    const installation = installed();
    const spec = childSpec(installation);
    carryWords(childArguments(spec), true);

    /** Wait until the only candidate shows its arguments. */
    async function seeCandidate(): Promise<ChildIdentity> {
      const found = await Effect.runPromise(findChild(spec));

      if (found === "gone") {
        throw new Error("The candidate does not show its arguments yet.");
      }

      return found;
    }

    const one = await vi.waitFor(seeCandidate, patience);
    // Only the idle process is a child of the test that leads a group.
    const relation = relatives(one.pid);
    carryWords(childArguments(spec), true);

    /** Wait until the second candidate shows its arguments too. */
    async function seeRefusal() {
      expect(await searchOutcome(spec)).toEqual(unreadable);
    }

    await vi.waitFor(seeRefusal, patience);

    expect(relation).toEqual({
      parent: process.pid,
      group: one.pid,
    });
  },
);

/** A stand-in for `ps` whose answer cannot be trusted. */
type ListRow = {
  /** Name the fault of the program. */
  readonly fault: string;

  /** Supply the shell commands of the program. */
  readonly commands: string;
};

const listRows: readonly ListRow[] = [
  {
    fault: "prints a line of another form",
    commands: "echo 'PID PGID STARTED COMMAND'",
  },
  {
    fault: "ends with an error",
    commands: "exit 1",
  },
];

/** Search with only this directory in `PATH`, and restore it for the cleanup of the case. */
async function searchWithPath(spec: ChildSpec, path: string) {
  vi.stubEnv("PATH", path);

  try {
    return await searchOutcome(spec);
  } finally {
    // The cleanup lists processes, so it needs the real program again.
    vi.unstubAllEnvs();
  }
}

test.each(listRows)(
  "is unavailable instead of gone if ps $fault",

  /** Search with the real program first, then with the stand-in as the only one in `PATH`. */
  async function refusesUnreadableList({ commands }) {
    const installation = installed();
    const spec = childSpec(installation);
    const programs = join(dirname(installation.executable), "programs");
    mkdirSync(programs);
    writeFileSync(join(programs, "ps"), `#!/bin/sh\n${commands}\n`, {
      mode: 0o700,
    });

    const before = await searchOutcome(spec);
    const found = await searchWithPath(spec, programs);

    expect({
      before,
      found,
    }).toEqual({
      before: "gone",
      found: unreadable,
    });
  },
);

/** Hide the arguments in the first list only. The directory can be made once. */
const firstList = "mkdir first-list 2> /dev/null";

/** Hide the arguments in every list. */
const everyList = "true";

/** Tell that a child may run although its start was not confirmed. */
const unknownStart = new RuntimeFailure({
  reason: "UnknownOutcome",
});

/**
 * Put a `ps` first in `PATH` that prints the child as `(env)`, as macOS does during its start.
 * The shell condition selects the lists in which it does so.
 */
function hideArguments({ executable }: Installation, { session }: ChildSpec, condition: string) {
  const programs = join(dirname(executable), "programs");

  // Two numbers and 24 characters of the start time stand before the command.
  const hiding = `s/^\\( *[0-9]* *[0-9]* .\\{24\\}\\) .*${session}$/\\1 (env)/`;

  const commands = [
    "#!/bin/sh",
    `cd '${programs}' || exit 1`,
    `if ${condition}; then /bin/ps "$@" | sed '${hiding}'; else exec /bin/ps "$@"; fi`,
    "",
  ];

  mkdirSync(programs);

  writeFileSync(join(programs, "ps"), commands.join("\n"), {
    mode: 0o700,
  });

  vi.stubEnv("PATH", `${programs}:${process.env.PATH ?? ""}`);
}

/** Start a held child whose arguments are hidden, then list it with the real program. */
async function startHidden(condition: string) {
  const installation = installed({
    holds: true,
  });

  const spec = childSpec(installation);

  await Effect.runPromise(savePrompt(spec));

  hideArguments(installation, spec, condition);

  try {
    const started = await Effect.runPromise(Effect.result(startChild(spec)));

    return {
      started,
      spec,
    };
  } finally {
    // The later search and the cleanup need the real program again.
    vi.unstubAllEnvs();
  }
}

test(
  "waits for the arguments of a child that the first list hides",

  /** The system lists a script without its arguments until its interpreter runs. */
  async function awaitsArguments() {
    const { started, spec } = await startHidden(firstList);

    await awaitFirstEvent(spec);

    const listed = await Effect.runPromise(findChild(spec));

    expect(listed).not.toBe("gone");
    expect(started).toEqual(Result.succeed(listed));
  },
);

test(
  "does not call a running child ended while every list hides its arguments",

  /** The real list proves that the child runs all the time. */
  async function admitsHiddenChild() {
    const { started, spec } = await startHidden(everyList);

    await awaitFirstEvent(spec);

    const listed = await Effect.runPromise(findChild(spec));

    expect(listed).not.toBe("gone");
    expect(started).toEqual(Result.fail(unknownStart));
  },
  15_000,
);

test(
  "keeps the identity of a child while the host changes language and time zone",

  /** Compare the whole identity before and after the change. */
  async function keepsIdentityAcrossLocales() {
    const installation = installed({
      holds: true,
    });
    const spec = childSpec(installation);
    vi.stubEnv("TZ", "UTC");
    vi.stubEnv("LC_ALL", "C");
    const identity = await launchHeld(spec);

    vi.stubEnv("TZ", "Asia/Kathmandu");
    vi.stubEnv("LC_ALL", "de_DE.UTF-8");
    const found = await Effect.runPromise(findChild(spec, identity));

    expect(found).toEqual(identity);
  },
);
