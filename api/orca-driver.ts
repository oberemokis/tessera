import { spawnSync } from "node:child_process";
import { createConnection } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Schema as S } from "effect";
import { launchArguments } from "../launch.ts";

/** Validate the CLI arguments and private connection details before launching the driver. */
const request = S.decodeUnknownSync(
  S.fromJsonString(
    S.Struct({
      /** Supply the command arguments as a list of strings. */
      args: S.Array(S.String),

      /** Supply the server origin the command should contact. */
      origin: S.String,

      /** Supply the server access token through the private socket. */
      token: S.String,

      /** Supply the worktree root path for the command. */
      root: S.String,

      /** Supply the path to the Orca command-line executable. */
      binary: S.String,

      /** Supply the Orca profile directory for user data. */
      profile: S.String,
    }),
  ),
);

/** Return stdout on success, stderr on failure; throw without an exit status. */
function invoke(line: string) {
  const { args, root, origin, token, binary, profile } = request(line);

  const { HOME, PATH, ORCA_TERMINAL_HANDLE } = process.env;

  const command = [...launchArguments, join(import.meta.dirname, "orca.ts"), ...args];

  const result = spawnSync(process.execPath, command, {
    env: {
      HOME,
      PATH,
      ORCA_TERMINAL_HANDLE,
      ORCA_USER_DATA_PATH: profile,
      TESSERA_ORCA_CLI: binary,
      TESSERA_WORKTREE: root,
      TESSERA_ORIGIN: origin,
      TESSERA_TOKEN: token,
    },
    encoding: "utf8",
    timeout: 15000,
  });

  if (result.status === null) {
    throw Error("Orca command failed");
  }

  return result.status === 0 ? result.stdout : result.stderr;
}

// Receive the test grant over a private socket, never in the terminal command or history.
const path = process.argv[2];

if (!path) {
  throw Error("Expected an Orca terminal");
}

/** Require a TTY carrying the terminal handle supplied by Orca. */
function hasOrcaTerminal() {
  return !!process.stdin.isTTY && !!process.env.ORCA_TERMINAL_HANDLE;
}

if (!hasOrcaTerminal()) {
  throw Error("Expected an Orca terminal");
}

const channel = createConnection(path);

const lines = createInterface({
  input: channel,
});

for await (const line of lines) {
  channel.write(invoke(line));
}
