import { spawnSync } from "node:child_process";
import { createConnection } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Schema as S } from "effect";

const request = S.decodeUnknownSync(
  S.fromJsonString(
    S.Struct({
      args: S.Array(S.String),
      origin: S.String,
      token: S.String,
      root: S.String,
      binary: S.String,
      profile: S.String,
    }),
  ),
);

function invoke(line: string) {
  const { args, root, origin, token, binary, profile } = request(line);
  const { HOME, PATH, ORCA_TERMINAL_HANDLE } = process.env;

  const result = spawnSync(process.execPath, [join(import.meta.dirname, "orca.ts"), ...args], {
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

  if (result.status === null) throw Error("Orca command failed");

  return result.status === 0 ? result.stdout : result.stderr;
}

// Receive the test grant over a private socket, never in the terminal command or history.
const path = process.argv[2];
if (!path || !process.stdin.isTTY || !process.env.ORCA_TERMINAL_HANDLE)
  throw Error("Expected an Orca terminal");

const channel = createConnection(path);
const lines = createInterface({ input: channel });

for await (const line of lines) channel.write(invoke(line));
