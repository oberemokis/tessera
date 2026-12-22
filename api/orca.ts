import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import { Effect, Schema as S } from "effect";
import { hasTrustedLaunch } from "../launch.ts";
import { runCli } from "./cli.ts";

const execute = promisify(execFile);

/** Read a worktree path only from a successful Orca discovery response. */
const discovery = S.fromJsonString(
  S.Struct({
    /** Orca must set the discovery success flag to true. */
    ok: S.Literal(true),

    /** The discovery response must include worktree details with a nonempty path. */
    result: S.Struct({
      /** The worktree entry must provide its path. */
      worktree: S.Struct({
        /** The worktree path must contain at least one character. */
        path: S.NonEmptyString,
      }),
    }),
  }),
);

// Discovery is a local consistency check. Never pass the Tessera credential to Orca.

/** Verify Orca's worktree matches Tessera's root and the current directory without sharing Tessera's credential. */
const verifyTerminal = Effect.gen(function* () {
  // Checked before discovery, because a foreign `.env` could name the program to run.
  if (!hasTrustedLaunch()) {
    return yield* Effect.fail("invalid");
  }

  const {
    HOME,
    PATH,
    ORCA_USER_DATA_PATH,
    ORCA_TERMINAL_HANDLE,
    TESSERA_ORCA_CLI: binary,
    TESSERA_WORKTREE: root,
  } = process.env;

  if (!binary) {
    return yield* Effect.fail("invalid");
  }

  /** Require an absolute Orca executable and the worktree and terminal bindings. */
  function hasOrcaBindings(path: string) {
    return isAbsolute(path) && !!root && !!ORCA_TERMINAL_HANDLE;
  }

  if (!hasOrcaBindings(binary)) {
    return yield* Effect.fail("invalid");
  }

  if (root !== process.cwd()) {
    return yield* Effect.fail("invalid");
  }

  const executable = binary;

  /** Request Orca worktree JSON with limited environment variables, cancellation, and a five-second timeout. */
  function readTerminalBinding(signal: AbortSignal) {
    return execute(executable, ["worktree", "show", "--worktree", "path:" + root, "--json"], {
      env: {
        HOME,
        PATH,
        ORCA_USER_DATA_PATH,
        ORCA_TERMINAL_HANDLE,
      },
      timeout: 5000,
      signal,
    });
  }

  /** Report Orca as unavailable if the worktree command fails. */
  function terminalUnavailable() {
    return "unavailable";
  }

  const { stdout } = yield* Effect.tryPromise({
    try: readTerminalBinding,
    catch: terminalUnavailable,
  });

  const { result } = yield* S.decodeUnknownEffect(discovery)(stdout);
  if (result.worktree.path !== root) {
    return yield* Effect.fail("invalid");
  }
});

runCli(verifyTerminal);
