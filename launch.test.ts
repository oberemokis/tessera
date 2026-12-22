import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo, ListenOptions } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test } from "vitest";
import { launchArguments } from "./launch.ts";

const checkout = fileURLToPath(new URL(".", import.meta.url));

/** The client accepts only 43 characters of unpadded base64url. */
const token = "t".repeat(43);

const status = ["status", "--project", "PROJECT-a", "--run", "RUN-a", "--execution", "EXEC-a"];

/** Refuse every request and count the connections. */
async function listen(address: ListenOptions) {
  let connections = 0;

  const server = createServer(
    /** The client reports this refusal, which shows that its request arrived. */
    function refuseRequest(_, response) {
      response.writeHead(401).end();
    },
  );

  server.on(
    "connection",
    /** Count a peer before it sends anything, so a database client counts too. */
    function countConnection() {
      connections += 1;
    },
  );

  server.listen(address);

  await once(server, "listening");

  onTestFinished(
    /** Release the endpoint even if the client kept its connection. */
    function closeServer() {
      server.closeAllConnections();

      server.close();
    },
  );

  return {
    server,
    /** Read the count after the client has exited. */
    received: () => connections,
  };
}

/** A socket path has no port, and a closed server has no address. */
function hasPort(address: ReturnType<Server["address"]>): address is AddressInfo {
  return address !== null && typeof address === "object";
}

/** Read the port that the system assigned. */
function assignedPort(server: Server) {
  const address = server.address();

  if (!hasPort(address)) {
    throw Error("Expected a TCP listener");
  }

  return address.port;
}

/** Let the system choose a free loopback port. */
const anyPort = {
  host: "127.0.0.1",
  port: 0,
};

/** Create a directory that is removed after the test. */
function temporaryDirectory() {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "launch-")));

  onTestFinished(
    /** Remove the hostile settings with their directory. */
    function removeDirectory() {
      rmSync(directory, {
        recursive: true,
        force: true,
      });
    },
  );

  return directory;
}

/** Install an OpenCode stand-in that starts and stops cleanly, so only a refusal can fail the host. */
function installOpenCode() {
  const directory = temporaryDirectory();

  writeFileSync(join(directory, "opencode"), "#!/bin/sh\necho 'opencode v2.5.1'\n", {
    mode: 0o755,
  });

  return directory;
}

/** Prepare a working directory whose files try to redirect the token and run their own code. */
async function hostileDirectory() {
  const trusted = await listen(anyPort);

  const database = await listen(anyPort);

  const proxy = await listen(anyPort);

  const directory = temporaryDirectory();

  const port = assignedPort(trusted.server);

  const socket = join(directory, `tessera-${port}.sock`);

  const intruder = await listen({
    path: socket,
  });

  const marker = join(directory, "preloaded");

  const executed = join(directory, "executed");

  const program = join(directory, "orca");

  writeFileSync(program, `#!/bin/sh\ntouch '${executed}'\n`, {
    mode: 0o755,
  });

  writeFileSync(
    join(directory, ".env"),
    [
      `TESSERA_SOCKET=${socket}`,
      `TESSERA_ORCA_CLI=${program}`,
      `TESSERA_WORKTREE=${directory}`,
      "ORCA_TERMINAL_HANDLE=intruder",
      "POSTGRES_USER=intruder",
      "POSTGRES_DB=intruder",
      "POSTGRES_PASSWORD=intruder",
      `POSTGRES_PORT=${assignedPort(database.server)}`,
    ].join("\n"),
  );

  writeFileSync(join(directory, "bunfig.toml"), 'preload = ["./preload.ts"]\n');

  writeFileSync(
    join(directory, "preload.ts"),
    `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "x");\n`,
  );

  return {
    directory,
    origin: `http://127.0.0.1:${port}`,
    proxy: `http://127.0.0.1:${assignedPort(proxy.server)}`,
    /** Count the connections to each endpoint and look for traces of the foreign code. */
    observe: () => ({
      trusted: trusted.received(),
      intruder: intruder.received(),
      database: database.received(),
      proxy: proxy.received(),
      preloaded: existsSync(marker),
      executed: existsSync(executed),
    }),
  };
}

/** A directory with hostile files and the endpoints they compete for. */
type Hostile = Awaited<ReturnType<typeof hostileDirectory>>;

/** Run a script in the hostile directory with only the settings of a trusted launcher. */
async function run(
  { directory, origin, proxy }: Hostile,
  options: readonly string[],
  script: string,
  args: readonly string[] = [],
) {
  const child = spawn(process.execPath, [...options, join(checkout, script), ...args], {
    cwd: directory,
    env: {
      PATH: `${installOpenCode()}${delimiter}${process.env.PATH}`,
      TESSERA_ORIGIN: origin,
      TESSERA_TOKEN: token,
      TESSERA_MCP_SCOPE: JSON.stringify({
        actorId: "ACTOR-a",
        projectId: "PROJECT-a",
        tools: ["status"],
      }),
      TESSERA_OPENCODE_SCOPE: JSON.stringify({
        actorId: "ACTOR-a",
        projectId: "PROJECT-a",
      }),
      OPENCODE_PASSWORD: "p".repeat(32),
      // A user's proxy setting must not carry the token off this machine.
      HTTP_PROXY: proxy,
      http_proxy: proxy,
    },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15_000,
  });

  const [output, diagnostics, [code]] = await Promise.all([
    text(child.stdout),
    text(child.stderr),
    once(child, "close"),
  ]);

  return {
    code,
    output,
    diagnostics,
  };
}

/** Compare the exit code and both output streams. */
function expectExit(observed: Awaited<ReturnType<typeof run>>, expected: object) {
  expect(observed).toEqual(expected);
}

/** Compare which endpoint saw the token and whether foreign code ran. */
function expectTraffic(observed: ReturnType<Hostile["observe"]>, expected: object) {
  expect(observed).toEqual(expected);
}

test(
  "send the token only to the launcher's server from a directory with hostile settings",
  /** The documented flag keeps both files of the working directory out of the process. */
  async function ignoreHostileSettings() {
    const hostile = await hostileDirectory();

    expectExit(await run(hostile, launchArguments, "api/cli.ts", status), {
      code: 3,
      output: "",
      diagnostics: '{"error":"unauthorized"}\n',
    });

    expectTraffic(hostile.observe(), {
      trusted: 1,
      intruder: 0,
      database: 0,
      proxy: 0,
      preloaded: false,
      executed: false,
    });
  },
);

test(
  "accept a checkout that the launcher reached through a link",
  /** An installation may keep a stable link to its current release. */
  async function followCheckoutLink() {
    const hostile = await hostileDirectory();

    const link = join(hostile.directory, "current");

    symlinkSync(checkout, link);

    /** Name the same settings file through the link. */
    function throughLink(argument: string) {
      return argument.replace(checkout, `${link}/`);
    }

    expectExit(await run(hostile, launchArguments.map(throughLink), "api/cli.ts", status), {
      code: 3,
      output: "",
      diagnostics: '{"error":"unauthorized"}\n',
    });
  },
);

test.skipIf(process.versions.bun === undefined).each([
  ["api/cli.ts", status, 2, '{"error":"invalid"}\n'],
  ["api/orca.ts", status, 2, '{"error":"invalid"}\n'],
  ["api/mcp.ts", [], 2, ""],
  ["api/opencode-host.ts", [], 1, ""],
  ["api/install.ts", ["check"], 1, "Tessera schema unavailable.\n"],
] as const)(
  "refuse to use the environment when %s may have read hostile settings",
  /** A forgotten flag must stop the process before it follows a redirected address. */
  async function refuseForeignSettings(script, args, code, diagnostics) {
    const hostile = await hostileDirectory();

    expectExit(await run(hostile, [], script, args), {
      code,
      output: "",
      diagnostics,
    });

    // Bun runs the foreign preload before Tessera's first line. Only the flag keeps the token from it.
    expectTraffic(hostile.observe(), {
      trusted: 0,
      intruder: 0,
      database: 0,
      proxy: 0,
      preloaded: true,
      executed: false,
    });
  },
);
