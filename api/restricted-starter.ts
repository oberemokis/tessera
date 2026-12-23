import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { Schema as S } from "effect";
import { restrictedFixture, type RestrictedService } from "../runtime/restricted-fixture.ts";

/** Validate the one start that the test asks this process to make. */
const request = S.decodeUnknownSync(
  S.fromJsonString(
    S.Struct({
      /** Supply the search path of the test, because a terminal sets its own. */
      path: S.String,

      /** Start the service like a user would, without the restricted environment. */
      shared: S.Boolean,
    }),
  ),
);

// The password of the service travels over a private socket, never in a terminal command.
const path = process.argv[2];

if (!path) {
  throw Error("Expected a socket path");
}

const channel = createConnection(path);

const lines = createInterface({
  input: channel,
})[Symbol.asyncIterator]();

/** Send one answer to the test. */
function send(answer: object) {
  channel.write(JSON.stringify(answer) + "\n");
}

/** Orca supplies both a TTY and the handle of its terminal. */
function startedByOrca() {
  return !!process.stdin.isTTY && !!process.env.ORCA_TERMINAL_HANDLE;
}

/** Describe the running service, then count its model calls until the test stops it. */
async function serve({ first, options, route, modelInputs }: RestrictedService) {
  send({
    orca: startedByOrca(),
    baseUrl: options.baseUrl,
    directory: first,
    headers: options.headers,
    pid: route.service?.pid,
  });

  for (let next = await lines.next(); next.value === "count"; next = await lines.next()) {
    send({
      calls: modelInputs().length,
    });
  }
}

const { value } = await lines.next();

const { path: searchPath, shared } = request(value);

process.env.PATH = searchPath;

await restrictedFixture(serve, {
  inherit: true,
  shared,
});

// The test waits for this end, so nothing outlives the terminal.
channel.end();
