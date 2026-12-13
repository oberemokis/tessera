import { expect, it } from "vitest";
import { evaluate } from "./evidence.ts";

const candidate = { project: "project", revision: "snapshot-4", inputs: "a".repeat(64) };
const report = { ownerId: "ACTOR-ci", digest: "b".repeat(64) };
const tests = { id: "tests", tool: "vitest", trials: ["unit"], metric: null };
const run = {
  candidate,
  criterion: "tests",
  tool: "vitest",
  trial: "unit",
  observation: "run-1",
  source: "fresh",
  command: ["vitest", "run"],
  operation: "completed",
  check: "passed",
  failures: [],
  measurement: null,
  report,
};

function assess(records: unknown[], criteria: unknown[] = [tests], verified: unknown[] = [report]) {
  return evaluate({ candidate, criteria, verified, records });
}

it("preserves nested failure paths and evaluates unaffected criteria independently", () => {
  const failure = { path: ["collect", "read"], required: true, code: "Unavailable" };
  const partial = { ...run, failures: [failure] };
  const lint = { ...tests, id: "lint", tool: "oxlint" };
  const clean = {
    ...run,
    criterion: "lint",
    tool: "oxlint",
    observation: "lint-1",
    command: ["oxlint"],
  };

  const result = assess([partial, clean], [tests, lint]);

  expect(result.verdicts.map((v) => v.status)).toEqual(["inconclusive", "passed"]);
  expect(result.records[0]).toEqual(partial);
});

it.each([
  ["completed", "failed", "failed"],
  ["completed", "skipped", "skipped"],
  ["completed", "inconclusive", "inconclusive"],
  ["failed", "passed", "inconclusive"],
])("distinguishes operation %s from check %s", (operation, check, status) => {
  expect(assess([{ ...run, operation, check }]).verdicts[0]?.status).toBe(status);
});

it("never hides a failed test behind a passing retry", () => {
  const failed = { ...run, check: "failed", observation: "previous" };

  expect(assess([failed, run]).verdicts[0]?.status).toBe("failed");
});

it("requires a verified owner and digest even with a model claim", () => {
  const claim = { ...run, source: "model" };

  for (const records of [[claim], [{ ...run, report: null }], []]) {
    expect(assess(records).verdicts[0]?.status).toBe("inconclusive");
  }

  for (const refs of [
    [],
    [{ ...report, ownerId: "ACTOR-other" }],
    [{ ...report, digest: "c".repeat(64) }],
  ]) {
    expect(assess([run], [tests], refs).verdicts[0]?.status).toBe("inconclusive");
  }
});

it("invalidates observations on candidate or tool changes", () => {
  for (const changed of [
    { revision: "snapshot-5" },
    { inputs: "0".repeat(64) },
    { project: "other" },
  ]) {
    const stale = { ...run, candidate: { ...candidate, ...changed } };

    expect(assess([stale]).verdicts[0]?.status).toBe("inconclusive");
  }

  expect(assess([{ ...run, tool: "echo" }]).verdicts[0]?.status).toBe("inconclusive");
});

const speed = { ...tests, trials: ["one", "two"], metric: "latency-ms" };
const first = { ...run, trial: "one", measurement: { metric: "latency-ms", value: 12 } };
const second = { ...first, trial: "two", observation: "run-2" };

it("replays stored observations without counting retries or cache hits as new trials", () => {
  const saved = JSON.stringify(assess([first], [speed]).records);
  const recovered: unknown[] = JSON.parse(saved);
  const retry = { ...first, observation: "retry" };
  const cached = { ...second, observation: "cache-1", source: "cache" };

  const result = assess([...recovered, ...recovered, retry, cached], [speed]);

  expect(result.verdicts[0]).toMatchObject({ status: "inconclusive", samples: ["run-1"] });
  expect(result.records).toHaveLength(3);

  const complete = assess([...result.records, second], [speed]);
  expect(complete.verdicts[0]).toMatchObject({ status: "passed", samples: ["run-1", "run-2"] });
});

it("rejects conflicting reuse of one observation and duplicate planned trials", () => {
  expect(() => assess([first, { ...first, trial: "two" }], [speed])).toThrow();
  expect(() => assess([first], [{ ...speed, trials: ["one", "one"] }])).toThrow();
});

it("requires matching finite measurements from planned trials", () => {
  for (const bad of [
    { measurement: null },
    { measurement: { metric: "seconds", value: 1 } },
    { trial: "other" },
  ]) {
    expect(assess([first, { ...second, ...bad }], [speed]).verdicts[0]?.status).toBe(
      "inconclusive",
    );
  }

  expect(() =>
    assess([{ ...first, measurement: { metric: "latency-ms", value: Infinity } }], [speed]),
  ).toThrow();
  expect(() => assess([{ ...run, report: { ...report, digest: "invalid" } }])).toThrow();
});

it("keeps a frozen snapshot separate from incoming mutable data", () => {
  const copy = structuredClone(run);
  const snapshot = assess([copy]);

  copy.candidate.revision = "changed";
  copy.command.push("--changed");

  expect(snapshot.records[0]).toEqual(run);
  expect(Object.isFrozen(snapshot.records[0]?.candidate)).toBe(true);
  expect(Object.isFrozen(snapshot.verdicts[0]?.samples)).toBe(true);
});

it("rejects ambiguous plans and unrecognized fields on replay", () => {
  expect(() => assess([run], [tests, tests])).toThrow();
  expect(() => assess([{ ...run, override: true }])).toThrow();
});
