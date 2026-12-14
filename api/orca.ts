import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import { Effect, Schema as S } from "effect";
import { runCli } from "./cli.ts";

const execute = promisify(execFile);
const discovery = S.fromJsonString(
  S.Struct({
    ok: S.Literal(true),
    result: S.Struct({ worktree: S.Struct({ path: S.NonEmptyString }) }),
  }),
);

// Discovery is a local consistency check. Never pass the Tessera credential to Orca.
const verifyTerminal = Effect.gen(function* () {
  const {
    HOME,
    PATH,
    ORCA_USER_DATA_PATH,
    ORCA_TERMINAL_HANDLE,
    TESSERA_ORCA_CLI: binary,
    TESSERA_WORKTREE: root,
  } = process.env;

  if (!binary || !isAbsolute(binary) || !root || !ORCA_TERMINAL_HANDLE)
    return yield* Effect.fail("invalid");

  if (root !== process.cwd()) return yield* Effect.fail("invalid");

  const { stdout } = yield* Effect.tryPromise({
    try: (signal) =>
      execute(binary, ["worktree", "show", "--worktree", "path:" + root, "--json"], {
        env: { HOME, PATH, ORCA_USER_DATA_PATH, ORCA_TERMINAL_HANDLE },
        timeout: 5000,
        signal,
      }),
    catch: () => "unavailable",
  });

  const { result } = yield* S.decodeUnknownEffect(discovery)(stdout);
  if (result.worktree.path !== root) return yield* Effect.fail("invalid");
});

runCli(verifyTerminal);
