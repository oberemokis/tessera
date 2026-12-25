import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Effect, Option, Schema as S } from "effect";
import { childEnvironment, type ChildSpec } from "./claude-process.ts";
import { RuntimeFailure } from "./runtime.ts";

/** Receive the installed program and a private directory, which cannot change its answers. */
type Program = Pick<ChildSpec, "executable" | "stateDirectory">;

/** Report that the runtime cannot do this, without the cause, which can quote the account. */
function unavailable() {
  return new RuntimeFailure({
    reason: "Unavailable",
  });
}

/** Limit the time for one answer of the program, in milliseconds. */
const answerDeadline = 10_000;

/** Run a program and collect its output. */
const runProgram = promisify(execFile);

/** Ask the program a question that starts no session. */
function askProgram({ executable, stateDirectory }: Program, question: readonly string[]) {
  /** Collect the answer. An interruption ends the program through the signal. */
  async function collectAnswer(signal: AbortSignal) {
    const { stdout } = await runProgram(executable, question, {
      // The files of a leased directory could change what the program does.
      cwd: stateDirectory,
      env: childEnvironment(),
      encoding: "utf8",
      timeout: answerDeadline,
      // A program can ignore the usual signal and so outlast the deadline.
      killSignal: "SIGKILL",
      signal,
    });

    return stdout;
  }

  return Effect.tryPromise({
    try: collectAnswer,
    catch: unavailable,
  });
}

/** Match a release of version 2. Another major version can print other events. */
const versionPattern = /^2\.(\d+)\.(\d+)\s/u;

/** Accept version 2.1.355, the oldest one with every argument of a child, and later ones. */
function isSupportedVersion(answer: string) {
  const match = versionPattern.exec(answer);

  if (!match) {
    return false;
  }

  const [, minor, patch] = match;

  const isLaterMinor = Number(minor) > 1;

  const isLaterPatch = Number(minor) === 1 && Number(patch) >= 355;

  return isLaterMinor || isLaterPatch;
}

/** Read only that there is a login. The answer also describes the account, which stays unread. */
const decodeLogin = S.decodeUnknownOption(
  S.fromJsonString(
    S.Struct({
      /** Only this value proves a login. */
      loggedIn: S.Literal(true),
    }),
  ),
);

/**
 * Require a supported program with a login. It starts no session and changes nothing.
 * @param program The installed program and the directory in which it answers.
 * @returns Nothing, or `Unavailable` without a hint of the cause, which can quote the account.
 */
export function requireUsableProgram(program: Program): Effect.Effect<void, RuntimeFailure> {
  return Effect.gen(
    /** Ask for the version first, because another version can describe its login differently. */
    function* checkVersionAndLogin() {
      const version = yield* askProgram(program, ["--version"]);

      if (!isSupportedVersion(version)) {
        return yield* unavailable();
      }

      const login = yield* askProgram(program, ["auth", "status", "--json"]);

      if (Option.isNone(decodeLogin(login))) {
        return yield* unavailable();
      }
    },
  );
}
