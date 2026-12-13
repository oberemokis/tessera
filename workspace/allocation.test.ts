import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, expect, it } from "vitest";
import { registerProject, provision } from "./roots.ts";
import { allocate, release, renew } from "./allocation.ts";

let root: string;
let sandbox: string;

function git(path: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd: path,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: sandbox, GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), "allocation-")));
  root = join(sandbox, "project");
  git(sandbox, "init", "-q", root);

  writeFileSync(join(root, ".gitignore"), "/.tessera/local/\nignored\n");
  git(root, "add", ".gitignore");
  git(
    root,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "fixture",
  );
});

afterEach(() => rmSync(sandbox, { recursive: true, force: true }));

async function fixture() {
  const project = await Effect.runPromise(registerProject(root));
  const paths = await Effect.runPromise(provision(project, root));
  const base = git(root, "rev-parse", "HEAD");
  const request = {
    taskId: "TASK-a",
    executionId: "EXEC-one",
    ownership: "managed",
    base,
    dirty: "reject",
    setup: ["CI"],
  };

  return { project, paths, request };
}

const slow = { timeout: 60000 };

it(
  "pins a detached commit and only passes approved inputs after explicit dirty consent",
  slow,
  async () => {
    const { project, request, paths } = await fixture();
    writeFileSync(join(root, "draft"), "local");
    writeFileSync(join(root, "ignored"), "private");

    const approved = { CI: "true", other: "not requested" };
    const dirty = { ...request, dirty: "committed-only" };
    const rejected = (input: unknown) =>
      Effect.runPromise(Effect.flip(allocate(project, input, approved)));

    expect((await rejected(request))._tag).toBe("DirtyBase");
    expect((await rejected({ ...dirty, setup: ["other"] }))._tag).toBe("InvalidAllocation");
    expect((await rejected({ ...dirty, base: "0".repeat(40) }))._tag).toBe("BaseMismatch");
    expect(readdirSync(paths.worktrees)).toEqual([]);

    const lease = await Effect.runPromise(allocate(project, dirty, approved));
    expect(lease.environment).toEqual({ CI: "true" });
    expect(git(lease.path, "rev-parse", "HEAD")).toBe(request.base);
    expect(git(lease.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
    expect(existsSync(join(lease.path, "draft"))).toBe(false);
    expect(existsSync(join(lease.path, "ignored"))).toBe(false);
    expect(git(root, "status", "--porcelain")).toBe("?? draft");
  },
);

it(
  "recovers setup in place and fences stale releases without owning the external tree",
  slow,
  async () => {
    const { project, paths, request } = await fixture();
    const path = join(sandbox, "external");
    git(root, "worktree", "add", "-q", "--detach", path, "HEAD");
    const note = join(path, "note");
    writeFileSync(note, "user work");

    const input = { ...request, ownership: "external", path, dirty: "preserve" };
    const before = git(root, "worktree", "list", "--porcelain");
    const failure = await Effect.runPromise(Effect.flip(allocate(project, input, {})));
    expect(failure._tag).toBe("SetupUnavailable");

    const lease = await Effect.runPromise(allocate(project, input, { CI: "true" }));
    expect(lease).toMatchObject({ path, ownership: "external" });
    const other = { ...input, executionId: "EXEC-two" };
    expect(
      (await Effect.runPromise(Effect.flip(allocate(project, other, { CI: "true" }))))._tag,
    ).toBe("LeaseConflict");

    const next = await Effect.runPromise(renew(project, lease));
    expect(next.generation).not.toBe(lease.generation);
    expect((await Effect.runPromise(Effect.flip(release(project, lease))))._tag).toBe(
      "LeaseConflict",
    );
    await Effect.runPromise(release(project, next));

    expect(readFileSync(note, "utf8")).toBe("user work");
    expect(git(root, "worktree", "list", "--porcelain")).toBe(before);
    expect(readdirSync(paths.worktrees)).toEqual([]);
  },
);

it(
  "isolates concurrent executions and resumes only the failed tree without resetting it",
  slow,
  async () => {
    const { project, request, paths } = await fixture();
    const start = (executionId: string) =>
      Effect.runPromise(allocate(project, { ...request, executionId }, { CI: "true" }));

    // Exercise the first-use race as well as concurrent Git allocation.
    rmSync(paths.local, { recursive: true });
    const [one, two] = await Promise.all([start("EXEC-one"), start("EXEC-two")]);
    expect(one.generation).not.toBe(two.generation);
    expect(one.path).not.toBe(two.path);
    writeFileSync(join(one.path, "result"), "one");
    writeFileSync(join(two.path, "result"), "two");

    expect(
      (await Effect.runPromise(Effect.flip(allocate(project, request, { CI: "true" }))))._tag,
    ).toBe("LeaseConflict");
    expect(readFileSync(join(one.path, "result"), "utf8")).toBe("one");
    expect(readFileSync(join(two.path, "result"), "utf8")).toBe("two");

    const third = { ...request, executionId: "EXEC-three" };
    expect((await Effect.runPromise(Effect.flip(allocate(project, third, {}))))._tag).toBe(
      "SetupUnavailable",
    );
    const retained = readdirSync(paths.worktrees)
      .map((name) => join(paths.worktrees, name))
      .find((path) => path !== one.path && path !== two.path);
    if (!retained) throw Error("Missing failed tree");
    writeFileSync(join(retained, "result"), "retained");

    expect((await start("EXEC-three")).path).toBe(retained);
    expect(readFileSync(join(retained, "result"), "utf8")).toBe("retained");
    expect(git(root, "status", "--porcelain")).toBe("");
  },
);

it("blocks a second writer after a worktree move", slow, async () => {
  const { project, request } = await fixture();
  const path = join(sandbox, "original");
  const moved = join(sandbox, "moved");
  git(root, "worktree", "add", "-q", "--detach", path, "HEAD");
  const input = { ...request, ownership: "external", path, setup: [] };
  const first = await Effect.runPromise(allocate(project, input, {}));

  git(root, "worktree", "move", path, moved);
  const second = { ...input, path: moved, executionId: "EXEC-two" };
  expect((await Effect.runPromise(Effect.flip(allocate(project, second, {}))))._tag).toBe(
    "LeaseConflict",
  );

  await Effect.runPromise(release(project, first));
  const reassigned = await Effect.runPromise(allocate(project, second, {}));
  expect(reassigned.path).toBe(moved);
  expect(reassigned.generation).not.toBe(first.generation);
});

it("refuses a replacement checkout during setup recovery", slow, async () => {
  const { project, request } = await fixture();
  const path = join(sandbox, "original");
  git(root, "worktree", "add", "-q", "--detach", path, "HEAD");
  const input = { ...request, ownership: "external", path };
  expect((await Effect.runPromise(Effect.flip(allocate(project, input, {}))))._tag).toBe(
    "SetupUnavailable",
  );

  git(root, "worktree", "move", path, join(sandbox, "moved"));
  git(root, "worktree", "add", "-q", "--detach", path, "HEAD");
  expect(
    (await Effect.runPromise(Effect.flip(allocate(project, input, { CI: "true" }))))._tag,
  ).toBe("LeaseConflict");
});

it("renews after a legitimate commit without changing the original base", slow, async () => {
  const { project, request } = await fixture();
  const lease = await Effect.runPromise(allocate(project, request, { CI: "true" }));
  git(
    lease.path,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "next",
    "--allow-empty",
  );

  const next = await Effect.runPromise(renew(project, lease));
  expect(next.request.base).toBe(request.base);
  expect(git(next.path, "rev-parse", "HEAD")).not.toBe(request.base);
});
