import { readFileSync } from "node:fs";
import { PgClient } from "@effect/sql-pg";
import { Effect, Redacted, Schema as S } from "effect";
import { claudeExecutor } from "./claude.ts";
import { Dispatch, Target } from "./runtime.ts";

/** Everything that a host in another process needs to submit one saved operation. */
const Input = S.Struct({
  /** The PostgreSQL database that holds the operation. */
  url: S.String,

  /** The program of the stand-in. */
  executable: S.String,

  /** The private directory of the adapter. */
  stateDirectory: S.String,

  /** The leased directory. */
  directory: S.String,

  /** The operation that already has a session. */
  target: Target,

  /** The session of the operation. */
  session: S.String,

  /** The text to submit. */
  payload: S.String,
});

/** The decoded input of the worker. */
export type WorkerInput = typeof Input.Type;

/** Allow the only host of the case everything. */
function allow() {
  return true;
}

/** Submit the operation as a host does. */
const submit = Effect.fn(function* ({ target, session, payload }: WorkerInput) {
  const dispatch = yield* Dispatch;

  yield* dispatch.submit({
    target,
    session,
    payload,
    hard: {},
    enabled: [],
  });
});

/** Submit, say so on the standard output, then live on until a signal ends the process. */
async function main() {
  const input = S.decodeUnknownSync(Input)(JSON.parse(readFileSync(0, "utf8")));

  const { executable, stateDirectory, directory, target, url } = input;

  if (new URL(url).hostname !== "127.0.0.1") {
    throw new Error("Expected a local database");
  }

  const executor = claudeExecutor({
    executable,
    model: "haiku",
    tools: ["Read", "Write"],
    stateDirectory,
    allow,
  });

  const services = executor.implementation.bind(
    {
      directory,
      workspace: target.workspace,
    },
    Effect.succeed(true),
  );

  const database = PgClient.layer({
    url: Redacted.make(url),
  });

  await Effect.runPromise(
    submit(input).pipe(Effect.provide(services), Effect.provide(database), Effect.scoped),
  );

  process.stdout.write("submitted\n");

  // Only a signal ends this process: the case kills it while the child still works.
  setInterval(allow, 1_000);
}

/** Report a failure without the input, which names private paths. */
function markFailure() {
  process.exitCode = 1;
}

await main().catch(markFailure);
