import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { inspect } from "node:util";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { startDedicatedService } from "./opencode-dedicated.ts";
import { RuntimeFailure } from "./runtime.ts";

/** Supply what one start needs. */
type Plan = Parameters<typeof startDedicatedService>[0];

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

/** Kill a program that a failed test left behind and remove every temporary directory. */
function cleanUp() {
  for (const layout of layouts.splice(0)) {
    const left = existsSync(layout.report) && isAlive(readReport(layout).pid);

    if (left) {
      process.kill(readReport(layout).pid, "SIGKILL");
    }

    rmSync(layout.base, {
      recursive: true,
      force: true,
    });
  }
}

afterEach(cleanUp);

/** Print the address as the service does in its standard input mode. */
function printAddress(url: string) {
  return `console.log(JSON.stringify({ url: ${JSON.stringify(url)} }));`;
}

/** Print one address and end when standard input ends. */
function servingProgram(url: string = "http://127.0.0.1:4096") {
  return `
    ${printAddress(url)}
    process.stdin.resume();
    process.stdin.on("end", () => process.exit(0));
  `;
}

/** Print the address and end neither on the end of input nor on a polite signal. */
const stubbornProgram = `
  ${printAddress("http://127.0.0.1:4096")}
  process.stdin.resume();
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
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

/** Create the directories of one service and its program. */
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

  writeProgram(layout, statements);

  return layout;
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

/** Start the service, look at it while its scope is open, and close the scope. */
function withService<A>(
  plan: Plan,
  look: (started: Effect.Success<ReturnType<typeof startDedicatedService>>) => A,
) {
  const started = Effect.timeout(startDedicatedService(plan), "10 seconds");

  return Effect.runPromise(Effect.scoped(Effect.map(started, look)));
}

/** Give the failure of a start that must not succeed. */
function failedStart(plan: Plan) {
  const started = Effect.timeout(startDedicatedService(plan), "10 seconds");

  return Effect.runPromise(Effect.scoped(Effect.flip(started)));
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

/** Read the password from a basic authorization header. */
function passwordOf(authorization: string) {
  const [scheme, encoded = ""] = authorization.split(" ");

  expect(scheme).toBe("Basic");

  const credentials = Buffer.from(encoded, "base64").toString("utf8");

  return credentials.slice(credentials.indexOf(":") + 1);
}

// The stand-in is a script with an interpreter line, which Windows does not run.
describe.skipIf(process.platform === "win32")(
  "startDedicatedService",
  /** Cover the start and the end of one dedicated service. */
  function coverDedicatedService() {
    it.each<{
      /** Name the refused place of the plan. */
      readonly place: string;

      /** Turn the valid plan into the refused one. */
      readonly change: (layout: Layout) => Partial<Plan>;
    }>([
      {
        place: "a relative command path",
        /** Name the program from the directory of this process. */
        change: function relativeCommand({ command }) {
          return {
            command: relative(process.cwd(), command),
          };
        },
      },
      {
        place: "a relative checkout path",
        /** Name the checkout from the directory of this process. */
        change: function relativeCheckout({ checkout }) {
          return {
            checkout: relative(process.cwd(), checkout),
          };
        },
      },
      {
        place: "a relative working directory",
        /** Name the working directory from the directory of this process. */
        change: function relativeDirectory({ directory }) {
          return {
            directory: relative(process.cwd(), directory),
          };
        },
      },
      {
        place: "a relative settings path",
        /** Name the settings from the directory of this process. */
        change: function relativeSettings({ settings }) {
          return {
            settings: relative(process.cwd(), settings),
          };
        },
      },
      {
        place: "a relative data path",
        /** Name the data from the directory of this process. */
        change: function relativeData({ data }) {
          return {
            data: relative(process.cwd(), data),
          };
        },
      },
      {
        place: "a relative home path",
        /** Name the home from the directory of this process. */
        change: function relativeHome({ home }) {
          return {
            home: relative(process.cwd(), home),
          };
        },
      },
      {
        place: "the checkout as working directory",
        /** Work in the checkout itself. */
        change: function workInCheckout({ checkout }) {
          return {
            directory: checkout,
          };
        },
      },
      {
        place: "a working directory in the checkout",
        /** Work below the checkout. */
        change: function workBelowCheckout({ checkout }) {
          const directory = join(checkout, "below");

          mkdirSync(directory);

          return {
            directory,
          };
        },
      },
      {
        place: "a working directory in the data",
        /** Work below the data directory. */
        change: function workBelowData({ data }) {
          const directory = join(data, "below");

          mkdirSync(directory);

          return {
            directory,
          };
        },
      },
      {
        place: "a link into the checkout",
        /** Work behind a link whose target lies below the checkout. */
        change: function workThroughLink({ base, checkout }) {
          const target = join(checkout, "below");

          const directory = join(base, "link");

          mkdirSync(target);

          symlinkSync(target, directory);

          return {
            directory,
          };
        },
      },
    ])(
      "refuse $place before the program runs",
      /** The unchanged plan starts the same program afterwards. */
      async function refusePlace({ change }) {
        const layout = createLayout();

        const valid = planFor(layout);

        const failure = await failedStart({
          ...valid,
          ...change(layout),
        });

        const ran = existsSync(layout.report);

        await withService(
          valid,
          /** Keep nothing of the control start. */
          function ignoreService() {},
        );

        expect(failure).toBeInstanceOf(RuntimeFailure);

        expect(ran).toBe(false);

        expect(existsSync(layout.report)).toBe(true);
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

        const admitted = await withService(
          planFor(control),
          /** Keep the address of the control. */
          function addressOf({ baseUrl }) {
            return new URL(baseUrl).host;
          },
        );

        const described = inspect(failure, {
          depth: 10,
        });

        expect(failure).toBeInstanceOf(RuntimeFailure);

        expect(failure).toHaveProperty("reason", "UnknownOutcome");

        expect(described).not.toContain("synthetic-secret-output");

        expect(described).not.toContain(layout.base);

        expect(admitted).toBe("127.0.0.1:4096");

        await expectGone(layout);
      },
      30000,
    );

    it(
      "accept an IPv6 loopback address",
      /** The address is a literal, not a name. */
      async function acceptIpv6() {
        const layout = createLayout(servingProgram("http://[::1]:4096"));

        const host = await withService(
          planFor(layout),
          /** Keep the address. */
          function addressOf({ baseUrl }) {
            return new URL(baseUrl).host;
          },
        );

        expect(host).toBe("[::1]:4096");
      },
      30000,
    );

    it(
      "start the program with its own places and only the named variables",
      /** The service gets the standard input mode on a free loopback port. */
      async function startWithOwnPlaces() {
        const layout = createLayout();

        const pid = await withService(
          planFor(layout),
          /** Keep the process that the start names. */
          function processOf({ service }) {
            return service.pid;
          },
        );

        const { args, directory, environment, pid: started } = readReport(layout);

        expect(pid).toBe(started);

        expect(args).toStrictEqual(["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"]);

        expect(directory).toBe(layout.directory);

        expect(environment).toMatchObject({
          HOME: layout.home,
          XDG_DATA_HOME: layout.data,
          OPENCODE_CONFIG_DIR: layout.settings,
          PROBE_KEY: "synthetic-probe-key",
          OTHER_KEY: "synthetic-other-key",
        });

        expect(environment).not.toHaveProperty("GITHUB_TOKEN");

        expect(environment).not.toHaveProperty("OPENCODE_PASSWORD");
      },
      30000,
    );

    it(
      "give each start a new password and pass on no password of the parent",
      /** The headers hold the same password as the program. */
      async function createPasswords() {
        const first = createLayout();

        const second = createLayout();

        /** Read the password that the client must send. */
        function sentPassword({
          headers,
        }: Effect.Success<ReturnType<typeof startDedicatedService>>) {
          return passwordOf(headers.authorization);
        }

        const earlier = await withService(planFor(first), sentPassword);

        const later = await withService(planFor(second), sentPassword);

        const firstSeen = readReport(first).environment.OPENCODE_SERVER_PASSWORD;

        const secondSeen = readReport(second).environment.OPENCODE_SERVER_PASSWORD;

        expect(earlier).toMatch(/^[A-Za-z0-9_-]{43}$/u);

        expect(later).toMatch(/^[A-Za-z0-9_-]{43}$/u);

        expect(later).not.toBe(earlier);

        expect(firstSeen).toBe(earlier);

        expect(secondSeen).toBe(later);
      },
      30000,
    );

    it(
      "record the process, the settings and the sorted variable names without values",
      /** The record lies in the data directory while the service runs. */
      async function recordStart() {
        const layout = createLayout();

        const record = await withService(
          planFor(layout),
          /** Read the record while the scope is open. */
          function readRecord() {
            const text = readFileSync(join(layout.data, "tessera-service.json"), "utf8");

            return JSON.parse(text);
          },
        );

        expect(record).toStrictEqual({
          pid: readReport(layout).pid,
          settings: layout.settings,
          variables: ["OTHER_KEY", "PROBE_KEY"],
        });
      },
      30000,
    );

    it.each<{
      /** Name how the program takes the end of its input. */
      readonly input: string;

      /** Supply the statements of the program. */
      readonly statements: string;
    }>([
      {
        input: "ends with its input",
        statements: servingProgram(),
      },
      {
        input: "ignores the end of its input",
        statements: stubbornProgram,
      },
    ])(
      "end a program that $input when the scope closes",
      /** The program runs while the scope is open. */
      async function endWithScope({ statements }) {
        const layout = createLayout(statements);

        const running = await withService(
          planFor(layout),
          /** Ask whether the program runs now. */
          function isRunning({ service }) {
            return isAlive(service.pid);
          },
        );

        expect(running).toBe(true);

        await expectGone(layout);
      },
      30000,
    );
  },
);
