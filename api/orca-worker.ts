import { spawnSync } from "node:child_process";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { Schema as S } from "effect";

/** Validate one command that the test asks this agent to run. */
const request = S.decodeUnknownSync(
  S.fromJsonString(
    S.Struct({
      /** Supply the path of the command line of Orca. */
      binary: S.String,

      /** Supply the arguments as a list of strings. */
      args: S.Array(S.String),
    }),
  ),
);

/** Run one command as the agent and return its exit code and output, or throw without an exit. */
function run(line: string) {
  const { binary, args } = request(line);

  // Orca recognizes the sender by the variables of its terminal, so none is left out.
  const { status, stdout } = spawnSync(binary, args, {
    env: process.env,
    encoding: "utf8",
    timeout: 15000,
  });

  if (status === null) {
    throw Error("Orca command failed");
  }

  return {
    exitCode: status,
    stdout,
  };
}

// The stand-in for Copilot passes only this path and drops the arguments of Orca.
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

/** End the agent, because nobody can reach it any more. */
function endAgent() {
  process.exit();
}

process.stdin.once("end", endAgent).once("close", endAgent);

// Orca types the task into the terminal. Raw mode keeps the terminal from echoing it.
process.stdin.setRawMode(true);

// Without a listener the stream drops everything it reads.
process.stdin.resume();

// Orca takes the title and the prompt as the sign that the agent is ready.
process.stdout.write("\x1b]0;GitHub Copilot\x07Fake agent ready\r\n> ");

for await (const line of lines) {
  channel.write(JSON.stringify(run(line)) + "\n");
}

// The open input would keep the process alive after the test has gone.
endAgent();
