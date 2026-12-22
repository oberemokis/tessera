import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, expect, it } from "vitest";
import { git } from "./git-root.ts";
import { registerProject } from "./roots.ts";
import { allocate } from "./allocation.ts";
import { createStageRunner, executeStage } from "./execution.ts";

let root: string;

beforeEach(
  /** Create a temporary workspace root and resolve its real path. */
  function createProviderRoot() {
    root = realpathSync(mkdtempSync(join(tmpdir(), "provider-")));
  },
);

afterEach(
  /** Remove the temporary workspace root and its contents after each test. */
  function removeProviderRoot() {
    return rmSync(root, {
      recursive: true,
      force: true,
    });
  },
);

/** Always grant permission to run the requested tool. */
const allow = () => Effect.succeed(true);

const setup = Effect.sync(
  /** Return the current test root as a locally owned workspace. */
  function localTestWorkspace() {
    return {
      path: root,
      ownership: "local" as const,
    };
  },
);

/** Build a provider request defaulting to pwd and no required controls. */
function stage(provider: string, required: string[] = [], tool = "pwd") {
  return {
    provider,
    required,
    tool,
  };
}

it(
  "runs locally and checks the current grant again after setup and on retry",
  /** Local execution rechecks permission after setup and on each retry. */
  async function recheckLocalGrant() {
    let permitted = true;

    /** Defer reading the current tool grant until authorization runs. */
    const check = () =>
      Effect.sync(
        /** Return whether the test currently permits tool execution. */
        function currentToolGrant() {
          return permitted;
        },
      );

    const runStage = createStageRunner({}, check);

    const run = runStage(stage("local"), setup);

    expectLocalDirectoryOutput((await Effect.runPromise(run)).output, root + "\n");

    permitted = false;

    expectRevokedRetryDenied((await Effect.runPromise(Effect.flip(run)))._tag, "ToolDenied");

    /** Arrange to revoke the tool grant when workspace setup completes. */
    function scheduleGrantRevocation() {
      return Effect.sync(
        /** Withdraw permission for subsequent tool authorization requests. */
        function revokeToolGrant() {
          permitted = false;
        },
      );
    }

    const revoked = setup.pipe(Effect.tap(scheduleGrantRevocation));

    permitted = true;

    expectSetupRevocationDenied(
      (await Effect.runPromise(Effect.flip(runStage(stage("local"), revoked))))._tag,
      "ToolDenied",
    );
  },
);

/** The local command prints the test root followed by a newline. */
function expectLocalDirectoryOutput(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** The local stage rejects the retry with ToolDenied after permission revocation. */
function expectRevokedRetryDenied(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** Revoking permission during setup makes local execution fail with ToolDenied. */
function expectSetupRevocationDenied(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

it(
  "executes inside a managed checkout without advertising process isolation",
  {
    timeout: 60000,
  },

  /** Worktree execution uses the managed checkout without claiming process isolation. */
  async function runInManagedCheckout() {
    await git(root, "init", "-q");

    writeFileSync(join(root, ".gitignore"), "/.tessera/local/\n");

    await git(root, "add", ".gitignore");

    await git(
      root,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );

    const project = await Effect.runPromise(registerProject(root));

    const base = (await git(root, "rev-parse", "HEAD")).trim();

    const request = {
      taskId: "TASK-a",
      executionId: "EXEC-one",
      ownership: "managed",
      base,
      dirty: "reject",
      setup: [],
    };

    const prepare = allocate(project, request, {});

    const result = await Effect.runPromise(executeStage(stage("worktree"), {}, allow, prepare));

    expectWorktreeDirectoryOutput(result.output, result.workspace.path + "\n");

    expectManagedWorktreeLocation(
      result.workspace.path.startsWith(join(root, ".tessera/local/worktrees") + "/"),
      true,
    );

    expectFixedToolsOnly(result.controls, ["fixed-tools"]);
  },
);

/** The tool prints the managed workspace path followed by a newline. */
function expectWorktreeDirectoryOutput(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** The workspace resides beneath the project's .tessera/local/worktrees directory. */
function expectManagedWorktreeLocation(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** The worktree provider reports only fixed tools, not process isolation. */
function expectFixedToolsOnly(observed: readonly string[], expected: readonly string[]) {
  expect(observed).toEqual(expected);
}

it.each(["local", "worktree", "sandbox", "container"])(
  "blocks missing controls and alternate tools before %s setup",

  /** Every provider rejects alternate tools and unsupported controls before workspace setup. */
  async function rejectUnsupportedStageRequests(provider) {
    const marker = join(root, "setup");

    /** Arrange to record workspace setup by writing a marker file. */
    function scheduleSetupMarker() {
      return Effect.sync(
        /** Write a marker file recording that workspace setup started. */
        function writeSetupMarker() {
          return writeFileSync(marker, "started");
        },
      );
    }

    const prepare = setup.pipe(Effect.tap(scheduleSetupMarker));

    const runStage = createStageRunner({}, allow);

    for (const tool of ["shell", "mkdir"]) {
      const denied = runStage(stage(provider, [], tool), prepare);

      expectAlternateToolsDenied((await Effect.runPromise(Effect.flip(denied)))._tag, "ToolDenied");
    }

    const control = provider === "container" ? "unknown" : "private-pid";

    const missing = runStage(stage(provider, [control]), prepare);

    expectMissingControlFailure(
      (await Effect.runPromise(Effect.flip(missing)))._tag,
      "IsolationUnavailable",
    );

    expectSetupSkipped(existsSync(marker), false);
  },
);

/** Each provider rejects shell and mkdir requests with ToolDenied. */
function expectAlternateToolsDenied(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** Each provider reports IsolationUnavailable for an unsupported required control. */
function expectMissingControlFailure(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** Rejected tool and control requests leave no setup marker. */
function expectSetupSkipped(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

it(
  "never substitutes a local command when isolation is unavailable",
  /** Unavailable isolation never triggers a fallback to local execution. */
  async function refuseLocalFallback() {
    const prepare = Effect.die("unexpected setup");

    for (const provider of ["sandbox", "container"]) {
      const run = executeStage(stage(provider, ["read-only"]), {}, allow, prepare);

      expectUnconfiguredIsolationFailure(
        (await Effect.runPromise(Effect.flip(run)))._tag,
        "IsolationUnavailable",
      );
    }
  },
);

/** Unconfigured sandbox and container providers report IsolationUnavailable for read-only requests. */
function expectUnconfiguredIsolationFailure(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

const isolated = {
  timeout: 60000,
};

it.runIf(process.env.TESSERA_TEST_CONTAINER === "1")(
  "checks a denied mount write before listing the real container workspace",
  isolated,

  /** Container execution verifies write denial before listing the actual workspace. */
  async function verifyContainerBeforeListing() {
    const image = execFileSync(
      "docker",
      ["image", "inspect", "node:24-alpine", "--format", "{{.Id}}"],
      {
        encoding: "utf8",
      },
    ).trim();

    const absent = executeStage(
      stage("container"),
      {
        image: "sha256:" + "0".repeat(64),
      },
      allow,
      Effect.die("unexpected setup"),
    );

    expectMissingImageFailure(
      (await Effect.runPromise(Effect.flip(absent)))._tag,
      "IsolationUnavailable",
    );

    writeFileSync(join(root, "fixture"), "ok");

    const run = executeStage(
      stage("container", ["read-only", "private-pid", "network-none"], "list"),
      {
        image,
      },
      allow,
      setup,
    );

    const result = await Effect.runPromise(run);

    expectContainerListing(
      result,
      {
        cwd: "/workspace",
        pid: 1,
        interfaces: ["lo"],
        write: "EROFS",
      },
      "fixture",
    );

    /** The fixture must be visible from inside the isolated container. */
    function expectContainerListing(
      observed: typeof result,
      expectedIsolation: unknown,
      expectedOutput: string,
    ) {
      expect(observed.observation).toEqual(expectedIsolation);
      expect(observed.output).toContain(expectedOutput);
    }
  },
);

/** An absent container image triggers IsolationUnavailable before workspace setup. */
function expectMissingImageFailure(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

it.runIf(process.env.TESSERA_TEST_SANDBOX === "1")(
  "checks a denied sandbox write before host execution",
  isolated,

  /** Sandbox execution confirms write denial before running the host command. */
  async function verifySandboxBeforeExecution() {
    const run = executeStage(
      stage("sandbox", ["read-only"]),
      {
        sandbox: true,
      },
      allow,
      setup,
    );

    expectSandboxDirectoryOutput((await Effect.runPromise(run)).output, root + "\n");
  },
);

/** The sandboxed command prints the test root followed by a newline. */
function expectSandboxDirectoryOutput(observed: string, expected: string) {
  expect(observed).toBe(expected);
}
