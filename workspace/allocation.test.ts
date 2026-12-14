import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, expect, it } from "vitest";
import { registerProject, provision } from "./roots.ts";
import {
  allocate,
  inspectExternal,
  release,
  renew,
  retireExternal,
  type Lease,
} from "./allocation.ts";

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

function crashWithLock(lease: Lease) {
  const worker = `
    import { Effect } from "effect";
    import { withCheckout } from "./workspace/allocation.ts";
    import { registerProject } from "./workspace/roots.ts";

    const project = await Effect.runPromise(registerProject(process.argv[1]));
    const lease = JSON.parse(process.argv[2]);
    await Effect.runPromise(withCheckout(project, lease, "active", async () => process.exit(79)));
  `;

  const child = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", worker, root, JSON.stringify(lease)],
    {
      env: { HOME: sandbox, PATH: process.env.PATH },
      timeout: 30000,
    },
  );

  expect(child.status, child.stderr.toString()).toBe(79);
}

it("reconciles an abandoned lease lock only after confirmed worker exit", slow, async () => {
  const { project, request, paths } = await fixture();
  const path = join(sandbox, "external");
  git(root, "worktree", "add", "-q", "--detach", path, "HEAD");

  const input = { ...request, ownership: "external", path, dirty: "preserve", setup: [] };
  const lease = await Effect.runPromise(allocate(project, input, {}));
  const note = join(path, "note");
  writeFileSync(note, "keep");

  crashWithLock(lease);
  const retire = retireExternal(project, lease);
  expect((await Effect.runPromise(Effect.flip(retire)))._tag).toBe("LeaseConflict");

  const file = join(paths.state, "lease-" + createHash("sha256").update(path).digest("hex"));
  const receipt: unknown = JSON.parse(readFileSync(file, "utf8"));
  expect(receipt).toEqual([lease.generation, lease.identity, lease.request]);
  expect(readFileSync(join(paths.state, "writer-" + lease.identity), "utf8")).toBe(file);

  rmdirSync(file + ".lock");
  await Effect.runPromise(retire);

  const next = await Effect.runPromise(
    allocate(project, { ...input, executionId: "EXEC-two" }, {}),
  );
  await Effect.runPromise(retire);
  await Effect.runPromise(renew(project, next));
  expect(readFileSync(note, "utf8")).toBe("keep");
});

it("rejects shared external roots at inspection, allocation and reuse", slow, async () => {
  const { project, request } = await fixture();
  const path = join(sandbox, "external");
  git(root, "worktree", "add", "-q", "--detach", path, "HEAD");
  const input = { ...request, setup: [], ownership: "external", path };

  chmodSync(path, 0o775);
  const inspection = inspectExternal(project, path, request.base);
  expect((await Effect.runPromise(Effect.flip(inspection)))._tag).toBe("AllocationFailed");
  expect((await Effect.runPromise(Effect.flip(allocate(project, input, {}))))._tag).toBe(
    "AllocationFailed",
  );

  chmodSync(path, 0o755);
  const lease = await Effect.runPromise(allocate(project, input, {}));

  chmodSync(path, 0o775);
  expect((await Effect.runPromise(Effect.flip(renew(project, lease))))._tag).toBe(
    "AllocationFailed",
  );
});

it("refuses a replacement at an approved external path before reserving it", slow, async () => {
  const { project, request } = await fixture();
  const path = join(sandbox, "external");
  const add = () => git(root, "worktree", "add", "-q", "--detach", path, "HEAD");

  add();
  const original = await Effect.runPromise(inspectExternal(project, path, request.base));

  git(root, "worktree", "move", path, join(sandbox, "moved"));
  add();

  const input = {
    ...request,
    setup: [],
    ownership: "external",
    path,
    expectedIdentity: original.identity,
  };
  const error = await Effect.runPromise(Effect.flip(allocate(project, input, {})));
  expect(error._tag).toBe("LeaseConflict");

  const replacement = await Effect.runPromise(inspectExternal(project, path, request.base));
  const updated = { ...input, expectedIdentity: replacement.identity };
  const lease = await Effect.runPromise(allocate(project, updated, {}));
  expect(lease.identity).toBe(replacement.identity);
});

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
