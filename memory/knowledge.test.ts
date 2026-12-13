import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Result } from "effect";
import { SqlClient } from "effect/sql";
import { beforeEach, expect, test } from "vitest";
import { postgresSuite } from "../state/postgres-fixture.ts";
import { openSpecifications } from "./specifications.ts";
import { knowledge, migrateKnowledge } from "./knowledge.ts";

const scope = { project: "p", workspace: "left" };
const grant = () => true;
const role = { pointers: ["/title"], authorize: grant, bytes: 1024 };
const query = { id: "REQ", direction: "outgoing", type: "verified-by", limit: 1 } as const;

function files(title = "Resume") {
  const base = { schemaVersion: 1, kind: "scenario", status: "accepted", relations: [] };
  const documents = ["REQ", "TEST", "OTHER"].map((id) => ({ id, path: id + ".json" }));
  const relations = [
    { type: "verified-by", target: "TEST" },
    { type: "affects", target: "OTHER" },
  ];

  return new Map([
    ["manifest.json", JSON.stringify({ schemaVersion: 1, documents })],
    ["REQ.json", JSON.stringify({ ...base, id: "REQ", kind: "requirement", title, relations })],
    ["TEST.json", JSON.stringify({ ...base, id: "TEST", title: "Retry" })],
    ["OTHER.json", JSON.stringify({ ...base, id: "OTHER", title: "Unrelated" })],
  ]);
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

function repositories(root: string) {
  const other = join(root, "copy");
  git(root, "init", "-q");
  for (const [name, text] of files()) writeFileSync(join(root, name), text);

  git(root, "add", "*.json");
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
  git(root, "clone", "-q", root, other);
  expect(git(root, "rev-parse", "HEAD")).toBe(git(other, "rev-parse", "HEAD"));

  return other;
}

function snapshot(root: string, committed = false) {
  const source = new Map<string, string>();
  for (const name of files().keys()) {
    source.set(
      name,
      committed ? git(root, "show", "HEAD:" + name) : readFileSync(join(root, name), "utf8"),
    );
  }

  return source;
}

postgresSuite("snapshot knowledge", ({ database }) => {
  beforeEach(async () => {
    await database().runPromise(migrateKnowledge);
  });

  test("separate dirty trees at one commit and rebuild only committed specifications", async () => {
    const root = mkdtempSync(join(tmpdir(), "knowledge-"));
    try {
      const copy = repositories(root);
      writeFileSync(join(root, "REQ.json"), files("Left").get("REQ.json") ?? "");
      writeFileSync(join(copy, "REQ.json"), files("Right").get("REQ.json") ?? "");

      const db = database();
      const left = Result.getOrThrow(knowledge(scope, snapshot(root)));
      const right = Result.getOrThrow(knowledge({ ...scope, workspace: "right" }, snapshot(copy)));
      await Promise.all([
        db.runPromise(left.rebuild),
        db.runPromise(right.rebuild),
        db.runPromise(left.rebuild),
      ]);

      expect(await db.runPromise(left.context("REQ", role))).toEqual({ "/title": "Left" });
      expect(await db.runPromise(right.context("REQ", role))).toEqual({ "/title": "Right" });

      const sql = await db.runPromise(SqlClient.SqlClient);
      await db.runPromise(sql`truncate tessera_knowledge`);
      const source = snapshot(root, true);
      source.set("local-status.json", '{"run":"secret"}');
      const clean = Result.getOrThrow(knowledge(scope, source));
      await db.runPromise(clean.rebuild);

      const exact = Result.getOrThrow(openSpecifications(source, grant));
      expect(await db.runPromise(clean.context("REQ", role))).toEqual({
        "/title": Result.getOrThrow(exact("REQ", "/title")),
      });
      expect(await db.runPromise(sql`select id from tessera_knowledge order by id`)).toEqual([
        { id: "OTHER" },
        { id: "REQ" },
        { id: "TEST" },
      ]);
      expect(await db.runPromise(sql`select to_regclass('tessera_journal') as journal`)).toEqual([
        { journal: null },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  test("project only authorized fields and bound typed neighbors in both directions", async () => {
    const index = Result.getOrThrow(knowledge(scope, files()));
    const db = database();
    await db.runPromise(index.rebuild);

    expect(await db.runPromise(index.related(query, role))).toEqual([
      { id: "TEST", fields: { "/title": "Retry" } },
    ]);
    expect(
      await db.runPromise(index.related({ ...query, id: "TEST", direction: "incoming" }, role)),
    ).toEqual([{ id: "REQ", fields: { "/title": "Resume" } }]);

    for (const policy of [
      { ...role, bytes: 2 },
      { ...role, pointers: ["/absent"] },
      { ...role, authorize: ({ id }: { id: string }) => id !== "TEST" },
    ]) {
      expect(await db.runPromise(Effect.flip(index.related(query, policy)))).toMatchObject({
        _tag: "ContextUnavailable",
      });
    }
  });

  test("fail mandatory reads on scope, content or graph drift and repair by rebuilding", async () => {
    const db = database();
    const index = Result.getOrThrow(knowledge(scope, files()));
    await db.runPromise(index.rebuild);

    for (const other of [
      knowledge({ ...scope, project: "q" }, files()),
      knowledge({ ...scope, workspace: "w" }, files()),
      knowledge(scope, files("edited")),
    ]) {
      const stale = Result.getOrThrow(other);
      expect(await db.runPromise(Effect.flip(stale.context("TEST", role)))).toMatchObject({
        _tag: "ContextUnavailable",
      });
    }

    const sql = await db.runPromise(SqlClient.SqlClient);
    await db.runPromise(sql`delete from tessera_knowledge where id='TEST'`);
    expect(await db.runPromise(Effect.flip(index.related(query, role)))).toMatchObject({
      _tag: "ContextUnavailable",
    });

    await db.runPromise(index.rebuild);
    await db.runPromise(sql`update tessera_knowledge set document='{}' where id='REQ'`);
    expect(await db.runPromise(Effect.flip(index.context("REQ", role)))).toMatchObject({
      _tag: "ContextUnavailable",
    });
    await db.runPromise(index.rebuild);
    expect(await db.runPromise(index.context("REQ", role))).toEqual({ "/title": "Resume" });
  });

  test("roll back a partial replacement and reject altered hashes and edges", async () => {
    const db = database();
    const sql = await db.runPromise(SqlClient.SqlClient);
    const index = Result.getOrThrow(knowledge(scope, files()));
    await db.runPromise(index.rebuild);

    await db.runPromise(
      sql`alter table tessera_knowledge add constraint reject_test check(id<>'TEST') not valid`,
    );
    await expect(db.runPromise(index.rebuild)).rejects.toThrow();
    expect(await db.runPromise(index.related(query, role))).toEqual([
      { id: "TEST", fields: { "/title": "Retry" } },
    ]);

    await db.runPromise(sql`update tessera_knowledge set edges='[]' where id='REQ'`);
    expect(await db.runPromise(Effect.flip(index.related(query, role)))).toMatchObject({
      _tag: "ContextUnavailable",
    });

    await db.runPromise(sql`update tessera_knowledge set hash='invalid' where id='OTHER'`);
    expect(await db.runPromise(Effect.flip(index.context("OTHER", role)))).toMatchObject({
      _tag: "ContextUnavailable",
    });
  });

  test("reject overflow rather than silently dropping a required neighbor", async () => {
    const source = files();
    const text = source.get("REQ.json") ?? "";
    source.set("REQ.json", text.replace("affects", "verified-by"));

    const index = Result.getOrThrow(knowledge(scope, source));
    const db = database();
    await db.runPromise(index.rebuild);

    expect(await db.runPromise(Effect.flip(index.related(query, role)))).toMatchObject({
      _tag: "ContextUnavailable",
    });
    expect(await db.runPromise(index.related({ ...query, limit: 2 }, role))).toHaveLength(2);
  });
});
