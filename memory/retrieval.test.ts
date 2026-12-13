import { postgresSuite } from "../state/postgres-fixture.ts";
import { migrate } from "../state/migrations.ts";
import { readArtifact, setReader, storeArtifact } from "../state/postgres-artifacts.ts";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, expect, it } from "vitest";
import { leanContext, retrieve, type ContextScope, type Need, type Access } from "./retrieval.ts";

const source = "find(x)\nother\nfind(y)\n";
const file = { id: "pin", kind: "file", path: "code.ts", required: true } as const;
const callers = { ...file, id: "calls", kind: "callers", symbol: "find" } as const;
const literal = { ...file, id: "hits", kind: "literal", query: "find(" } as const;
const bytes = Buffer.from("protected text");
const digest = createHash("sha256").update(bytes).digest("hex");
const artifact = {
  id: "report",
  kind: "artifact",
  required: true,
  ref: { ownerId: "ACTOR-owner", digest },
} as const;
let scope: ContextScope;
let root: string;
const access: Access = {
  allow: () => Effect.succeed(true),
  readArtifact: () => Effect.succeed(bytes),
};

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "context-")));
  writeFileSync(join(root, file.path), source);

  scope = {
    root,
    actorId: "ACTOR-a",
    projectId: "PROJECT-a",
    execution: "exec",
    snapshot: "tree",
    stage: "review",
    role: "reviewer",
  };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function collect(needs: Need[], permissions = access, provider?: Parameters<typeof retrieve>[3]) {
  return Effect.runPromise(retrieve(scope, needs, permissions, provider));
}

it("pin exact bytes and literal hits but block mandatory caller coverage without lean-ctx", async () => {
  const result = await collect([file, literal, callers]);

  expect(result.ready).toBe(false);
  expect(result.items[0]).toMatchObject({
    text: source,
    origin: "file",
    digest: createHash("sha256").update(source).digest("hex"),
  });
  expect(result.items[1]).toMatchObject({ origin: "ripgrep", text: "1:find(x)\n3:find(y)" });
  expect(result.gaps).toEqual([{ id: "calls", reason: "Coverage", required: true }]);
});

it("distinguish no literal matches from missing optional files", async () => {
  const result = await collect([
    { ...literal, query: "absent" },
    { ...file, path: "missing", required: false },
  ]);

  expect(result.ready).toBe(true);
  expect(result.items[0]?.text).toBe("");
  expect(result.gaps[0]?.id).toBe("pin");
});

it("reject stale results across diverged worktrees at one commit", async () => {
  function git(...args: string[]) {
    return execFileSync("git", args, {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" },
      encoding: "utf8",
    }).trim();
  }
  git("init", "-q");
  git("add", file.path);
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "fixture",
  );

  const sibling = join(root, "sibling");
  git("worktree", "add", "-q", "--detach", sibling, "HEAD");
  try {
    expect(git("-C", sibling, "rev-parse", "HEAD")).toBe(git("rev-parse", "HEAD"));
    writeFileSync(join(sibling, file.path), "changed");
    const provider = leanContext({ ctx_read: async () => source });
    const first = await collect([file], access, provider);
    scope = { ...scope, root: sibling };
    const second = await collect([file], access, provider);

    expect(first.items[0]).toMatchObject({ text: source, origin: "lean-ctx" });
    expect(second.items).toEqual([]);
    expect(second.gaps[0]?.reason).toBe("Stale");
    expect((await collect([file])).items[0]?.text).toBe("changed");
  } finally {
    git("worktree", "remove", "--force", sibling);
  }
}, 30000);

it("distinguish provider denial from outage and independently authorize fallback", async () => {
  const offline = leanContext({
    ctx_read: async () => {
      throw Error("transport");
    },
  });
  const denied = leanContext({ ctx_read: async () => ({ denied: true }) });
  const restricted: Access = {
    ...access,
    allow: (_, __, route) => Effect.succeed(route !== "file"),
  };

  expect((await collect([file], access, denied)).ready).toBe(false);
  expect((await collect([file], access, offline)).ready).toBe(false);
  expect((await collect([file], restricted)).ready).toBe(false);
  expect(
    (await collect([file], access, leanContext({ ctx_read: async () => ({ unavailable: true }) })))
      .ready,
  ).toBe(true);
});

it("exclude escaped and symlinked sources before provider disclosure", async () => {
  symlinkSync(join(root, file.path), join(root, "link"));
  const result = await collect(
    [
      { ...file, path: "link" },
      { ...file, id: "escape", path: "../code.ts" },
    ],
    access,
    leanContext({ ctx_read: async () => source }),
  );

  expect(result.items).toEqual([]);
  expect(result.ready).toBe(false);
});

it("return only a safe gap for denied and corrupt artifacts", async () => {
  for (const readArtifact of [
    () => Effect.fail(Error("protected text")),
    () => Effect.succeed(Buffer.from("wrong")),
  ]) {
    const result = await collect([artifact], { ...access, readArtifact });

    expect(result.ready).toBe(false);
    expect(result.items).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("protected text");
    expect(JSON.stringify(result)).not.toContain(digest);
  }

  const result = await collect([artifact]);
  expect(result.items[0]).toMatchObject({
    text: "protected text",
    ref: artifact.ref,
    origin: "artifact",
  });
});

it("verify caller locations against the scoped source and reject unbound summaries", async () => {
  const coverage = {
    complete: true,
    root,
    snapshot: scope.snapshot,
    path: file.path,
    symbol: "find",
    digest: createHash("sha256").update(source).digest("hex"),
    lines: [1, 3],
  };
  const analyze = (reply: unknown) =>
    collect(
      [callers],
      access,
      leanContext({ ctx_read: async () => source, ctx_callgraph: async () => reply }),
    );

  expect((await analyze(coverage)).items[0]?.text).toBe("1:find(x)\n3:find(y)");
  for (const reply of [
    "no callers",
    { ...coverage, root: "other" },
    { ...coverage, lines: [2] },
    { ...coverage, snapshot: "old" },
  ]) {
    expect((await analyze(reply)).ready).toBe(false);
  }
});

it("recheck the source and grants after provider work", async () => {
  const edit = leanContext({
    ctx_read: async () => {
      writeFileSync(join(root, file.path), "newer");

      return source;
    },
  });
  expect((await collect([file], access, edit)).gaps[0]?.reason).toBe("Stale");

  let allowed = true;
  const revoked = leanContext({
    ctx_read: async () => {
      allowed = false;

      return "newer";
    },
  });
  const result = await collect(
    [file],
    { ...access, allow: () => Effect.sync(() => allowed) },
    revoked,
  );

  expect(result.items).toEqual([]);
  expect(result.gaps[0]?.reason).toBe("Denied");
});

postgresSuite("artifact context", ({ database }) => {
  it("recheck a live PostgreSQL grant on replay without disclosing a denied reference", async () => {
    const db = database();
    const owner = { projectId: scope.projectId, actorId: artifact.ref.ownerId };
    await db.runPromise(migrate);
    await db.runPromise(storeArtifact(owner, bytes, 300));

    const packet = retrieve(scope, [artifact], { allow: access.allow, readArtifact });
    await db.runPromise(setReader(owner, digest, scope.actorId, true));
    expect((await db.runPromise(packet)).items[0]?.text).toBe("protected text");

    await db.runPromise(setReader(owner, digest, scope.actorId, false));
    expect(await db.runPromise(packet)).toEqual({
      items: [],
      ready: false,
      gaps: [{ id: "report", reason: "Unavailable", required: true }],
    });
  });
});
