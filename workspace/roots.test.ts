import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Effect } from "effect";
import { provision, registerProject, permitsDirectory } from "./roots.ts";

let sandbox: string;
let root: string;
let local: string;

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: sandbox, GIT_CONFIG_NOSYSTEM: "1" },
  });
}

function repository(name: string) {
  const path = join(sandbox, name);
  mkdirSync(path, { mode: 0o755 });
  git(path, "init", "-q");
  writeFileSync(join(path, ".gitignore"), "/.tessera/local/\n");
  git(path, "add", ".gitignore");
  git(
    path,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "fixture",
  );

  return path;
}

function linked(owner: string, path: string) {
  git(owner, "worktree", "add", "-q", "--detach", path, "HEAD");
  const nested = join(path, "nested");
  mkdirSync(nested);

  return nested;
}

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), "tessera roots ")));
  root = repository("main");
  local = join(root, ".tessera/local");
});

afterEach(() => rmSync(sandbox, { recursive: true, force: true }));

async function rejected(start = root) {
  const registration = await Effect.runPromise(registerProject(root));
  const failure = await Effect.runPromise(Effect.flip(provision(registration, start)));

  expect(failure._tag).toBe("UnsafeWorkspace");
  expect(existsSync(join(local, "worktrees"))).toBe(false);
}

it("rejects foreign ownership even with owner-only permissions", () => {
  expect(permitsDirectory({ uid: 501, mode: 0o700 }, 502, true)).toBe(false);
  expect(permitsDirectory({ uid: 501, mode: 0o700 }, 501, true)).toBe(true);
});

it(
  "shares private roots across nested and linked paths without changing the parent",
  { timeout: 30000 },
  async () => {
    const registration = await Effect.runPromise(registerProject(root));
    const nested = join(root, "src");
    mkdirSync(nested);

    const paths = await Effect.runPromise(provision(registration, nested));
    expect(paths).toEqual({
      root,
      local,
      state: join(local, "state"),
      worktrees: join(local, "worktrees"),
    });

    for (const dir of [paths.local, paths.state, paths.worktrees]) {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }

    writeFileSync(join(paths.state, "status.json"), "{}", { mode: 0o600 });
    const start = linked(root, join(paths.worktrees, "task"));
    writeFileSync(join(start, "changes"), "task");

    expect(await Effect.runPromise(provision(registration, start))).toEqual(paths);
    expect(git(root, "status", "--porcelain", "--untracked-files=all")).toBe("");
    expect(git(root, "diff", "HEAD")).toBe("");
  },
);

it(
  "refuses a linked checkout of another repository and a copied git pointer",
  { timeout: 30000 },
  async () => {
    const other = repository("other");
    await rejected(linked(other, join(sandbox, "foreign")));

    const real = join(sandbox, "linked");
    linked(root, real);
    const alias = join(sandbox, "alias");
    mkdirSync(alias);
    writeFileSync(join(alias, ".git"), readFileSync(join(real, ".git")));

    await rejected(alias);
    expect(existsSync(local)).toBe(false);
  },
);

it.each([".tessera", ".tessera/local", ".tessera/local/state"])(
  "rejects a redirected %s before writing",
  async (part) => {
    const outside = join(sandbox, "outside");
    mkdirSync(outside, { mode: 0o700 });
    const target = join(root, part);
    mkdirSync(join(target, ".."), { recursive: true, mode: 0o700 });
    symlinkSync(outside, target);

    await rejected();
    expect(existsSync(join(outside, "state"))).toBe(false);
  },
);

it.each(["", ".tessera", ".tessera/local", ".tessera/local/state"])(
  "refuses shared access at %s",
  async (part) => {
    const path = join(root, part);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    chmodSync(path, part.includes("local") ? 0o755 : 0o777);

    await rejected();
  },
);

it("requires the project ignore rule and refuses already tracked status", async () => {
  writeFileSync(join(root, ".gitignore"), "");
  await rejected();
  expect(existsSync(local)).toBe(false);

  writeFileSync(join(root, ".gitignore"), "/.tessera/local/\n");
  mkdirSync(local, { recursive: true, mode: 0o700 });
  writeFileSync(join(local, "status"), "tracked");
  git(root, "add", "-f", ".tessera/local/status");

  await rejected();
});

it("rejects a foreign symlink followed by a parent segment before normalization", async () => {
  const foreign = repository("foreign");
  const nested = join(foreign, "nested");
  mkdirSync(nested);
  symlinkSync(nested, join(root, "shortcut"));

  const path = root + "/shortcut/..";
  await rejected(path);
  expect(existsSync(local)).toBe(false);
  expect((await Effect.runPromise(Effect.flip(registerProject(path))))._tag).toBe(
    "UnsafeWorkspace",
  );
});
