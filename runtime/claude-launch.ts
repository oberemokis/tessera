// A program of its own between the host and Claude Code. Orca kills every descendant of a closed
// terminal, and only a child whose parent has already ended is no longer one.
import { spawn } from "node:child_process";
import { writeSync } from "node:fs";

/** The descriptor of the pipe on which the host reads one line. */
const reportDescriptor = 3;

/** Send the host the process ID of the child, or the code of the error that prevented it. */
function report(outcome: string) {
  writeSync(reportDescriptor, `${outcome}\n`);
}

/** Report why there is no child. Only the code is sent, because a message can quote a path. */
function reportFailure(cause: unknown) {
  const hasCode = cause instanceof Error && "code" in cause;

  report(hasCode ? String(cause.code) : "UNKNOWN");
}

/** Start the child as the leader of its own group, with the files of the host as its streams. */
function launch(directory: string, executable: string, args: readonly string[]) {
  const child = spawn(executable, args, {
    cwd: directory,
    detached: true,
    stdio: "inherit",
  });

  /** Report the child and let this program end before it. */
  function reportChild() {
    report(String(child.pid));

    child.unref();
  }

  child.on("spawn", reportChild);

  child.on("error", reportFailure);
}

const [directory = "", executable = "", ...args] = process.argv.slice(2);

// Some errors of a start are thrown and not sent as an event.
try {
  launch(directory, executable, args);
} catch (cause) {
  reportFailure(cause);
}
