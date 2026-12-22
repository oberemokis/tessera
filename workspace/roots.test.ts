import { fixtureGit } from "./git-fixture.ts";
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
import { provision, registerProject, permitsPrivateDirectory } from "./roots.ts";

let sandbox: string;
let root: string;
let local: string;

/** Run Git synchronously with the test home and return UTF-8 standard output. */
function git(cwd: string, ...args: string[]) {
  return fixtureGit(sandbox, cwd, ...args);
}

/** Create a test repository, commit the local workspace exclusion, and return its path. */
function repository(name: string) {
  const path = join(sandbox, name);

  mkdirSync(path, {
    mode: 0o755,
  });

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

/** Create a detached worktree at HEAD and return its nested directory path. */
function linked(owner: string, path: string) {
  git(owner, "worktree", "add", "-q", "--detach", path, "HEAD");

  const nested = join(path, "nested");

  mkdirSync(nested);

  return nested;
}

beforeEach(
  /** Create a temporary repository and record its local workspace path. */
  function createProjectFixture() {
    sandbox = realpathSync(mkdtempSync(join(tmpdir(), "tessera roots ")));

    root = repository("main");

    local = join(root, ".tessera/local");
  },
);

afterEach(
  /** Remove the temporary sandbox and all test repositories after each test. */
  function removeProjectSandbox() {
    return rmSync(sandbox, {
      recursive: true,
      force: true,
    });
  },
);

/** Register the original project and return the failure from provisioning the requested path. */
async function provisionFailure(start = root) {
  const registration = await Effect.runPromise(registerProject(root));

  return Effect.runPromise(Effect.flip(provision(registration, start)));
}

const unsafeWorkspace = {
  error: "UnsafeWorkspace",
  created: false,
};

/** Unsafe provisioning must fail without creating the local worktrees directory. */
function expectUnsafeWorkspace(
  observed: Awaited<ReturnType<typeof provisionFailure>>,
  created: boolean,
  expected: typeof unsafeWorkspace,
) {
  expect(observed._tag).toBe(expected.error);
  expect(created).toBe(expected.created);
}

it(
  "rejects foreign ownership even with owner-only permissions",
  /** Private directory access requires matching ownership even with owner-only permissions. */
  function rejectForeignDirectoryOwner() {
    expectForeignOwnerDenied(
      permitsPrivateDirectory(
        {
          uid: 501,
          mode: 0o700,
        },
        502,
      ),
      false,
    );

    expectMatchingOwnerAllowed(
      permitsPrivateDirectory(
        {
          uid: 501,
          mode: 0o700,
        },
        501,
      ),
      true,
    );
  },
);

/** User 502 cannot use user 501's directory despite mode 0700. */
function expectForeignOwnerDenied(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** User 501 can use their own directory with mode 0700. */
function expectMatchingOwnerAllowed(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

it(
  "shares private roots across nested and linked paths without changing the parent",
  {
    timeout: 30000,
  },

  /** Nested and linked paths share private directories without changing the main checkout. */
  async function sharePrivateWorkspaceRoots() {
    const registration = await Effect.runPromise(registerProject(root));

    const nested = join(root, "src");

    mkdirSync(nested);

    const paths = await Effect.runPromise(provision(registration, nested));

    expectProjectWorkspacePaths(paths, {
      root,
      local,
      state: join(local, "state"),
      worktrees: join(local, "worktrees"),
    });

    for (const dir of [paths.local, paths.state, paths.worktrees]) {
      expectOwnerOnlyPermissions(statSync(dir).mode & 0o777, 0o700);
    }

    writeFileSync(join(paths.state, "status.json"), "{}", {
      mode: 0o600,
    });

    const start = linked(root, join(paths.worktrees, "task"));

    writeFileSync(join(start, "changes"), "task");

    expectLinkedRootsReused(await Effect.runPromise(provision(registration, start)), paths);

    expectCleanMainStatus(git(root, "status", "--porcelain", "--untracked-files=all"), "");

    expectNoMainDiff(git(root, "diff", "HEAD"), "");
  },
);

/** Provisioning returns the project root, .tessera/local, and its state and worktrees subdirectories. */
function expectProjectWorkspacePaths(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** The local, state, and worktrees directories each have mode 0700. */
function expectOwnerOnlyPermissions(observed: number, expected: number) {
  expect(observed).toBe(expected);
}

/** Provisioning from the linked worktree returns the same project paths. */
function expectLinkedRootsReused(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Git reports no changes or untracked files in the main checkout. */
function expectCleanMainStatus(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** The main checkout shows no differences from HEAD. */
function expectNoMainDiff(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

it(
  "refuses a linked checkout of another repository and a copied git pointer",
  {
    timeout: 30000,
  },

  /** Provisioning rejects another repository's worktree and a checkout with a copied Git pointer. */
  async function rejectForeignAndCopiedCheckouts() {
    const other = repository("other");

    expectUnsafeWorkspace(
      await provisionFailure(linked(other, join(sandbox, "foreign"))),
      existsSync(join(local, "worktrees")),
      unsafeWorkspace,
    );

    const real = join(sandbox, "linked");

    linked(root, real);

    const alias = join(sandbox, "alias");

    mkdirSync(alias);

    writeFileSync(join(alias, ".git"), readFileSync(join(real, ".git")));

    expectUnsafeWorkspace(
      await provisionFailure(alias),
      existsSync(join(local, "worktrees")),
      unsafeWorkspace,
    );

    expectNoLocalDirectory(existsSync(local), false);
  },
);

/** Neither rejected checkout causes provisioning to create the project's local directory. */
function expectNoLocalDirectory(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

it.each([".tessera", ".tessera/local", ".tessera/local/state"])(
  "rejects a redirected %s before writing",

  /** Provisioning rejects redirected workspace directories before writing through symbolic links. */
  async function rejectRedirectedWorkspaceDirectories(part) {
    const outside = join(sandbox, "outside");

    mkdirSync(outside, {
      mode: 0o700,
    });

    const target = join(root, part);

    mkdirSync(join(target, ".."), {
      recursive: true,
      mode: 0o700,
    });

    symlinkSync(outside, target);

    expectUnsafeWorkspace(
      await provisionFailure(),
      existsSync(join(local, "worktrees")),
      unsafeWorkspace,
    );

    expectNoExternalState(existsSync(join(outside, "state")), false);
  },
);

/** Provisioning creates no state directory inside the symbolic link target. */
function expectNoExternalState(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

it.each(["", ".tessera", ".tessera/local", ".tessera/local/state"])(
  "refuses shared access at %s",

  /** Provisioning rejects mode 0777 on ancestors and 0755 on local or state directories. */
  async function rejectSharedDirectoryPermissions(part) {
    const path = join(root, part);

    mkdirSync(path, {
      recursive: true,
      mode: 0o700,
    });

    chmodSync(path, part.includes("local") ? 0o755 : 0o777);

    expectUnsafeWorkspace(
      await provisionFailure(),
      existsSync(join(local, "worktrees")),
      unsafeWorkspace,
    );
  },
);

it(
  "requires the project ignore rule and refuses already tracked status",
  /** Provisioning requires the root ignore rule and rejects tracked local status files. */
  async function requireIgnoredUntrackedStatus() {
    writeFileSync(join(root, ".gitignore"), "");

    expectUnsafeWorkspace(
      await provisionFailure(),
      existsSync(join(local, "worktrees")),
      unsafeWorkspace,
    );

    expectMissingRuleBlocksCreation(existsSync(local), false);

    writeFileSync(join(root, ".gitignore"), "/.tessera/local/\n");

    mkdirSync(local, {
      recursive: true,
      mode: 0o700,
    });

    writeFileSync(join(local, "status"), "tracked");

    git(root, "add", "-f", ".tessera/local/status");

    expectUnsafeWorkspace(
      await provisionFailure(),
      existsSync(join(local, "worktrees")),
      unsafeWorkspace,
    );
  },
);

/** A missing root ignore rule prevents creation of the local directory. */
function expectMissingRuleBlocksCreation(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

it(
  "rejects a foreign symlink followed by a parent segment before normalization",
  /** Registration and provisioning reject parent traversal through a symlink into another repository. */
  async function rejectForeignSymlinkTraversal() {
    const foreign = repository("foreign");

    const nested = join(foreign, "nested");

    mkdirSync(nested);

    symlinkSync(nested, join(root, "shortcut"));

    const path = root + "/shortcut/..";

    expectUnsafeWorkspace(
      await provisionFailure(path),
      existsSync(join(local, "worktrees")),
      unsafeWorkspace,
    );

    expectTraversalBlocksCreation(existsSync(local), false);

    expectUnsafeProjectRegistration(
      (await Effect.runPromise(Effect.flip(registerProject(path))))._tag,
      "UnsafeWorkspace",
    );
  },
);

/** Rejected symlink traversal leaves the project's local directory absent. */
function expectTraversalBlocksCreation(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** Registration reports UnsafeWorkspace for the foreign symlink followed by a parent segment. */
function expectUnsafeProjectRegistration(observed: string, expected: string) {
  expect(observed).toBe(expected);
}
