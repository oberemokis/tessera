import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type * as OperatingSystem from "node:os";
import { homedir, tmpdir, userInfo } from "node:os";
import { delimiter, join, relative } from "node:path";
import { inspect } from "node:util";
import { Effect } from "effect";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { sha256 } from "../digest.ts";
import { startDedicatedService } from "./opencode-dedicated.ts";
import { compiledPath, recordPath } from "./route-fixture.ts";
import { RuntimeFailure } from "./runtime.ts";

vi.mock(
  "node:os",
  /** Let a test choose the home of the current user, so that the real one stays out of it. */
  async function chooseUserHome(load) {
    const os = await load<typeof OperatingSystem>();

    return {
      ...os,
      homedir: vi.fn(os.homedir),
      userInfo: vi.fn(os.userInfo),
    };
  },
);

/** Supply what one start needs. */
type Plan = Parameters<typeof startDedicatedService>[0];

/** Receive the running service of one start. */
type Started = Effect.Success<ReturnType<typeof startDedicatedService>>;

/** Hold the directories of one disposable service. */
type Layout = {
  /** The temporary root of everything below. */
  readonly base: string;

  /** The checkout that the service would open. */
  readonly checkout: string;

  /** The working directory of the service. */
  readonly directory: string;

  /** The compiled settings directory. */
  readonly settings: string;

  /** The data directory of the service. */
  readonly data: string;

  /** The private home of the service. */
  readonly home: string;

  /** The program that stands for the service. */
  readonly command: string;

  /** The file in which the program says what it got. */
  readonly report: string;
};

/** Say what the program that stands for the service got at its start. */
type Report = {
  /** The process ID of the program. */
  readonly pid: number;

  /** The arguments of the program. */
  readonly args: readonly string[];

  /** The working directory of the program. */
  readonly directory: string;

  /** The environment of the program. */
  readonly environment: Readonly<Record<string, string>>;
};

/** The bytes of the compiled settings. The comment separates them from their decoded value. */
const compiledSettings = '// Compiled by Tessera.\n{ "update": "disable" }\n';

/** The temporary roots that the current test created. */
const layouts: Layout[] = [];

/** The process still exists. */
function isAlive(pid: number) {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
}

/** Read what the program got. */
function readReport({ report }: Layout): Report {
  return JSON.parse(readFileSync(report, "utf8"));
}

/** Kill a process that still runs. */
function killLeft(pid: number) {
  // Zero and negative numbers would name whole groups of processes.
  const isLeft = pid > 0 && isAlive(pid);

  if (isLeft) {
    process.kill(pid, "SIGKILL");
  }
}

/** Kill a program of the layout that a failed test left behind. */
function killLeftProgram(layout: Layout) {
  if (!existsSync(layout.report)) {
    return;
  }

  killLeft(readReport(layout).pid);
}

/** Locate the file in which a program names the child that it leaves behind. */
function childPath({ data }: Layout) {
  return join(data, "child.pid");
}

/** Read the child that the program left behind. */
function readChild(layout: Layout) {
  return Number(readFileSync(childPath(layout), "utf8"));
}

/** Kill the child that a program of the layout left behind. */
function killLeftChild(layout: Layout) {
  if (!existsSync(childPath(layout))) {
    return;
  }

  killLeft(readChild(layout));
}

/** Kill every process that still runs, remove every temporary directory and restore variables. */
function cleanUp() {
  vi.unstubAllEnvs();

  vi.mocked(homedir).mockReset();

  vi.mocked(userInfo).mockReset();

  for (const layout of layouts.splice(0)) {
    killLeftProgram(layout);

    killLeftChild(layout);

    rmSync(layout.base, {
      recursive: true,
      force: true,
    });
  }
}

afterEach(cleanUp);

/** Give the statement that prints the address as the service does in its standard input mode. */
function addressStatement(url: string) {
  return `console.log(JSON.stringify({ url: ${JSON.stringify(url)} }));`;
}

/** Print one address and end when standard input ends. */
function servingProgram(url: string = "http://127.0.0.1:4096") {
  return `
    ${addressStatement(url)}
    process.stdin.resume();
    process.stdin.on("end", () => process.exit(0));
  `;
}

/** Print the address and end neither on the end of input nor on a polite signal. */
const stubbornProgram = `
  ${addressStatement("http://127.0.0.1:4096")}
  process.stdin.resume();
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
`;

/** Stay alive without an address until the input ends. */
const silentProgram = `
  process.stdin.resume();
  process.stdin.on("end", () => process.exit(0));
`;

/** Write more messages than a pipe can hold, and only then print the address. */
const talkativeProgram = `
  let left = Buffer.alloc(1024 * 1024, "x");

  while (left.length > 0) {
    left = left.subarray(require("node:fs").writeSync(2, left));
  }

  ${servingProgram()}
`;

/** Change the compiled settings and only then print the address. */
const rewritingProgram = `
  writeFileSync(process.env.OPENCODE_CONFIG_DIR + "/opencode.jsonc", "{}");
  ${servingProgram()}
`;

/** Remove the checkout, which lies beside the data directory, and only then print the address. */
const removingProgram = `
  require("node:fs").rmdirSync(process.env.XDG_DATA_HOME + "/../checkout");
  ${servingProgram()}
`;

/** Leave a marker in the data directory. */
const markStatement = 'writeFileSync(process.env.XDG_DATA_HOME + "/marker", "");';

/** Let the program end without its child, and name the child so that a test can find it. */
const keepChildStatement = `
  child.unref();
  writeFileSync(process.env.XDG_DATA_HOME + "/child.pid", String(child.pid));
`;

/** Print the address and leave a marker only when the input ends. */
const markingProgram = `
  ${addressStatement("http://127.0.0.1:4096")}
  process.stdin.resume();
  process.stdin.on("end", () => {
    ${markStatement}
    process.exit(0);
  });
`;

/** Print the address, then more output than a pipe can hold, and only then leave a marker. */
const floodingProgram = `
  const { writeSync } = require("node:fs");

  // A direct write waits for the reader, while the stream of Node would keep the rest in memory.
  writeSync(1, JSON.stringify({ url: "http://127.0.0.1:4096" }) + "\\n");

  let left = Buffer.alloc(2 * 1024 * 1024, "x");

  while (left.length > 0) {
    left = left.subarray(writeSync(1, left));
  }

  ${markStatement}
  process.stdin.resume();
  process.stdin.on("end", () => process.exit(0));
`;

/** Leave a child behind that only holds the output of the program. */
const leavingProgram = `
  const child = require("node:child_process").spawn("/bin/sleep", ["20"], {
    detached: true,
    stdio: ["ignore", "inherit", "ignore"],
  });

  ${keepChildStatement}
  ${servingProgram()}
`;

/**
 * Write to the standard output until that fails, and only then to the standard error. Leave a marker
 * once both fail. The shell lives to do so only because it ignores `SIGPIPE`.
 */
const writeUntilClosed = `
  trap "" PIPE

  while echo x || echo x >&2; do
    sleep 0.1
  done

  : > "$XDG_DATA_HOME/marker"
`;

/** Print the address and leave a child behind that writes to both outputs of the program. */
const writingProgram = `
  ${servingProgram()}
  const child = require("node:child_process").spawn(
    "/bin/sh",
    ["-c", ${JSON.stringify(writeUntilClosed)}],
    { detached: true, stdio: ["ignore", "inherit", "inherit"] },
  );

  ${keepChildStatement}
`;

/** Write the program, which first reports what it got and then runs the given statements. */
function writeProgram({ command, report }: Layout, statements: string) {
  const text = `#!${process.execPath}
const { writeFileSync } = require("node:fs");

writeFileSync(
  ${JSON.stringify(report)},
  JSON.stringify({
    pid: process.pid,
    args: process.argv.slice(2),
    directory: process.cwd(),
    environment: process.env,
  }),
);

// No program of a failed test stays for good.
setTimeout(() => process.exit(1), 30000).unref();

${statements}
`;

  writeFileSync(command, text);

  chmodSync(command, 0o755);
}

/** Create the directories of one service, its compiled settings and its program. */
function createLayout(statements: string = servingProgram()): Layout {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "tessera-dedicated-")));

  const layout = {
    base,
    checkout: join(base, "checkout"),
    directory: join(base, "work"),
    settings: join(base, "settings"),
    data: join(base, "data"),
    home: join(base, "home"),
    command: join(base, "program"),
    report: join(base, "report.json"),
  };

  layouts.push(layout);

  for (const path of [
    layout.checkout,
    layout.directory,
    layout.settings,
    layout.data,
    layout.home,
  ]) {
    mkdirSync(path);
  }

  writeFileSync(compiledPath(layout), compiledSettings);

  writeProgram(layout, statements);

  return layout;
}

/** Create one more directory below a directory of a layout. */
function createBelow(parent: string, name: string) {
  const path = join(parent, name);

  mkdirSync(path);

  return path;
}

/**
 * List PATH entries that lie in the checkout or can mean a directory of it: one below it, a relative
 * one, an empty one and a link of the checkout that leads out of it.
 */
function checkoutEntries({ base, checkout }: Layout) {
  const tools = createBelow(checkout, "tools");

  const outside = join(base, "outside-tools");

  const link = join(checkout, "linked-tools");

  mkdirSync(outside);

  symlinkSync(outside, link);

  return [tools, "tools", ".", "", link];
}

/** Ask whether the program of the layout runs now. */
function isProgramRunning(layout: Layout) {
  return isAlive(readReport(layout).pid);
}

/** Plan one start with synthetic secrets in the environment of the parent. */
function planFor({ command, checkout, directory, settings, data, home }: Layout): Plan {
  return {
    command,
    checkout,
    directory,
    settings,
    data,
    home,
    environment: {
      PATH: "/usr/bin:/bin",
      OPENCODE_PASSWORD: "synthetic-password",
      OPENCODE_SERVER_PASSWORD: "synthetic-server-password",
      GITHUB_TOKEN: "synthetic-token",
      PROBE_KEY: "synthetic-probe-key",
      OTHER_KEY: "synthetic-other-key",
    },
    variables: ["PROBE_KEY", "OTHER_KEY"],
  };
}

/** Start the service of a plan and give up after a limit, so that a hanging start fails. */
function boundedStart(plan: Plan) {
  return Effect.timeout(startDedicatedService(plan), "10 seconds");
}

/** Start the service, look at it while its scope is open, and close the scope. */
function withService<A>(plan: Plan, look: (started: Started) => A) {
  return Effect.runPromise(Effect.scoped(Effect.map(boundedStart(plan), look)));
}

/** Give the failure of a start that must not succeed. */
function failedStart(plan: Plan) {
  return Effect.runPromise(Effect.scoped(Effect.flip(boundedStart(plan))));
}

/** Keep nothing of a control start. */
function ignoreService() {}

/** Keep the host of the address. */
function hostOf({ baseUrl }: Started) {
  return new URL(baseUrl).host;
}

/** Keep the named service. */
function serviceOf({ service }: Started) {
  return service;
}

/** Locate the directory for temporary files that the start keeps in the data directory. */
function temporaryPath({ data }: Layout) {
  return join(data, "tmp");
}

/** Locate the marker that a program leaves in the data directory. */
function markerPath({ data }: Layout) {
  return join(data, "marker");
}

/** Read the record of the start. */
function readRecord(layout: Layout) {
  return JSON.parse(readFileSync(recordPath(layout), "utf8"));
}

/** Pair the process of one start with the process that its record names. */
type Processes = {
  /** The process ID of the started service. */
  readonly started: number;

  /** The process ID that the record of the start names. */
  readonly recorded: number;
};

/** Read the started and the recorded process while the service runs. */
function processesOf(layout: Layout) {
  /** Pair the process of the service with the one that the record names. */
  return function readProcesses({ service }: Started): Processes {
    return {
      started: service.pid,
      recorded: readRecord(layout).pid,
    };
  };
}

/** Read the record while the service runs. */
function openRecord(layout: Layout) {
  /** Read the record while the scope is open. */
  return function readOpenRecord() {
    return readRecord(layout);
  };
}

/** The program of the layout begins to report within a bounded time. */
async function expectReportAppears({ report }: Layout) {
  /** Ask whether the program has begun to report. */
  function hasReport() {
    return existsSync(report);
  }

  await expect
    .poll(hasReport, {
      timeout: 5000,
    })
    .toBe(true);
}

/** Keep one deadline that a start asked for. */
type Deadline = {
  /** Give the requested limit. */
  readonly milliseconds: number;

  /** End the deadline at the moment that the test chooses. */
  readonly controller: AbortController;
};

/**
 * Replace the deadlines of this process by ones that only the test ends. The end of the test gives
 * the real ones back.
 * @returns The deadlines that were asked for, in their order.
 */
function holdDeadlines() {
  const deadlines: Deadline[] = [];

  /** Keep the requested limit and give a signal without a timer. */
  function holdDeadline(milliseconds: number) {
    const controller = new AbortController();

    deadlines.push({
      milliseconds,
      controller,
    });

    return controller.signal;
  }

  const held = vi.spyOn(AbortSignal, "timeout").mockImplementation(holdDeadline);

  /** Give the real deadlines back, also after a failed assertion. */
  function restoreDeadlines() {
    held.mockRestore();
  }

  onTestFinished(restoreDeadlines);

  return deadlines;
}

/** Let one held deadline pass. */
function passDeadline({ controller }: Deadline) {
  controller.abort();
}

/** Keep the requested limit of a deadline. */
function limitOf({ milliseconds }: Deadline) {
  return milliseconds;
}

/** The start asked for exactly one limit of 15 seconds. */
function expectAddressLimit(limits: readonly number[]) {
  expect(limits).toStrictEqual([15000]);
}

/** The record names this checkout. */
function expectRecordedCheckout(record: unknown, checkout: string) {
  expect(record).toHaveProperty("checkout", checkout);
}

/** The program of the layout ends within a bounded time. */
async function expectGone(layout: Layout) {
  const { pid } = readReport(layout);

  /** Ask whether the program still exists. */
  function stillAlive() {
    return isAlive(pid);
  }

  await expect
    .poll(stillAlive, {
      timeout: 5000,
    })
    .toBe(false);
}

/** A program or its child leaves the marker of the layout within a bounded time. */
async function expectMarkerAppears(layout: Layout) {
  /** Ask whether the marker exists. */
  function hasMarker() {
    return existsSync(markerPath(layout));
  }

  await expect
    .poll(hasMarker, {
      timeout: 5000,
    })
    .toBe(true);
}

/** The start failed for this reason. */
function expectFailure(failure: unknown, reason: RuntimeFailure["reason"]) {
  expect(failure).toBeInstanceOf(RuntimeFailure);

  expect(failure).toHaveProperty("reason", reason);
}

/** The plan was refused as unavailable and its program never ran. */
function expectRefusedBeforeStart(failure: unknown, ran: boolean) {
  expectFailure(failure, "Unavailable");

  expect(ran).toBe(false);
}

/** The program of the layout ran. */
function expectStarted({ report }: Layout) {
  expect(existsSync(report)).toBe(true);
}

/** The data directory holds a record of the start or none. */
function expectRecorded(layout: Layout, recorded: boolean) {
  expect(existsSync(recordPath(layout))).toBe(recorded);
}

/** The failure repeats none of these texts. */
function expectWithheld(failure: unknown, secrets: readonly string[]) {
  const described = inspect(failure, {
    depth: 10,
  });

  for (const secret of secrets) {
    expect(described).not.toContain(secret);
  }
}

/** The service is reached at this host. */
function expectHost(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** Read the scheme, the user and the password from a basic authorization header. */
function passwordOf(authorization: string) {
  const [scheme, encoded = ""] = authorization.split(" ");

  const credentials = Buffer.from(encoded, "base64").toString("utf8");

  const separator = credentials.indexOf(":");

  return {
    scheme,
    user: credentials.slice(0, separator),
    password: credentials.slice(separator + 1),
  };
}

/** The client sends in the basic scheme the fixed user and the fresh password of the program. */
function expectSentPassword(sent: ReturnType<typeof passwordOf>, seen: string | undefined) {
  expect(sent.scheme).toBe("Basic");

  expect(sent.user).toBe("opencode");

  expect(sent.password).toMatch(/^[A-Za-z0-9_-]{43}$/u);

  expect(seen).toBe(sent.password);
}

/** The two starts have their own passwords. */
function expectOtherPassword(later: string, earlier: string) {
  expect(later).not.toBe(earlier);
}

/** The program got the standard input mode, a free loopback port and its own directory. */
function expectLaunch({ args, directory }: Report, layout: Layout) {
  expect(args).toStrictEqual(["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"]);

  expect(directory).toBe(layout.directory);
}

/** The program got its own places and the named variables, but no secret of the parent. */
function expectOwnEnvironment({ environment }: Report, layout: Layout) {
  expect(environment).toMatchObject({
    HOME: layout.home,
    XDG_DATA_HOME: layout.data,
    OPENCODE_CONFIG_DIR: layout.settings,
    PROBE_KEY: "synthetic-probe-key",
    OTHER_KEY: "synthetic-other-key",
  });

  expect(environment).not.toHaveProperty("GITHUB_TOKEN");

  expect(environment).not.toHaveProperty("OPENCODE_PASSWORD");
}

/** The result names exactly the started process and the places of the plan. */
function expectService(observed: Started["service"], pid: number, layout: Layout) {
  expect(observed).toStrictEqual({
    pid,
    settings: layout.settings,
    data: layout.data,
    home: layout.home,
  });
}

/** The record holds exactly these fields. */
function expectRecord(observed: unknown, expected: object) {
  expect(observed).toStrictEqual(expected);
}

/** Each record names its own start, and the two processes differ. */
function expectOwnRecords(first: Processes, second: Processes) {
  expect(first.recorded).toBe(first.started);

  expect(second.recorded).toBe(second.started);

  expect(second.started).not.toBe(first.started);
}

/** The target of the former link keeps its bytes, and the record is a file of its own. */
function expectReplacedLink(path: string, target: string, content: string) {
  expect(readFileSync(target, "utf8")).toBe(content);

  expect(lstatSync(path).isSymbolicLink()).toBe(false);
}

/** The program got only variables that the plan explains, and not the secret of this process. */
function expectExplainedVariables({ environment }: Report) {
  const explained = [
    "PATH",
    "PROBE_KEY",
    "OTHER_KEY",
    "HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
    "TMPDIR",
    "TMP",
    "TEMP",
    "OPENCODE_CONFIG_DIR",
    "OPENCODE_CONFIG_PROJECT_DISABLE",
    "OPENCODE_DISABLE_CLAUDE_CODE",
    "OPENCODE_FILEWATCHER_DISABLE",
    "OPENCODE_SERVER_PASSWORD",
    // macOS adds this one to a process by itself.
    "__CF_USER_TEXT_ENCODING",
  ];

  /** Nothing in the plan accounts for the variable. */
  function isUnexplained(name: string) {
    return !explained.includes(name);
  }

  expect(Object.keys(environment).filter(isUnexplained)).toStrictEqual([]);

  expect(environment).toHaveProperty("PROBE_KEY", "synthetic-probe-key");
}

/** The start ended well before the deadline of 15 seconds for an address. */
function expectBeforeDeadline(milliseconds: number) {
  expect(milliseconds).toBeLessThan(10000);
}

/** The program ran while its scope was open. */
function expectRunning(running: boolean) {
  expect(running).toBe(true);
}

/** The program had ended. */
function expectStopped(running: boolean) {
  expect(running).toBe(false);
}

/** The program got exactly this PATH, or none, beside a named variable that arrives anyway. */
function expectSearchPath({ environment }: Report, expected: string | undefined) {
  expect(environment).toHaveProperty("PROBE_KEY", "synthetic-probe-key");

  expect(environment.PATH).toBe(expected);
}

/** The program got only its own temporary directory, which exists and is private. */
function expectTemporaryDirectory({ environment }: Report, layout: Layout) {
  const own = temporaryPath(layout);

  expect(environment).toMatchObject({
    TMPDIR: own,
    TMP: own,
    TEMP: own,
  });

  expect(statSync(own).mode & 0o777).toBe(0o700);
}

/** The program used the temporary directory that was there, and the file in it is unchanged. */
function expectKeptContent({ environment }: Report, path: string, layout: Layout) {
  expect(environment).toHaveProperty("TMPDIR", temporaryPath(layout));

  expect(readFileSync(path, "utf8")).toBe("Synthetic content.");
}

/** The start failed without a known outcome and left no record. */
function expectFailedWithoutRecord(failure: unknown, recorded: boolean) {
  expectFailure(failure, "UnknownOutcome");

  expect(recorded).toBe(false);
}

/** The scope closed well before the child of 20 seconds could end. */
function expectBeforeChildEnds(milliseconds: number) {
  expect(milliseconds).toBeLessThan(10000);
}

/** The program left its marker or none. */
function expectMarker(layout: Layout, marked: boolean) {
  expect(existsSync(markerPath(layout))).toBe(marked);
}

// The stand-in is a script with an interpreter line, which Windows does not run.
describe.skipIf(process.platform === "win32")(
  "startDedicatedService",
  /** Cover the start and the end of one dedicated service. */
  function coverDedicatedService() {
    it.each<{
      /** Name the refused part of the plan. */
      readonly part: string;

      /** Turn the valid plan into the refused one. */
      readonly change: (layout: Layout) => Partial<Plan>;
    }>([
      {
        part: "a relative command path",
        /** Name the program from the directory of this process. */
        change: function relativeCommand({ command }) {
          return {
            command: relative(process.cwd(), command),
          };
        },
      },
      {
        part: "a relative checkout path",
        /** Name the checkout from the directory of this process. */
        change: function relativeCheckout({ checkout }) {
          return {
            checkout: relative(process.cwd(), checkout),
          };
        },
      },
      {
        part: "a relative working directory",
        /** Name the working directory from the directory of this process. */
        change: function relativeDirectory({ directory }) {
          return {
            directory: relative(process.cwd(), directory),
          };
        },
      },
      {
        part: "a relative settings path",
        /** Name the settings from the directory of this process. */
        change: function relativeSettings({ settings }) {
          return {
            settings: relative(process.cwd(), settings),
          };
        },
      },
      {
        part: "a relative data path",
        /** Name the data from the directory of this process. */
        change: function relativeData({ data }) {
          return {
            data: relative(process.cwd(), data),
          };
        },
      },
      {
        part: "a relative home path",
        /** Name the home from the directory of this process. */
        change: function relativeHome({ home }) {
          return {
            home: relative(process.cwd(), home),
          };
        },
      },
      {
        part: "the checkout as working directory",
        /** Work in the checkout itself. */
        change: function workInCheckout({ checkout }) {
          return {
            directory: checkout,
          };
        },
      },
      {
        part: "a working directory in the checkout",
        /** Work below the checkout. */
        change: function workBelowCheckout({ checkout }) {
          return {
            directory: createBelow(checkout, "below"),
          };
        },
      },
      {
        part: "a working directory in the data",
        /** Work below the data directory. */
        change: function workBelowData({ data }) {
          return {
            directory: createBelow(data, "below"),
          };
        },
      },
      {
        part: "a link into the checkout",
        /** Work behind a link whose target lies below the checkout. */
        change: function workThroughLink({ base, checkout }) {
          const target = createBelow(checkout, "below");

          const directory = join(base, "link");

          symlinkSync(target, directory);

          return {
            directory,
          };
        },
      },
      {
        part: "a missing working directory",
        /** Name a directory that nobody has created. */
        change: function workNowhere({ base }) {
          return {
            directory: join(base, "missing"),
          };
        },
      },
      {
        part: "settings in the checkout",
        /** Compile below the checkout, with a readable file so that only the place counts. */
        change: function compileBelowCheckout({ checkout }) {
          const settings = createBelow(checkout, "compiled");

          writeFileSync(
            compiledPath({
              settings,
            }),
            compiledSettings,
          );

          return {
            settings,
          };
        },
      },
      {
        part: "a data directory in the checkout",
        /** Keep the data below the checkout. */
        change: function storeBelowCheckout({ checkout }) {
          return {
            data: createBelow(checkout, "data"),
          };
        },
      },
      {
        part: "a home in the checkout",
        /** Keep the home below the checkout. */
        change: function liveBelowCheckout({ checkout }) {
          return {
            home: createBelow(checkout, "home"),
          };
        },
      },
      {
        part: "a command in the checkout",
        /** Launch a working program that lies below the checkout. */
        change: function launchBelowCheckout(layout) {
          const command = join(layout.checkout, "program");

          writeProgram(
            {
              ...layout,
              command,
            },
            servingProgram(),
          );

          return {
            command,
          };
        },
      },
      {
        part: "a command in a checkout that the plan names through a link",
        /** E-13:AC-04: the program lies in the real checkout, which the plan spells otherwise. */
        change: function launchBelowLinkedCheckout(layout) {
          const command = join(layout.checkout, "program");

          const checkout = join(layout.base, "checkout-link");

          writeProgram(
            {
              ...layout,
              command,
            },
            servingProgram(),
          );

          symlinkSync(layout.checkout, checkout);

          return {
            checkout,
            command,
          };
        },
      },
      {
        part: "a command whose links pass through the checkout",
        /** E-13:AC-04: neither the name of the program nor its last place lies in the checkout. */
        change: function launchAroundCheckout({ base, checkout, command }) {
          const inside = join(checkout, "program-link");

          const outside = join(base, "outer-link");

          symlinkSync(command, inside);

          symlinkSync(inside, outside);

          return {
            command: outside,
          };
        },
      },
      {
        part: "a command named by a link in the checkout",
        /** Name the program by a link that work on the project can point elsewhere. */
        change: function launchThroughCheckout({ checkout, command }) {
          const link = join(checkout, "program-link");

          symlinkSync(command, link);

          return {
            command: link,
          };
        },
      },
      {
        part: "a named OpenCode variable",
        /** Name a variable that decides what the service loads. It has a value, so only its name counts. */
        change: function nameServiceVariable(layout) {
          return {
            environment: {
              ...planFor(layout).environment,
              OPENCODE_CONFIG: "synthetic-config",
            },
            variables: ["OPENCODE_CONFIG"],
          };
        },
      },
      {
        part: "a missing checkout",
        /** Name a checkout that nobody has created. */
        change: function openNowhere({ base }) {
          return {
            checkout: join(base, "missing"),
          };
        },
      },
      {
        part: "a PATH without a safe entry",
        /** Every entry leads into the checkout or can mean a directory of it. */
        change: function searchOnlyCheckout(layout) {
          return {
            environment: {
              ...planFor(layout).environment,
              PATH: checkoutEntries(layout).join(delimiter),
            },
          };
        },
      },
      {
        part: "an absent named variable",
        /** Name a variable that the environment does not hold. */
        change: function nameAbsentVariable() {
          return {
            variables: ["PROBE_KEY", "OTHER_KEY", "ABSENT_KEY"],
          };
        },
      },
      {
        part: "the home of the current user",
        /** Keep the service in the home of whoever starts it. */
        change: function liveInUserHome({ base }) {
          const home = createBelow(base, "user-home");

          vi.mocked(homedir).mockReturnValue(home);

          return {
            home,
          };
        },
      },
      {
        part: "a link to the home of the current user",
        /** Name the same home by another path. */
        change: function linkToUserHome({ base }) {
          const userHome = createBelow(base, "user-home");

          vi.mocked(homedir).mockReturnValue(userHome);

          const home = join(base, "user-home-link");

          symlinkSync(userHome, home);

          return {
            home,
          };
        },
      },
      {
        part: "the home that a link names as that of the current user",
        /** E-13:AC-04: the system can call the home by a link, and the plan by its real path. */
        change: function liveInLinkedUserHome({ base }) {
          const home = createBelow(base, "user-home");

          const userHome = join(base, "user-home-link");

          symlinkSync(home, userHome);

          vi.mocked(homedir).mockReturnValue(userHome);

          return {
            home,
          };
        },
      },
      {
        part: "the account home under another HOME",
        /** E-13:AC-04: a changed `HOME` moves what the system calls home, not the account. */
        change: function liveInAccountHome({ base }) {
          const home = createBelow(base, "account-home");

          vi.mocked(homedir).mockReturnValue(createBelow(base, "user-home"));

          vi.mocked(userInfo).mockReturnValue({
            ...userInfo(),
            homedir: home,
          });

          return {
            home,
          };
        },
      },
      {
        part: "a home beside an unknown account home",
        /** E-13:AC-04: fail once, so that the valid plan afterwards finds the account. */
        change: function hideAccountHome() {
          vi.mocked(userInfo).mockImplementationOnce(
            /** Fail as the system does for a user without an entry. */
            function failAccount() {
              throw new Error("Synthetic failure.");
            },
          );

          return {};
        },
      },
      {
        part: "a home when that of the user is unknown",
        /** Fail once, so that the valid plan afterwards finds the home of the user. */
        change: function hideUserHome() {
          vi.mocked(homedir).mockImplementationOnce(
            /** Fail as the system does for a user without a home. */
            function failHome() {
              throw new Error("Synthetic failure.");
            },
          );

          return {};
        },
      },
      {
        part: "a tmp that leads into the checkout",
        /** Point the temporary directory at a place that work on the project can change. */
        change: function linkTemporaryIntoCheckout({ base, checkout }) {
          const data = createBelow(base, "other-data");

          symlinkSync(createBelow(checkout, "tmp"), join(data, "tmp"));

          return {
            data,
          };
        },
      },
      {
        part: "a tmp that is a file",
        /** Occupy the path of the temporary directory. */
        change: function occupyTemporaryPath({ base }) {
          const data = createBelow(base, "other-data");

          writeFileSync(join(data, "tmp"), "Synthetic content.");

          return {
            data,
          };
        },
      },
    ])(
      "refuse $part before the program runs",
      /** The unchanged plan starts the same program afterwards. */
      async function refusePlanPart({ change }) {
        const layout = createLayout();

        const valid = planFor(layout);

        const failure = await failedStart({
          ...valid,
          ...change(layout),
        });

        const ran = existsSync(layout.report);

        await withService(valid, ignoreService);

        expectRefusedBeforeStart(failure, ran);

        expectStarted(layout);
      },
      30000,
    );

    it(
      "refuse a plan without compiled settings before the program runs",
      /** The same plan starts once the file is back. */
      async function requireCompiledFile() {
        const layout = createLayout();

        const path = compiledPath(layout);

        rmSync(path);

        const failure = await failedStart(planFor(layout));

        const ran = existsSync(layout.report);

        writeFileSync(path, compiledSettings);

        await withService(planFor(layout), ignoreService);

        expectRefusedBeforeStart(failure, ran);

        expectStarted(layout);
      },
      30000,
    );

    it.each<{
      /** Name what happens while the program starts. */
      readonly change: string;

      /** Supply the statements of the program. */
      readonly statements: string;
    }>([
      {
        change: "the settings change",
        statements: rewritingProgram,
      },
      {
        change: "the checkout disappears",
        statements: removingProgram,
      },
    ])(
      "report an unknown outcome when $change during the start",
      /** Nobody can tell what the service loaded or which checkout it serves, so nothing records it. */
      async function refuseChangedPlace({ statements }) {
        const layout = createLayout(statements);

        const control = createLayout();

        const failure = await failedStart(planFor(layout));

        await withService(planFor(control), ignoreService);

        expectFailure(failure, "UnknownOutcome");

        expectRecorded(layout, false);

        expectRecorded(control, true);

        await expectGone(layout);
      },
      30000,
    );

    it.each<{
      /** Name what the program does. */
      readonly behaviour: string;

      /** Supply the statements of the program. */
      readonly statements: string;
    }>([
      {
        behaviour: "prints the address of another host",
        statements: servingProgram("http://192.0.2.10:4096"),
      },
      {
        behaviour: "prints a host name",
        statements: servingProgram("http://localhost:4096"),
      },
      {
        behaviour: "prints an https loopback address",
        statements: servingProgram("https://127.0.0.1:4096"),
      },
      {
        behaviour: "ends without an address",
        statements: "process.exitCode = 1;",
      },
      {
        behaviour: "prints a secret text and fails",
        statements: `
          process.stdout.write("synthetic-secret-output\\n");
          process.stderr.write("synthetic-secret-output\\n");
          process.exitCode = 1;
        `,
      },
    ])(
      "report an unknown outcome when the program $behaviour",
      /** The failure repeats nothing of the program, which is gone afterwards. */
      async function refuseProgram({ statements }) {
        const layout = createLayout(statements);

        const control = createLayout();

        const failure = await failedStart(planFor(layout));

        const admitted = await withService(planFor(control), hostOf);

        expectFailure(failure, "UnknownOutcome");

        expectWithheld(failure, ["synthetic-secret-output", layout.base]);

        expectHost(admitted, "127.0.0.1:4096");

        await expectGone(layout);
      },
      30000,
    );

    it(
      "accept an IPv6 loopback address",
      /** The address is a literal, not a name. */
      async function acceptIpv6() {
        const layout = createLayout(servingProgram("http://[::1]:4096"));

        const host = await withService(planFor(layout), hostOf);

        expectHost(host, "[::1]:4096");
      },
      30000,
    );

    it(
      "start the program with its own places and only the named variables",
      /** The result names the same process and places as the program got. */
      async function startWithOwnPlaces() {
        const layout = createLayout();

        const service = await withService(planFor(layout), serviceOf);

        const report = readReport(layout);

        expectService(service, report.pid, layout);

        expectLaunch(report, layout);

        expectOwnEnvironment(report, layout);
      },
      30000,
    );

    it(
      "pass on only the system directory of a PATH that otherwise leads into the checkout",
      /** A program of the service is found by name only outside of the checkout. */
      async function filterSearchPath() {
        const layout = createLayout();

        const plan = planFor(layout);

        const entries = [...checkoutEntries(layout), "/usr/bin"];

        await withService(
          {
            ...plan,
            environment: {
              ...plan.environment,
              PATH: entries.join(delimiter),
            },
          },
          ignoreService,
        );

        expectSearchPath(readReport(layout), "/usr/bin");
      },
      30000,
    );

    it(
      "start a plan without a PATH and give the program none",
      /** An absent search path is not one without a safe entry. */
      async function keepAbsentSearchPath() {
        const layout = createLayout();

        const plan = planFor(layout);

        const { PATH: _withheld, ...environment } = plan.environment;

        await withService(
          {
            ...plan,
            environment,
          },
          ignoreService,
        );

        expectSearchPath(readReport(layout), undefined);
      },
      30000,
    );

    it.each<{
      /** Name where the given temporary directory is. */
      readonly place: string;

      /** Give the value of the temporary variables of the parent. */
      readonly locate: (layout: Layout) => string;
    }>([
      {
        place: "in the checkout",
        /** Name a directory of the project. */
        locate: function temporaryOfCheckout({ checkout }) {
          return createBelow(checkout, "tmp");
        },
      },
      {
        place: "behind a link into the checkout",
        /** Name a link whose target lies below the checkout. */
        locate: function temporaryThroughLink({ base, checkout }) {
          const link = join(base, "linked-tmp");

          symlinkSync(createBelow(checkout, "tmp"), link);

          return link;
        },
      },
      {
        place: "at a relative path",
        /** Name a directory that each process reads from its own place. */
        locate: function relativeTemporary() {
          return "tmp";
        },
      },
    ])(
      "give the program its own temporary directory when the parent names one $place",
      /** No given value arrives under any of the three names. */
      async function replaceTemporaryDirectory({ locate }) {
        const layout = createLayout();

        const plan = planFor(layout);

        const given = locate(layout);

        await withService(
          {
            ...plan,
            environment: {
              ...plan.environment,
              TMPDIR: given,
              TMP: given,
              TEMP: given,
            },
          },
          ignoreService,
        );

        expectTemporaryDirectory(readReport(layout), layout);
      },
      30000,
    );

    it(
      "keep what the temporary directory of an earlier service holds",
      /** The start uses the directory without emptying it. */
      async function keepTemporaryContent() {
        const layout = createLayout();

        const kept = join(createBelow(layout.data, "tmp"), "kept.txt");

        writeFileSync(kept, "Synthetic content.");

        await withService(planFor(layout), ignoreService);

        expectKeptContent(readReport(layout), kept, layout);
      },
      30000,
    );

    it(
      "end the program of a failed start before its scope closes",
      /** The caller handles the failure in the same scope, where a started service still runs. */
      async function endFailedStart() {
        const layout = createLayout(rewritingProgram);

        const control = createLayout();

        /** Look at the program as soon as the failure arrives. */
        function lookAfterFailure(failure: unknown) {
          return {
            failure,
            running: isProgramRunning(layout),
          };
        }

        /** Look at the program of the admitted start. */
        function lookAfterStart() {
          return isProgramRunning(control);
        }

        const refused = Effect.flip(boundedStart(planFor(layout)));

        const handled = Effect.map(refused, lookAfterFailure);

        const { failure, running } = await Effect.runPromise(Effect.scoped(handled));

        const admitted = await withService(planFor(control), lookAfterStart);

        expectFailure(failure, "UnknownOutcome");

        expectStopped(running);

        expectRunning(admitted);
      },
      30000,
    );

    it(
      "give each start a new password and pass on no password of the parent",
      /** The headers hold the same password as the program. */
      async function createPasswords() {
        const first = createLayout();

        const second = createLayout();

        /** Read what the client must send. */
        function sentPassword({ headers }: Started) {
          return passwordOf(headers.authorization);
        }

        const earlier = await withService(planFor(first), sentPassword);

        const later = await withService(planFor(second), sentPassword);

        expectSentPassword(earlier, readReport(first).environment.OPENCODE_SERVER_PASSWORD);

        expectSentPassword(later, readReport(second).environment.OPENCODE_SERVER_PASSWORD);

        expectOtherPassword(later.password, earlier.password);
      },
      30000,
    );

    it(
      "record the process, the places, the settings digest and the sorted variable names",
      /** The record lies in the data directory while the service runs. */
      async function recordStart() {
        const layout = createLayout();

        const record = await withService(planFor(layout), openRecord(layout));

        expectRecord(record, {
          pid: readReport(layout).pid,
          checkout: layout.checkout,
          settings: layout.settings,
          data: layout.data,
          home: layout.home,
          settingsDigest: sha256(compiledSettings),
          variables: ["OTHER_KEY", "PROBE_KEY"],
        });
      },
      30000,
    );

    it(
      "record the real path of a checkout that the plan names through a link",
      /** E-13:AC-04: a link can move later, so only the real path says which checkout was meant. */
      async function recordRealCheckout() {
        const layout = createLayout();

        const link = join(layout.base, "checkout-link");

        symlinkSync(layout.checkout, link);

        const record = await withService(
          {
            ...planFor(layout),
            checkout: link,
          },
          openRecord(layout),
        );

        expectRecordedCheckout(record, layout.checkout);
      },
      30000,
    );

    it(
      "record the second process after two starts on one data directory",
      /** The record of an earlier service does not stop a later start. */
      async function startTwice() {
        const layout = createLayout();

        const plan = planFor(layout);

        const first = await withService(plan, processesOf(layout));

        const second = await withService(plan, processesOf(layout));

        expectOwnRecords(first, second);
      },
      30000,
    );

    it(
      "replace a link at the path of the record and leave its target alone",
      /** A link must not lead the record to another file. */
      async function replaceLinkedRecord() {
        const layout = createLayout();

        const target = join(layout.base, "outside.json");

        const path = recordPath(layout);

        writeFileSync(target, "Synthetic content.");

        symlinkSync(target, path);

        await withService(planFor(layout), ignoreService);

        expectReplacedLink(path, target, "Synthetic content.");
      },
      30000,
    );

    it(
      "end the program when the data directory cannot take the record",
      /** A directory holds the path of the record. The start passes once it is gone. */
      async function refuseUnwritableRecord() {
        const layout = createLayout();

        const path = recordPath(layout);

        mkdirSync(path);

        const failure = await failedStart(planFor(layout));

        expectFailure(failure, "UnknownOutcome");

        await expectGone(layout);

        rmSync(path, {
          recursive: true,
        });

        await withService(planFor(layout), ignoreService);

        expectRecorded(layout, true);
      },
      30000,
    );

    it(
      "keep every variable of this process away from the program",
      /** Only the given environment reaches the program, never the one of the caller. */
      async function withholdProcessEnvironment() {
        const layout = createLayout();

        vi.stubEnv("TESSERA_SYNTHETIC_SECRET", "synthetic-process-secret");

        await withService(planFor(layout), ignoreService);

        expectExplainedVariables(readReport(layout));
      },
      30000,
    );

    it(
      "report an unknown outcome when the program cannot be executed",
      /** The same plan starts once the file can be executed again. */
      async function refuseUnexecutableProgram() {
        const layout = createLayout();

        chmodSync(layout.command, 0o644);

        const failure = await failedStart(planFor(layout));

        const recorded = existsSync(recordPath(layout));

        chmodSync(layout.command, 0o755);

        await withService(planFor(layout), ignoreService);

        expectFailedWithoutRecord(failure, recorded);

        expectStarted(layout);
      },
      30000,
    );

    it(
      "close the scope while a child of the program still holds its output",
      /** The child runs on after the scope, so the scope did not wait for the end of the output. */
      async function releaseHeldOutput() {
        const layout = createLayout(leavingProgram);

        const began = Date.now();

        await withService(planFor(layout), ignoreService);

        const elapsed = Date.now() - began;

        const childRuns = isAlive(readChild(layout));

        expectBeforeChildEnds(elapsed);

        expectRunning(childRuns);

        await expectGone(layout);
      },
      30000,
    );

    it(
      "let go of both outputs that a child of the program still writes to",
      /** An end that stays open would keep this process alive for as long as the child runs. */
      async function closeSharedOutputs() {
        const layout = createLayout(writingProgram);

        await withService(planFor(layout), ignoreService);

        await expectMarkerAppears(layout);
      },
      30000,
    );

    it(
      "read the output that a program writes after its address",
      /** Unread output would fill the pipe and stop the program while it serves. */
      async function drainOutput() {
        const layout = createLayout(floodingProgram);

        /** Wait until the program has written all of its output. */
        function markerAppears() {
          return expectMarkerAppears(layout);
        }

        const drained = Effect.andThen(
          boundedStart(planFor(layout)),
          Effect.promise(markerAppears),
        );

        await Effect.runPromise(Effect.scoped(drained));
      },
      30000,
    );

    it(
      "end a silent program as soon as its start is interrupted",
      /** An interrupted start ends its silent program at once, not at the address deadline. */
      async function endInterruptedStart() {
        const layout = createLayout(silentProgram);

        /** Wait until the program runs. */
        function programStarted() {
          return expectReportAppears(layout);
        }

        /** Look at the program while the scope of the caller is still open. */
        function lookAfterInterrupt() {
          return isProgramRunning(layout);
        }

        // The wait wins the race, which interrupts the start.
        const interrupted = Effect.raceFirst(
          startDedicatedService(planFor(layout)),
          Effect.promise(programStarted),
        );

        const began = Date.now();

        const running = await Effect.runPromise(
          Effect.scoped(Effect.map(interrupted, lookAfterInterrupt)),
        );

        expectStopped(running);

        expectBeforeDeadline(Date.now() - began);
      },
      30000,
    );

    it(
      "report an unknown outcome when no address arrives within its deadline",
      /** E-13:AC-04: nobody interrupts the start, which gives up by itself and ends its program. */
      async function missAddress() {
        const layout = createLayout(silentProgram);

        const control = createLayout();

        const deadlines = holdDeadlines();

        // The bounded start of the other cases has a limit of its own, which would hide this one.
        const refused = Effect.runPromise(
          Effect.scoped(Effect.flip(startDedicatedService(planFor(layout)))),
        );

        await expectReportAppears(layout);

        deadlines.forEach(passDeadline);

        const failure = await refused;

        const limits = deadlines.map(limitOf);

        const recorded = existsSync(recordPath(layout));

        // The same held deadline admits a program that announces its address.
        const admitted = await withService(planFor(control), hostOf);

        expectFailedWithoutRecord(failure, recorded);

        expectAddressLimit(limits);

        expectHost(admitted, "127.0.0.1:4096");

        await expectGone(layout);
      },
      30000,
    );

    it(
      "start a program that writes much before its address",
      /** Unread messages would fill the pipe and stop the program before its address. */
      async function drainMessages() {
        const layout = createLayout(talkativeProgram);

        const host = await withService(planFor(layout), hostOf);

        expectHost(host, "127.0.0.1:4096");
      },
      30000,
    );

    it.each<{
      /** Name how the program takes the end of its input. */
      readonly input: string;

      /** Supply the statements of the program. */
      readonly statements: string;

      /** The program sees the end of its input and leaves its marker. */
      readonly marked: boolean;
    }>([
      {
        input: "ends with its input",
        statements: markingProgram,
        marked: true,
      },
      {
        input: "ignores the end of its input",
        statements: stubbornProgram,
        marked: false,
      },
    ])(
      "end a program that $input when the scope closes",
      /** The program runs while the scope is open. Only a marker shows that it was not killed. */
      async function endWithScope({ statements, marked }) {
        const layout = createLayout(statements);

        /** Ask whether the program runs now. */
        function isRunning({ service }: Started) {
          return isAlive(service.pid);
        }

        const running = await withService(planFor(layout), isRunning);

        expectRunning(running);

        await expectGone(layout);

        expectMarker(layout, marked);
      },
      30000,
    );
  },
);
