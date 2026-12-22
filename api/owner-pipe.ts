import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { win32 } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { LocalServerError } from "./local-http.ts";

/** Create a local server error that reports unavailability. */
const unavailable = () =>
  new LocalServerError({
    reason: "unavailable",
  });

/** Launch the owner-only PowerShell relay or fail without an absolute Windows system root. */
function launch(name: string, port: number) {
  const root = process.env.SystemRoot;

  if (!root) {
    throw unavailable();
  }

  if (!win32.isAbsolute(root)) {
    throw unavailable();
  }

  const executable = win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

  const script = fileURLToPath(new URL("./owner-pipe.ps1", import.meta.url));

  const args = [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-File",
    script,
    name,
    String(port),
    String(process.pid),
  ];

  return spawn(executable, args, {
    env: {
      SystemRoot: root,
    },
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
}

/** libuv's default Windows pipe ACL is insufficient. Require the owner-only relay. */
export async function ownerPipe(port: number, disable: () => void) {
  const name = "tessera-" + randomUUID();

  const child = launch(name, port);

  const stopped = new AbortController();

  /** Invoke the supplied disable callback and abort relay readiness waits. */
  function lost() {
    disable();

    stopped.abort();
  }

  child.on("error", lost);

  /** The relay lacks standard input or standard output. */
  function lacksRelayInputOrOutput() {
    return !child.stdin || !child.stdout;
  }

  if (lacksRelayInputOrOutput()) {
    throw unavailable();
  }

  const lines = createInterface({
    input: child.stdout,
  });

  child.stdin.on("error", lost);

  lines.on("error", lost);

  lines.once("close", lost);

  const closed = new Promise<void>(
    /** Listen once for the relay process to close. */
    function watchRelayClosure(resolve) {
      return child.once(
        "close",
        /** Resolve the shutdown promise when the relay process closes. */
        function resolveRelayShutdown() {
          return resolve();
        },
      );
    },
  );

  /** Destroy relay input, terminate the relay if still running, and await closure. */
  async function close() {
    child.stdin.destroy();

    /** The relay reports neither an exit code nor a termination signal. */
    function lacksExitCodeAndSignal() {
      return child.exitCode === null && child.signalCode === null;
    }

    if (lacksExitCodeAndSignal()) {
      child.kill();
    }

    await closed;
  }

  /** Require relay readiness within ten seconds or disable, close, and report unavailability. */
  async function ready() {
    const signal = AbortSignal.any([stopped.signal, AbortSignal.timeout(10000)]);

    try {
      const [line] = await once(lines, "line", {
        signal,
      });
      if (line !== "ready") {
        throw unavailable();
      }
    } catch {
      lost();

      await close();

      throw unavailable();
    }
  }

  /** Request revocation through the relay's input and wait for readiness again. */
  async function revoke() {
    // The TCP side alone cannot interrupt a blocked write to a pipe client.
    child.stdin.write("r");

    await ready();
  }

  await ready();

  return {
    path: "\\\\.\\pipe\\" + name,
    close,
    revoke,
  };
}
