import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { applyPatch } from "./patch.ts";
import { propose, publish } from "./changes.ts";

const base = { schemaVersion: 1, status: "accepted", relations: [] };
const req = {
  ...base,
  id: "REQ",
  title: "Resume",
  kind: "requirement",
  acceptanceCriteria: [{ id: "AC", description: "Reconcile" }],
};
const decision = { ...base, id: "ADR", title: "Journal", kind: "decision" };
const manifest = {
  schemaVersion: 1,
  documents: [
    { id: "REQ", path: "req.json" },
    { id: "ADR", path: "adr.json" },
  ],
};
const files = new Map([
  ["manifest.json", JSON.stringify(manifest)],
  ["req.json", JSON.stringify(req)],
  ["adr.json", JSON.stringify(decision)],
]);
const plan = {
  project: "p",
  revision: "code-1",
  inputs: "a".repeat(64),
  links: [
    {
      requirement: "REQ",
      criterion: "AC",
      decision: "ADR",
      symbol: "runtime.resume",
      test: "resume.test",
      command: ["vitest", "resume.test"],
      tool: "vitest",
      trials: ["unit"],
    },
  ],
};
const observed = { exports: ["runtime.resume"], tests: ["resume.test"] };
const report = { ownerId: "ci", digest: "b".repeat(64) };

function edit(id: string, text: string, title: string) {
  const expected = createHash("sha256").update(text).digest("hex");

  return { id, expected, patch: [{ op: "replace", path: "/title", value: title }] };
}

const edits = [
  edit("REQ", JSON.stringify(req), "Recover"),
  edit("ADR", JSON.stringify(decision), "Log"),
];
function evidence(candidate: ReturnType<typeof propose>["candidate"]) {
  const record = {
    candidate,
    criterion: "AC",
    tool: "vitest",
    trial: "unit",
    observation: "run-1",
    source: "fresh",
    command: ["vitest", "resume.test"],
    operation: "completed",
    check: "passed",
    failures: [],
    measurement: null,
    report,
  };

  return {
    records: [record],
    verified: [report],
    ...observed,
    observedAt: candidate,
    approval: candidate,
  };
}

it("apply all six operations in sequence with escaped names and array insertion", () => {
  const original = { "a/b": [1, 2], "~": false };
  const result = applyPatch(original, [
    { op: "test", path: "/~0", value: false },
    { op: "add", path: "/a~1b/1", value: 3 },
    { op: "move", from: "/a~1b/0", path: "/a~1b/-" },
    { op: "copy", from: "/a~1b", path: "/copy" },
    { op: "remove", path: "/copy/0" },
    { op: "replace", path: "/copy/0", value: null },
  ]);

  expect(result).toEqual({ "a/b": [3, 2, 1], "~": false, copy: [null, 1] });
  expect(original["a/b"]).toEqual([1, 2]);
});

it("reject invalid pointers, inherited properties, recursive moves and failed preconditions", () => {
  for (const op of [
    { op: "remove", path: "/constructor" },
    { op: "replace", path: "/missing", value: true },
    { op: "add", path: "/list/01", value: 2 },
    { op: "add", path: "/list/2", value: 2 },
    { op: "add", path: "/~2", value: 2 },
    { op: "move", from: "/list", path: "/list/0" },
    { op: "test", path: "/list", value: [] },
    { op: "copy", path: "/copy" },
  ])
    expect(() => applyPatch({ list: [1] }, [op])).toThrow();
});

it("publish a complete batch only with explicit approval and fresh evidence", () => {
  const proposal = propose(files, edits, plan);
  const proof = evidence(proposal.candidate);

  expect(files.get("req.json")).toBe(JSON.stringify(req));
  expect(publish(files, edits, plan, { ...proof, approval: null }).published).toBe(false);
  expect(publish(files, edits, plan, { ...proof, verified: [] }).published).toBe(false);

  const result = publish(files, edits, plan, proof);
  if (!result.published) throw Error("Expected publication");

  expect(JSON.parse(result.files.get("req.json") ?? "")).toMatchObject({ title: "Recover" });
  expect(JSON.parse(result.files.get("adr.json") ?? "")).toMatchObject({ title: "Log" });
  expect(result.trace[0]).toMatchObject({ ...plan.links[0], samples: ["run-1"] });
});

it("invalidate historical approval and observations even for an unpatched documentation edit", () => {
  const one = edits.slice(0, 1);
  const first = propose(files, one, plan);
  const proof = evidence(first.candidate);
  const current = new Map(files).set("adr.json", JSON.stringify(decision) + "\n");
  const next = propose(current, one, plan);

  expect(next.candidate).not.toEqual(first.candidate);
  expect(publish(current, one, plan, proof).published).toBe(false);
  expect(publish(current, one, plan, { ...proof, approval: next.candidate }).published).toBe(false);
  expect(publish(files, one, plan, proof).published).toBe(true);
});

it("reject a stale second edit and dangling links without changing any source", () => {
  const newer = new Map(files).set("adr.json", JSON.stringify({ ...decision, title: "Newer" }));
  const before = new Map(newer);

  expect(() => propose(newer, edits, plan)).toThrow("Stale");
  expect(newer).toEqual(before);

  const broken = {
    ...edits[0],
    patch: [{ op: "add", path: "/relations/-", value: { type: "affects", target: "missing" } }],
  };
  expect(() => propose(files, [broken], plan)).toThrow("Graph");
  expect(files.get("req.json")).toBe(JSON.stringify(req));
});

it("report missing decisions, exports, tests and unmapped criteria instead of accepting drift", () => {
  const proposal = propose(files, edits, plan);
  const proof = evidence(proposal.candidate);
  const result = publish(files, edits, plan, { ...proof, exports: [], tests: [] });

  expect(result.published).toBe(false);
  expect(result.drift).toEqual(
    expect.arrayContaining(["Export:runtime.resume", "Test:resume.test"]),
  );
  const changed = {
    ...plan,
    links: plan.links.map((link) => ({ ...link, decision: "absent", criterion: "other" })),
  };

  expect(publish(files, edits, changed, proof).drift).toEqual(
    expect.arrayContaining(["Decision:absent", "Unmapped:AC"]),
  );
});

it("compare JSON numbers by value and preserve ordinary prototype-named members", () => {
  const value = applyPatch({ n: -0 }, [
    { op: "test", path: "", value: { n: 0 } },
    { op: "add", path: "/__proto__", value: { flag: true } },
    { op: "test", path: "/__proto__/flag", value: true },
  ]);

  expect(value).toEqual(JSON.parse('{"n":-0,"__proto__":{"flag":true}}'));
  expect(Object.hasOwn(Object.prototype, "flag")).toBe(false);
});

it("reject unrelated command results and stale observations of the implementation", () => {
  const proposal = propose(files, edits, plan);
  const proof = evidence(proposal.candidate);
  const records = proof.records.map((record) => ({ ...record, command: ["vitest", "other.test"] }));

  expect(publish(files, edits, plan, { ...proof, records }).drift).toContain("Command:AC");
  expect(
    publish(files, edits, plan, {
      ...proof,
      observedAt: { ...proposal.candidate, revision: "old" },
    }).drift,
  ).toContain("Inventory");
});

it("reject a changed batch even if someone modifies the preview after review", () => {
  const proposal = propose(files, edits, plan);
  const proof = evidence(proposal.candidate);
  proposal.preview.clear();

  const changed = [edit("REQ", JSON.stringify(req), "Skip"), ...edits.slice(1)];
  const result = publish(files, changed, plan, proof);

  expect(result.published).toBe(false);
  expect(result).not.toHaveProperty("files");
  expect(result.drift).toEqual(expect.arrayContaining(["Approval", "Evidence:AC"]));
});
