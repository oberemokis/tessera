import { readFileSync } from "node:fs";
import { Schema } from "effect";
import { expect, test } from "vitest";
import {
  Backlog,
  IssueMap,
  nextTask,
  validate,
  contractText,
  Reports,
  resolveReport,
} from "./task-contract.ts";

const read = (path: string): unknown => JSON.parse(readFileSync(`docs/tasks/${path}.json`, "utf8"));
const source = Schema.decodeUnknownSync(Backlog)(read("backlog"));
const mapping = Schema.decodeUnknownSync(IssueMap)(read("github-issues"));

const tasks = source.tasks.slice(0, 3).map((t) => ({ ...t, evidence: [] }));
const map = { ...mapping, issues: mapping.issues.slice(0, 3) };
const pageInfo = { hasNextPage: false };

function fixture() {
  return map.issues.map((i) => ({
    number: i.number,
    state: "OPEN" as const,
    body: `<!-- tessera-plan:${i.id} -->`,
    labels: { nodes: [{ name: "scope:planned" }], pageInfo },
    blockedBy: { nodes: i.number === 1 ? [] : [{ number: i.number - 1 }], pageInfo },
    subIssues: { nodes: Array<{ number: number }>(), pageInfo },
  }));
}

function firstTaskFixture() {
  const [first, ...rest] = tasks;
  if (!first) throw Error("Missing first task");

  const live = fixture();
  const issue = live[0];
  if (!issue) throw Error("Missing first issue");

  const closed = [{ ...issue, state: "CLOSED" as const }, ...live.slice(1)];
  const revision = "a".repeat(40);

  const completed = {
    ...first,
    verified_revision: revision,
    completion_report: "docs/reports.json#/A-01/01",
    evidence: first.acceptance_ids.map((acceptance_id) => ({
      acceptance_id,
      revision,
      result: "pass" as const,
      check: "fixture",
      artifact: "docs/reports.json#/A-01/01",
    })),
  };

  return { first, rest, live, issue, closed, completed };
}

test("a stale pass or closed issue cannot authorize a dependent task", () => {
  const { rest, closed, completed } = firstTaskFixture();

  expect(nextTask(tasks, map, closed).state).toBe("blocked");
  expect(
    nextTask([{ ...completed, verified_revision: "b".repeat(40) }, ...rest], map, closed).state,
  ).toBe("blocked");
  expect(nextTask([completed, ...rest], map, closed)).toMatchObject({ id: "A-02" });
});

test("resume the active claim before selecting another task", () => {
  const { rest, live, issue, completed } = firstTaskFixture();

  issue.labels.nodes.push({ name: "status:active" });

  expect(nextTask([completed, ...rest], map, live)).toMatchObject({ state: "resume", id: "A-01" });
});

test("validate the report path and exclude evidence from the contract digest", () => {
  const { first, rest, completed } = firstTaskFixture();

  expect(() => validate([{ ...completed, completion_report: "core/" }, ...rest], map)).toThrow(
    /report/,
  );

  expect(contractText({ ...source, tasks: [first] })).toBe(
    contractText({ ...source, tasks: [completed] }),
  );
  expect(contractText({ ...source, tasks: [first] })).not.toBe(
    contractText({ ...source, tasks: [{ ...first, title: "Changed" }] }),
  );
});

test("a live proposal cannot be a release prerequisite", () => {
  const live = fixture();
  live[0]?.blockedBy.nodes.push({ number: 3 });
  const proposed = { scope: "proposal" as const };

  expect(() =>
    nextTask(
      tasks.map((t) => (t.id === "A-03" ? { ...t, ...proposed } : t)),
      { ...map, issues: map.issues.map((i) => (i.number === 3 ? { ...i, ...proposed } : i)) },
      live,
    ),
  ).toThrow(/Proposal/);
});
test("use live dependencies, skip a blocked task and resume a claim", () => {
  const live = fixture();
  live[0]?.labels.nodes.push({ name: "status:blocked" });
  live[2]?.blockedBy.nodes.pop();
  live[2]?.labels.nodes.push({ name: "status:active" });

  expect(nextTask(tasks, map, live)).toMatchObject({ state: "resume", id: "A-03" });
});

test("reject a parent completion cycle or mismatched task IDs", () => {
  const live = fixture();
  live[0]?.subIssues.nodes.push({ number: 2 });

  expect(() => nextTask(tasks, map, live)).toThrow(/cycle/);
  expect(() => validate(tasks, { ...map, issues: map.issues.slice(1) })).toThrow(/mapping/);
});

test("a report must match the selected version, revision and every criterion", () => {
  const reports = Schema.decodeUnknownSync(Reports)(read("../reports"));
  const first = source.tasks[0];
  const original = resolveReport(first, reports);

  const pointer = "docs/reports.json#/A-01/02";
  const retry = {
    ...first,
    completion_report: pointer,
    evidence: first.evidence.map((e) => ({ ...e, artifact: pointer })),
  };

  expect(() => resolveReport(retry, reports)).toThrow(/report/);

  const withRetry = (report: typeof original) => ({ "A-01": { "01": original, "02": report } });

  expect(() => resolveReport(retry, withRetry({ ...original, revision: "b".repeat(40) }))).toThrow(
    /report/,
  );
  expect(() => resolveReport(retry, withRetry({ ...original, criteria: {} }))).toThrow(/report/);
  expect(() => resolveReport({ ...retry, evidence: first.evidence }, withRetry(original))).toThrow(
    /report/,
  );

  expect(resolveReport(retry, withRetry({ ...original, title: "Retry" })).title).toBe("Retry");
});
