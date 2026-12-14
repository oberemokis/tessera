import { expect, it } from "vitest";
import { evaluateCases } from "./cases.ts";
import { judge, profile, sample, snapshot } from "./case-fixture.ts";
import { type CaseRun, type CaseSnapshot, checkTarget } from "./rubric.ts";

function row(input: CaseSnapshot) {
  const result = evaluateCases(input);
  const first = result.rows.find(({ side, trial }) => side === "candidate" && trial === "first");
  if (!first) throw Error("Missing first candidate trial");

  return first;
}

function assess(run: CaseRun) {
  return row(snapshot(run));
}

it("request separate blind judgments only after the required checks pass", () => {
  const result = assess(sample());

  expect(result.status).toBe("inconclusive");
  expect(result.checks).toMatchObject([{ criterion: "citation", status: "passed" }]);
  expect(result.requests.map(({ reviewer }) => reviewer)).toEqual(["ada", "ben"]);

  const [ada, ben] = result.requests;
  expect(ada?.token).not.toBe(ben?.token);
  expect(ada?.criteria).toEqual([
    {
      id: "explanation",
      pass: "Explains the major constraint",
      fail: "Names a skill without a reason",
    },
  ]);

  for (const request of result.requests) {
    expect(JSON.stringify(request)).not.toMatch(
      /candidate|baseline|writer|model-|cost|improvement|ownerId/u,
    );
  }
});

it("score the baseline and the candidate independently and retain the costs and sources", () => {
  const baseline = judge(sample("good", "first", "baseline"));
  const candidate = judge(sample());
  const input = snapshot(baseline, candidate);
  const report = evaluateCases(input);

  const first = report.rows.filter(({ trial }) => trial === "first");
  expect(first.map(({ side, status }) => [side, status])).toEqual([
    ["baseline", "passed"],
    ["candidate", "passed"],
  ]);
  expect(first.map(({ costMicros }) => costMicros)).toEqual([7, 5]);
  expect(first.map(({ selection }) => selection?.model)).toEqual(["model-a", "model-b"]);

  expect(row(input)).toMatchObject({
    selection: { tools: ["selectSkills"], skills: ["project:skill/current"] },
    selectionMatched: true,
    failure: null,
    disagreement: [],
    requests: [],
    quality: [{ criterion: "explanation", status: "passed" }],
  });
  expect(row(input).quality[0]?.votes.map(({ report }) => report.ownerId)).toEqual(["ada", "ben"]);
  expect(report.rows.filter(({ trial }) => trial === "second").map(({ status }) => status)).toEqual(
    ["inconclusive", "inconclusive"],
  );
  expect(evaluateCases(JSON.parse(JSON.stringify(input)))).toEqual(report);
});

it("fail a completed but defective answer before any opinion can excuse it", () => {
  const defective = sample("defective");
  const favorable = judge(sample()).judgments;
  const result = assess({ ...defective, judgments: favorable });

  expect(result).toMatchObject({
    status: "failed",
    requests: [],
    failure: null,
    selectionMatched: true,
    checks: [{ criterion: "citation", status: "failed" }],
    quality: [{ status: "inconclusive", votes: [] }],
  });
});

it("separate an unavailable operation from a failed assertion and a missing report", () => {
  expect(assess(sample("unavailable"))).toMatchObject({
    status: "inconclusive",
    failure: "Timeout",
    costMicros: 5,
    requests: [],
  });

  const missing = assess(sample("insufficient"));
  expect(missing).toMatchObject({
    status: "inconclusive",
    failure: null,
    requests: [],
    checks: [{ status: "inconclusive" }],
  });
});

function changedSelection(run: CaseRun, change: Partial<CaseRun["capture"]["selection"]>) {
  const selection = { ...run.capture.selection, ...change };
  const capture = { ...run.capture, selection };
  const candidate = checkTarget(profile, capture);
  const records = run.records.map((record) => ({ ...record, candidate }));

  return { ...run, capture, records };
}

it("record model, tool and skill selection errors even when the answer passes the check", () => {
  const run = sample();

  for (const change of [{ model: "other" }, { tools: [] }, { skills: ["project:skill/legacy"] }]) {
    expect(assess(changedSelection(run, change))).toMatchObject({
      status: "failed",
      selectionMatched: false,
      checks: [{ status: "passed" }],
      requests: [],
    });
  }
});

function missingAnswer(trial: string): CaseRun {
  const run = sample("good", trial);
  const result = { _tag: "completed", output: null } as const;

  return { ...run, capture: { ...run.capture, result }, records: [] };
}

it("keep a verified selection failure across timeouts and absent answers", () => {
  const timeout = sample("unavailable");
  const missing = missingAnswer("second");
  const wrong = { model: "other" };
  const input = snapshot(changedSelection(timeout, wrong), changedSelection(missing, wrong));
  const { rows, proposals } = evaluateCases(input);

  const failed = { status: "failed", selectionMatched: false, checks: [], requests: [] };
  expect(rows.filter(({ side }) => side === "candidate")).toMatchObject([
    { ...failed, reason: "OperationFailed", failure: "Timeout" },
    { ...failed, reason: "MissingEvidence", failure: null },
  ]);

  expect(proposals).toMatchObject([
    { side: "candidate", criterion: "selection", trials: ["first", "second"] },
  ]);
});

it("only attribute selection errors to fresh, comparable captures", () => {
  const correct = missingAnswer("first");
  const wrong = changedSelection(correct, { model: "other" });

  expect(assess(correct)).toMatchObject({ status: "inconclusive", selectionMatched: true });

  for (const change of [{ source: "cache" }, { target: "0".repeat(64) }] as const) {
    const capture = { ...wrong.capture, ...change };

    expect(assess({ ...wrong, capture })).toMatchObject({
      status: "inconclusive",
      selectionMatched: null,
      reason: "Incomparable",
    });
  }
});

it("never use stale checks, model claims or cached runs as fresh evidence", () => {
  const run = judge(sample());
  const capture = { ...run.capture, source: "cache" } as const;

  expect(assess({ ...run, capture })).toMatchObject({ status: "inconclusive", requests: [] });

  const [record] = run.records;
  if (!record) throw Error("Missing observation");

  const other = { ...record.candidate, revision: "other" };
  for (const change of [
    { source: "model" },
    { candidate: other },
    { operation: "failed" },
  ] as const) {
    const result = assess({ ...run, records: [{ ...record, ...change }] });

    expect(result).toMatchObject({ status: "inconclusive", requests: [] });
  }
});

it("invalidate a capture on fixture, rubric, baseline, candidate or input drift", () => {
  const input = snapshot(judge(sample()));

  for (const change of [
    { fixture: { ...profile.fixture, version: 3 } },
    { rubric: { ...profile.rubric, version: 4 } },
    { baseline: { ...profile.baseline, version: 5 } },
    { candidate: { ...profile.candidate, build: "3".repeat(64) } },
    { fixture: { ...profile.fixture, question: "Pick any skill." } },
  ]) {
    expect(row({ ...input, profile: { ...profile, ...change } })).toMatchObject({
      status: "inconclusive",
      requests: [],
    });
  }
});

it("require fresh access to the fixture, answer, check report and both signed-off judgments", () => {
  const input = snapshot(judge(sample()));
  expect(input.verified).toHaveLength(5);

  for (const ref of input.verified) {
    const verified = input.verified.map((entry) =>
      entry === ref ? { ...ref, ownerId: "other" } : entry,
    );

    expect(row({ ...input, verified }).status).toBe("inconclusive");
  }
});

it("retain disagreement without turning a split vote into a quality failure", () => {
  const first = judge(sample(), ["passed", "failed"]);
  const second = judge(sample("good", "second"), ["failed", "passed"]);
  const input = snapshot(first, second);

  expect(row(input)).toMatchObject({
    status: "inconclusive",
    disagreement: ["explanation"],
    failure: null,
    quality: [{ status: "inconclusive", votes: [{ grade: "passed" }, { grade: "failed" }] }],
  });
  expect(evaluateCases(input).proposals).toEqual([]);
});

it("reject self-review, repeated reviewers and votes for an undeclared axis", () => {
  const run = judge(sample());
  const [vote] = run.judgments;
  if (!vote) throw Error("Missing judgment");

  const input = snapshot(run);
  const judges = ["writer", "ada"] as const;
  expect(() => evaluateCases({ ...input, profile: { ...profile, judges } })).toThrow();
  expect(() => assess({ ...run, judgments: [vote, vote] })).toThrow();

  const ratings = [{ criterion: "polish", grade: "passed" }] as const;
  expect(() => assess({ ...run, judgments: [{ ...vote, ratings }] })).toThrow();
});

it("do not transfer opinions to another trial or changed evidence", () => {
  const run = judge(sample());
  const other = judge(sample("good", "second"));

  expect(assess({ ...run, judgments: other.judgments }).status).toBe("inconclusive");

  const records = run.records.map((record) => ({ ...record, observation: "replacement" }));
  expect(assess({ ...run, records }).status).toBe("inconclusive");

  const input = snapshot(run);
  const ratings = [{ criterion: "explanation", grade: "failed" }] as const;
  const judgments = run.judgments.map((vote) => ({ ...vote, ratings }));

  expect(row({ ...input, runs: [{ ...run, judgments }] }).status).toBe("inconclusive");
});

it("a missing opinion cannot be replaced by a single confident reviewer", () => {
  const run = judge(sample());

  expect(assess({ ...run, judgments: run.judgments.slice(0, 1) })).toMatchObject({
    status: "inconclusive",
    disagreement: [],
    requests: [{ reviewer: "ben" }],
  });
});

it("request a complete ballot when an authenticated reviewer omits a criterion", () => {
  const run = judge(sample());
  const judgments = run.judgments.map((vote) =>
    vote.reviewer === "ben" ? { ...vote, ratings: [] } : vote,
  );

  expect(assess({ ...run, judgments })).toMatchObject({
    status: "inconclusive",
    quality: [{ votes: [{ report: { ownerId: "ada" } }] }],
    requests: [{ reviewer: "ben" }],
  });
});

it("keep a unanimous mandatory failure even when another axis passes", () => {
  const run = judge(sample(), ["failed", "failed"]);

  expect(assess(run)).toMatchObject({
    status: "failed",
    checks: [{ status: "passed" }],
    quality: [{ criterion: "explanation", status: "failed" }],
    disagreement: [],
  });
});

it("propose one reviewable improvement for two confirmed defects without editing the plan", () => {
  const first = sample("defective");
  const second = sample("defective", "second");
  const input = snapshot(second, first);
  const before = structuredClone(input);

  expect(evaluateCases(snapshot(first)).proposals).toEqual([]);
  expect(evaluateCases(input).proposals).toEqual([
    {
      status: "proposed",
      kind: "check",
      side: "candidate",
      criterion: "citation",
      trials: ["first", "second"],
      change: "Verify the qualified ID before submitting the answer.",
    },
  ]);
  expect(input).toEqual(before);
});

it("separate repeated quality failures from unrelated or unconfirmed findings", () => {
  const first = judge(sample(), ["failed", "failed"]);
  const second = judge(sample("good", "second"), ["failed", "failed"]);
  const baseline = judge(sample("good", "second", "baseline"), ["failed", "failed"]);

  for (const other of [baseline, sample("defective", "second"), sample("insufficient", "second")]) {
    expect(evaluateCases(snapshot(first, other)).proposals).toEqual([]);
  }

  expect(evaluateCases(snapshot(first, second)).proposals).toMatchObject([
    {
      status: "proposed",
      kind: "skill",
      criterion: "explanation",
      trials: ["first", "second"],
    },
  ]);
});

it("reject duplicate slots, reused observations and retries masquerading as repetitions", () => {
  const first = sample("defective");
  const second = sample("defective", "second");
  const capture = { ...second.capture, id: first.capture.id };

  expect(() => evaluateCases(snapshot(first, first))).toThrow();
  expect(() => evaluateCases(snapshot(first, { ...second, capture }))).toThrow();
  expect(() => evaluateCases(snapshot(first, { ...second, records: first.records }))).toThrow();
});

it("reject ambiguous rubrics, unversioned variants and injected decisions", () => {
  const input = snapshot(sample());

  for (const change of [
    { judges: ["ada", "ada"] },
    { judges: ["ada"] },
    { trials: ["first", "first"] },
    { baseline: profile.candidate },
    { fixture: { ...profile.fixture, version: 0 } },
    { rubric: { ...profile.rubric, checks: [...profile.rubric.checks, ...profile.rubric.checks] } },
    { candidate: { ...profile.candidate, version: null } },
    { verdict: "passed" },
  ]) {
    expect(() => evaluateCases({ ...input, profile: { ...profile, ...change } })).toThrow();
  }
});
