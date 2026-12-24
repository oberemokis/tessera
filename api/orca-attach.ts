import { once } from "node:events";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { Effect, Schema as S } from "effect";
import { observeWorker, orcaCommand, OrcaWorker } from "../runtime/orca-work.ts";

/** Validate everything that this client learns about Orca and the worker. */
const request = S.decodeUnknownSync(
  S.fromJsonString(
    S.Struct({
      /** Say which Orca to ask, and with which directories. */
      installation: S.Struct({
        /** Supply the absolute path of the command line. */
        binary: S.String,

        /** Supply the home directory for the command. */
        home: S.String,

        /** Supply the search path for the command. */
        path: S.String,

        /** Supply the directory in which Orca keeps its data. */
        userData: S.String,
      }),

      /** Supply the saved identities of the worker. */
      worker: OrcaWorker,
    }),
  ),
);

/** Observe the requested worker once. This starts and changes nothing. */
function observe(line: unknown) {
  const { installation, worker } = request(line);

  return Effect.runPromise(observeWorker(orcaCommand(installation), worker));
}

// Receive the identities over a private socket, never in the terminal command or history.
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

const [line]: unknown[] = await once(lines, "line");

channel.end(JSON.stringify(await observe(line)) + "\n");
