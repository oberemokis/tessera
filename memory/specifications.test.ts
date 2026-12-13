import { Result } from "effect";
import { expect, test } from "vitest";
import { openSpecifications, type Authorize } from "./specifications.ts";

const requirement = {
  schemaVersion: 1,
  id: "REQ-001",
  kind: "requirement",
  title: "Resume",
  status: "proposed",
  acceptanceCriteria: [{ id: "REQ-001.AC-01", description: "Reconcile first" }],
  relations: [{ type: "verified-by", target: "TEST-001", pointer: "/title" }],
  data: {
    "a/b": { "~key": false },
    "~1": 42,
    "": null,
    "01": "key",
    "%20": "literal",
    nested: [0],
  },
};
const scenario = {
  schemaVersion: 2,
  id: "TEST-001",
  kind: "scenario",
  title: "Lost reply",
  summary: "Retry",
  status: "accepted",
  relations: [],
};
const entries = [
  { id: requirement.id, path: "requirements/resume.json" },
  { id: scenario.id, path: "test.json" },
];
const manifest = { schemaVersion: 1, documents: entries };

function files(
  doc: unknown = requirement,
  index: unknown = manifest,
  path = "requirements/resume.json",
) {
  return new Map([
    ["manifest.json", JSON.stringify(index)],
    [path, JSON.stringify(doc)],
    ["test.json", JSON.stringify(scenario)],
  ]);
}

const allow: Authorize = () => true;
function open(source = files(), authorize = allow) {
  return Result.getOrThrow(openSpecifications(source, authorize));
}

function rejects(source: Map<string, string>, reason: string) {
  const result = openSpecifications(source, allow);
  expect(Result.isFailure(result) && result.failure.reason).toBe(reason);
}

test("keep exact reads stable across a file move and object migration", () => {
  const path = "archive/moved.json";
  const moved = { ...manifest, documents: [{ id: requirement.id, path }, ...entries.slice(1)] };
  const migrated = { ...requirement, schemaVersion: 2, summary: "" };

  for (const source of [files(), files(requirement, moved, path), files(migrated, moved, path)]) {
    const read = open(source);

    expect(Result.getOrThrow(read("REQ-001", "/acceptanceCriteria/0/description"))).toBe(
      "Reconcile first",
    );
    expect(Result.getOrThrow(read("REQ-001", ""))).toEqual(migrated);
    expect(Result.isFailure(read("req-001", ""))).toBe(true);
    expect(Result.isFailure(read(path, ""))).toBe(true);
  }
});

test("check the requested subtree on every read without exposing denied IDs", () => {
  let granted = true;
  const read = open(
    files(),
    ({ id, path, pointer }) =>
      granted && id === "REQ-001" && path === "requirements/resume.json" && pointer === "/title",
  );

  expect(Result.getOrThrow(read("REQ-001", "/title"))).toBe("Resume");
  expect(Result.isFailure(read("REQ-001", ""))).toBe(true);
  expect(Result.isFailure(read("REQ-001", "/relations"))).toBe(true);

  granted = false;
  expect(read("REQ-001", "/title")).toEqual(read("unknown", "/title"));
  expect(Result.isFailure(read("REQ-001", "/title"))).toBe(true);
});

test("returned objects and later source edits cannot alter snapshot reads", () => {
  const source = files();
  const read = open(source);
  const output = Result.getOrThrow(read("REQ-001", "/data"));

  source.clear();
  if (output && typeof output === "object") Reflect.set(output, "01", "changed");

  expect(Result.getOrThrow(read("REQ-001", "/data/01"))).toBe("key");
});

test("resolve RFC 6901 tokens exactly once without URI decoding", () => {
  const read = open();
  const cases = [
    ["/data/a~1b/~0key", false],
    ["/data/~01", 42],
    ["/data/", null],
    ["/data/%20", "literal"],
    ["/data/nested/0", 0],
  ] as const;

  for (const [pointer, value] of cases) {
    expect(Result.getOrThrow(read("REQ-001", pointer))).toBe(value);
  }
});

test("reject malformed escapes, inherited keys and invalid array indices", () => {
  const read = open();

  for (const pointer of [
    "title",
    "#/title",
    "/data/~",
    "/data/~2",
    "/constructor",
    "/data/toString",
    "/data//x",
    "/title/length",
  ]) {
    expect(Result.isFailure(read("REQ-001", pointer))).toBe(true);
  }

  for (const token of [
    "",
    "-",
    "+0",
    "-1",
    "00",
    "1",
    "length",
    "1.0",
    "1e0",
    "9007199254740993",
  ]) {
    expect(Result.isFailure(read("REQ-001", "/data/nested/" + token))).toBe(true);
  }
});

test("validate the entire graph before exposing a reader", () => {
  for (const relation of [
    { type: "unknown", target: "TEST-001" },
    { type: "affects", target: "missing" },
    { type: "verified-by", target: "TEST-001", pointer: "/unknown" },
  ]) {
    rejects(
      files({ ...requirement, relations: [relation] }),
      relation.type === "unknown" ? "Document" : "Reference",
    );
  }
});

test("reject duplicate identities, mismatched mappings and unknown versions", () => {
  rejects(
    files(requirement, {
      ...manifest,
      documents: [...entries, { id: "REQ-001", path: "other.json" }],
    }),
    "Duplicate",
  );
  rejects(files({ ...requirement, id: "OTHER" }), "Identity");
  rejects(files({ ...requirement, schemaVersion: 3 }), "Document");
  rejects(files(requirement, { ...manifest, schemaVersion: 0 }), "Manifest");
  rejects(
    files({
      ...requirement,
      acceptanceCriteria: [...requirement.acceptanceCriteria, ...requirement.acceptanceCriteria],
    }),
    "Duplicate",
  );
});

test("reject missing files, noncanonical paths and ambiguous JSON keys", () => {
  const source = files();
  source.delete("test.json");
  rejects(source, "Missing");

  for (const path of ["../out.json", "/root.json", "a//b.json", "a/./b.json", "C:\\file.json"]) {
    rejects(
      files(requirement, { ...manifest, documents: [{ id: "REQ-001", path }] }, path),
      "Path",
    );
  }

  rejects(
    files().set("test.json", JSON.stringify(scenario).replace("{", '{"\\u0069d":"other",')),
    "Json",
  );
  rejects(files().set("test.json", "{} // comment"), "Json");
});

test("bound nesting before decoding extension data", () => {
  const nested = "[".repeat(130) + "0" + "]".repeat(130);
  const text = JSON.stringify({ ...scenario, data: "deep" }).replace('"deep"', nested);

  rejects(files().set("test.json", text), "Json");
});

test("validate forward links to null values and reject malformed target pointers", () => {
  const relation = { type: "affects", target: requirement.id, pointer: "/data/" };
  const references = (pointer: string) =>
    files().set(
      "test.json",
      JSON.stringify({ ...scenario, relations: [{ ...relation, pointer }] }),
    );

  expect(
    Result.getOrThrow(open(references(relation.pointer))("TEST-001", "/relations/0/target")),
  ).toBe("REQ-001");
  rejects(references("/data/~3"), "Reference");
});
