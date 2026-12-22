import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";
import { runtimeProblem } from "./check-runtime.ts";

/** Only the pinned version passes. Every other answer tells the developer what to install. */
function expectProblem(observed: string | undefined, expected: unknown) {
  expect(observed).toEqual(expected);
}

it(
  "accepts only the pinned version and names the one to install",
  /** Neither an older nor a newer release counts, and neither does another runtime. */
  function comparePinnedVersion() {
    expectProblem(runtimeProblem("1.5.0", "1.5.0"), undefined);

    for (const actual of ["1.3.5", "1.5.1", undefined]) {
      expectProblem(runtimeProblem(actual, "1.5.0"), expect.stringContaining("Install Bun 1.5.0"));
    }
  },
);

/** Copy the script beside a manifest that pins the given version. */
function pinnedCheckout(version: string) {
  const root = mkdtempSync(join(tmpdir(), "tessera-runtime-"));

  /** Leave nothing behind, even after a failed assertion. */
  function removeCheckout() {
    rmSync(root, {
      recursive: true,
      force: true,
    });
  }

  onTestFinished(removeCheckout);

  mkdirSync(join(root, "scripts"));

  cpSync(
    fileURLToPath(new URL("./check-runtime.ts", import.meta.url)),
    join(root, "scripts", "check-runtime.ts"),
  );

  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      engines: {
        bun: version,
      },
    }),
  );

  return root;
}

/** Run the copied script on the runtime of this test. */
function checkRuntime(version: string) {
  const { status, stderr } = spawnSync(process.execPath, ["scripts/check-runtime.ts"], {
    cwd: pinnedCheckout(version),
    encoding: "utf8",
  });

  return {
    status,
    stderr,
  };
}

/** The exit code stops `bun run check` before any other group reports a misleading failure. */
function expectVerdict(observed: ReturnType<typeof checkRuntime>, expected: object) {
  expect(observed).toEqual(expected);
}

it(
  "stops the check when package.json pins another version",
  /** Read the pin from the manifest beside the script, not from this checkout. */
  function rejectOtherPin() {
    expectVerdict(checkRuntime("0.0.1"), {
      status: 1,
      stderr: expect.stringContaining("Tessera needs Bun 0.0.1"),
    });
  },
);
