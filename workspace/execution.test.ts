import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, expect, it } from "vitest";
import { git } from "./git-root.ts";
import { registerProject } from "./roots.ts";
import { allocate } from "./allocation.ts";
import { executeStage } from "./execution.ts";

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "provider-")));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const allow = () => Effect.succeed(true);
const setup = Effect.sync(() => ({ path: root, ownership: "local" as const }));
const stage = (provider: string, required: string[] = [], tool = "pwd") => ({
  provider,
  required,
  tool,
});

it("runs locally and checks the current grant again after setup and on retry", async () => {
  let permitted = true;
  const check = () => Effect.sync(() => permitted);
  const run = executeStage(stage("local"), {}, check, setup);

  expect((await Effect.runPromise(run)).output).toBe(root + "\n");
  permitted = false;
  expect((await Effect.runPromise(Effect.flip(run)))._tag).toBe("ToolDenied");

  const revoked = setup.pipe(
    Effect.tap(() =>
      Effect.sync(() => {
        permitted = false;
      }),
    ),
  );
  permitted = true;
  expect(
    (await Effect.runPromise(Effect.flip(executeStage(stage("local"), {}, check, revoked))))._tag,
  ).toBe("ToolDenied");
});

it(
  "executes inside a managed checkout without advertising process isolation",
  { timeout: 60000 },
  async () => {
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
    expect(result.output).toBe(result.workspace.path + "\n");
    expect(result.workspace.path.startsWith(join(root, ".tessera/local/worktrees") + "/")).toBe(
      true,
    );
    expect(result.controls).toEqual(["fixed-tools"]);
  },
);

it.each(["local", "worktree", "sandbox", "container"])(
  "blocks missing controls and alternate tools before %s setup",
  async (provider) => {
    const marker = join(root, "setup");
    const prepare = setup.pipe(
      Effect.tap(() => Effect.sync(() => writeFileSync(marker, "started"))),
    );

    for (const tool of ["shell", "mkdir"]) {
      const denied = executeStage(stage(provider, [], tool), {}, allow, prepare);
      expect((await Effect.runPromise(Effect.flip(denied)))._tag).toBe("ToolDenied");
    }

    const control = provider === "container" ? "unknown" : "private-pid";
    const missing = executeStage(stage(provider, [control]), {}, allow, prepare);
    expect((await Effect.runPromise(Effect.flip(missing)))._tag).toBe("IsolationUnavailable");
    expect(existsSync(marker)).toBe(false);
  },
);

it("never substitutes a local command when isolation is unavailable", async () => {
  const prepare = Effect.die("unexpected setup");
  for (const provider of ["sandbox", "container"]) {
    const run = executeStage(stage(provider, ["read-only"]), {}, allow, prepare);
    expect((await Effect.runPromise(Effect.flip(run)))._tag).toBe("IsolationUnavailable");
  }
});

const isolated = { timeout: 60000 };
it.runIf(process.env.TESSERA_TEST_CONTAINER === "1")(
  "checks a denied mount write before listing the real container workspace",
  isolated,
  async () => {
    const image = execFileSync(
      "docker",
      ["image", "inspect", "node:24-alpine", "--format", "{{.Id}}"],
      { encoding: "utf8" },
    ).trim();
    const absent = executeStage(
      stage("container"),
      { image: "sha256:" + "0".repeat(64) },
      allow,
      Effect.die("unexpected setup"),
    );
    expect((await Effect.runPromise(Effect.flip(absent)))._tag).toBe("IsolationUnavailable");

    writeFileSync(join(root, "fixture"), "ok");

    const run = executeStage(
      stage("container", ["read-only", "private-pid", "network-none"], "list"),
      { image },
      allow,
      setup,
    );
    const result = await Effect.runPromise(run);
    expect(result.observation).toEqual({
      cwd: "/workspace",
      pid: 1,
      interfaces: ["lo"],
      write: "EROFS",
    });
    expect(result.output).toContain("fixture");
  },
);

it.runIf(process.env.TESSERA_TEST_SANDBOX === "1")(
  "checks a denied sandbox write before host execution",
  isolated,
  async () => {
    const run = executeStage(stage("sandbox", ["read-only"]), { sandbox: true }, allow, setup);
    expect((await Effect.runPromise(run)).output).toBe(root + "\n");
  },
);
