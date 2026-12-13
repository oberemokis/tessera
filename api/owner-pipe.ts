import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { win32 } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { LocalServerError } from "./local-http.ts";

const unavailable = () => new LocalServerError({ reason: "unavailable" });

function launch(name: string, port: number) {
  const root = process.env.SystemRoot;
  if (!root || !win32.isAbsolute(root)) throw unavailable();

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
    env: { SystemRoot: root },
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
}

/** libuv's default Windows pipe ACL is insufficient. Require the owner-only relay. */
export async function ownerPipe(port: number, disable: () => void) {
  const name = "tessera-" + randomUUID();
  const child = launch(name, port);
  const stopped = new AbortController();

  function lost() {
    disable();
    stopped.abort();
  }

  child.on("error", lost);
  if (!child.stdin || !child.stdout) throw unavailable();

  const lines = createInterface({ input: child.stdout });
  child.stdin.on("error", lost);
  lines.on("error", lost);
  lines.once("close", lost);
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));

  async function close() {
    child.stdin.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }

  async function ready() {
    const signal = AbortSignal.any([stopped.signal, AbortSignal.timeout(10000)]);

    try {
      const [line] = await once(lines, "line", { signal });
      if (line !== "ready") throw unavailable();
    } catch {
      lost();
      await close();
      throw unavailable();
    }
  }

  async function revoke() {
    // The TCP side alone cannot interrupt a blocked write to a pipe client.
    child.stdin.write("r");
    await ready();
  }

  await ready();
  return { path: "\\\\.\\pipe\\" + name, close, revoke };
}
