import { spawn } from "node:child_process";

/** Mirror the required checks. Vitest distributes files across bounded workers. */
const groups = [
  ["runtime"],
  ["tasks", "check"],
  ["lint"],
  ["typecheck"],
  ["test", "--maxWorkers=4"],
];

/** Stream output without a buffer cap and reject signals as incomplete checks. */
function start(args: readonly string[]) {
  const name = args.join(" ");

  console.log(`[${name}] starting`);

  /** Wait until the child and its output streams have closed. */
  function execute(resolve: (code: number) => void, reject: (error: Error) => void) {
    const child = spawn("bun", ["run", ...args], {
      stdio: ["ignore", "inherit", "inherit"],
    });

    /** Preserve each exit status even when a sibling already failed. */
    function finish(code: number | null, signal: NodeJS.Signals | null) {
      if (code === null) {
        reject(Error(`${name} interrupted: ${signal}`));
        return;
      }

      console.log(`[${name}] exit ${code}`);
      resolve(code);
    }

    /** Keep startup diagnostics attached to the originating command. */
    function failed(error: Error) {
      console.error(`[${name}] ${error.message}`);
      reject(error);
    }

    child.once("error", failed);
    child.once("close", finish);
  }

  return new Promise<number>(execute);
}

/** An interrupted or rejected check cannot certify the checkout. */
function passed(result: PromiseSettledResult<number> | undefined) {
  return result?.status === "fulfilled" && result.value === 0;
}

/** Wait for all groups and return failures in deterministic order. */
export async function runChecks(run: (args: readonly string[]) => Promise<number>) {
  /** Start all groups before awaiting any result. */
  function startGroups() {
    return groups.map(run);
  }

  const results = await Promise.allSettled(startGroups());
  const failures: string[] = [];

  for (const [index, args] of groups.entries()) {
    const result = results[index];

    if (passed(result)) {
      continue;
    }

    failures.push(args.join(" "));
  }

  return failures;
}

if (import.meta.main) {
  const failures = await runChecks(start);

  if (failures.length) {
    console.error(`Failed checks: ${failures.join(", ")}`);
    process.exitCode = 1;
  }
}
