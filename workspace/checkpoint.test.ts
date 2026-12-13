import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Effect } from "effect";
import { beforeEach, afterEach, expect, it } from "vitest";
import { allocate, release, renew } from "./allocation.ts";
import { registerProject } from "./roots.ts";
import { git } from "./git-root.ts";
import { checkpoint, compareCandidate, restore, dispose } from "./checkpoint.ts";

let root: string;
let parent: string;
beforeEach(async () => {
  parent = realpathSync(mkdtempSync(join(tmpdir(), "checkpoint-")));
  root = join(parent, "project");
  await git(parent, "init", "-q", root);
  writeFileSync(join(root, ".gitignore"), "/.tessera/local/\nignored\n");
  writeFileSync(join(root, "source"), "base");
  await git(root, "add", "source", ".gitignore");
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
});
afterEach(() => rmSync(parent, { recursive: true, force: true }));

async function fixture(external = false) {
  const project = await Effect.runPromise(registerProject(root));
  const base = (await git(root, "rev-parse", "HEAD")).trim();
  const request = { taskId: "TASK-a", executionId: "EXEC-one", base, dirty: "reject", setup: [] };
  const path = join(parent, "external");
  if (external) await git(root, "worktree", "add", "--detach", path, base);

  const owner = external ? { ownership: "external", path } : { ownership: "managed" };
  const lease = await Effect.runPromise(allocate(project, { ...request, ...owner }, {}));
  return { project, lease };
}

const slow = { timeout: 60000 };
const inputs = { nextStage: "review", approved: ["new"], artifacts: ["a".repeat(64)] };
const done = {
  session: "stopped",
  retentionExpired: true,
  blocked: false,
  action: "cleanup",
} as const;

it(
  "restores approved bytes separately and invalidates a pass on source or artifact drift",
  slow,
  async () => {
    const { project, lease } = await fixture();
    const source = join(lease.path, "source");
    writeFileSync(source, "candidate");
    writeFileSync(join(lease.path, "new"), "approved");
    const index = await git(lease.path, "ls-files", "--stage");
    const saved = await Effect.runPromise(checkpoint(project, lease, inputs));
    const compare = (artifacts = inputs.artifacts) =>
      Effect.runPromise(compareCandidate(project, lease, saved, artifacts));

    expect((await compare()).matches).toBe(true);
    expect((await compare(["b".repeat(64)])).matches).toBe(false);
    writeFileSync(source, "user edit");
    expect(await compare()).toMatchObject({ matches: false, changed: ["source"] });

    const restored = await Effect.runPromise(restore(project, saved));
    expect(restored.nextStage).toBe("review");
    expect(readFileSync(join(restored.path, "source"), "utf8")).toBe("candidate");
    expect(readFileSync(join(restored.path, "new"), "utf8")).toBe("approved");
    expect(readFileSync(source, "utf8")).toBe("user edit");
    expect(await git(lease.path, "ls-files", "--stage")).toBe(index);

    await Effect.runPromise(release(project, lease));
    expect(await Effect.runPromise(dispose(project, lease, saved, done))).toBe("retained");
    expect(existsSync(source)).toBe(true);
  },
);

it(
  "requires the released generation, confirmed stop and retention expiry before cleanup",
  slow,
  async () => {
    const { project, lease } = await fixture();
    const saved = await Effect.runPromise(checkpoint(project, lease, inputs));
    const next = await Effect.runPromise(renew(project, lease));
    const cleanup = (policy: unknown) => Effect.runPromise(dispose(project, next, saved, policy));

    expect(await cleanup(done)).toBe("retained");
    await Effect.runPromise(release(project, next));
    expect(await Effect.runPromise(dispose(project, lease, saved, done))).toBe("retained");

    for (const change of [
      { session: "active" },
      { session: "cancelling" },
      { session: "cancelled" },
      { blocked: true },
      { retentionExpired: false },
      { action: "retain" },
    ]) {
      expect(await cleanup({ ...done, ...change })).toBe("retained");
    }
    expect(await cleanup({ ...done, action: "archive" })).toBe("archived");
    expect(existsSync(next.path)).toBe(true);
    expect(await cleanup(done)).toBe("removed");
    expect(existsSync(next.path)).toBe(false);
    expect((await Effect.runPromise(restore(project, saved))).nextStage).toBe("review");
  },
);

it("retains unexpected ignored files and edits hidden from Git status", slow, async () => {
  const { project, lease } = await fixture();
  const saved = await Effect.runPromise(checkpoint(project, lease, inputs));
  await Effect.runPromise(release(project, lease));
  const clean = () => Effect.runPromise(dispose(project, lease, saved, done));
  const ignored = join(lease.path, "ignored");
  writeFileSync(ignored, "private");
  expect(await clean()).toBe("retained");
  expect(readFileSync(ignored, "utf8")).toBe("private");

  rmSync(ignored);
  await git(lease.path, "update-index", "--assume-unchanged", "source");
  writeFileSync(join(lease.path, "source"), "hidden");
  expect(await git(lease.path, "status", "--porcelain")).toBe("");
  expect(await clean()).toBe("retained");
  expect(existsSync(lease.path)).toBe(true);
});

it("never removes an external checkout", slow, async () => {
  const { project, lease } = await fixture(true);
  const saved = await Effect.runPromise(checkpoint(project, lease, inputs));
  await Effect.runPromise(release(project, lease));
  expect(await Effect.runPromise(dispose(project, lease, saved, done))).toBe("retained");
  expect(existsSync(lease.path)).toBe(true);
});

it("reports index-only drift and restores the original stage metadata", slow, async () => {
  const { project, lease } = await fixture();
  writeFileSync(join(lease.path, "source"), "same bytes");
  const original = await git(lease.path, "ls-files", "--stage", "-z");
  const saved = await Effect.runPromise(checkpoint(project, lease, inputs));

  await git(lease.path, "add", "source");
  const staged = await git(lease.path, "ls-files", "--stage", "-z");
  expect(staged).not.toBe(original);
  const result = await Effect.runPromise(compareCandidate(project, lease, saved, inputs.artifacts));
  expect(result).toMatchObject({ matches: false, changed: ["source"] });

  const restored = await Effect.runPromise(restore(project, saved));
  expect(restored.index).toBe(original);
  expect(await git(lease.path, "ls-files", "--stage", "-z")).toBe(staged);
});
