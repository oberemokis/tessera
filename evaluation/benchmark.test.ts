import { expect, it } from "vitest";
import { collect, digest, pair, plan, profile, queries, searches } from "./benchmark-fixture.ts";
import { statistics } from "./statistics.ts";

const { baseline, candidate } = profile;
const different = ["c", "d", "h", "missing"];

function withCandidate(variant: ReturnType<typeof searches>["candidate"]) {
  return pair({ baseline: searches().baseline, candidate: variant });
}

function withPlan(benchmark: typeof profile.benchmark) {
  const { baseline, candidate } = searches();
  const snapshot = pair({
    baseline: { ...baseline, profile: benchmark },
    candidate: { ...candidate, profile: benchmark },
  });

  return { ...snapshot, profile: { ...profile, benchmark } };
}

it("retains warm-up, raw repetitions and excluded failures in a standalone benchmark", () => {
  const raw = searches().baseline;
  const report = collect(raw);

  expect(report.status).toBe("complete");
  expect(report.result.artifact).toEqual(raw);
  expect(report.result.reference).toEqual({
    ownerId: "lab",
    digest: digest(report.result.artifact),
  });

  raw.repetitions.pop();

  expect(report.result.artifact.repetitions).toHaveLength(4);
  expect(report.result.artifact.repetitions.at(-1)?.outcome).toEqual({
    _tag: "failed",
    reason: "Not found",
  });
});

it("estimates paired gains rather than subtracting marginal medians", () => {
  const snapshot = pair();
  const report = statistics(snapshot);
  if (report.status !== "compared") throw Error("Expected paired estimates");

  // Probes: 1 vs 3, 4 vs 1, 8 vs 4. Omitting each pair gives 3.5, 1 and 0.5.
  expect(report.artifact.estimate).toEqual({
    count: 3,
    medianGain: 3,
    range: [-2, 4],
    uncertainty: { method: "leave-one-pair-out", low: 0.5, high: 3.5 },
    target: "unstable",
  });
  expect(report.artifact.limitations.length).toBeGreaterThan(0);
  expect(report.artifact).toMatchObject({
    baseline: snapshot.baseline,
    candidate: snapshot.candidate,
  });
  expect(statistics(JSON.parse(JSON.stringify(snapshot)))).toEqual(report);
});

it("keeps a valid comparison separate from evidence of improvement", () => {
  const snapshot = pair();
  const reverse = { ...profile, better: "higher" };
  const lower = { ...profile, minimumGain: 0.5 };

  expect(statistics({ ...snapshot, profile: reverse })).toMatchObject({
    status: "compared",
    artifact: { estimate: { medianGain: -3, target: "missed" } },
  });
  expect(statistics({ ...snapshot, profile: lower })).toMatchObject({
    status: "compared",
    artifact: { estimate: { target: "met" } },
  });
});

it("computes even-sample sensitivity from all eligible pairs", () => {
  const rows = [...queries, "b"];
  const snapshot = pair(searches(rows));
  const result = statistics({ ...snapshot, profile: { ...profile, benchmark: plan(rows) } });

  expect(result).toMatchObject({
    status: "compared",
    artifact: { estimate: { count: 4, medianGain: 1.5, uncertainty: { low: 0, high: 3 } } },
  });
});

it("retains both complete result sets and identities when only the candidate query set changes", () => {
  const raw = searches(queries, different);
  const snapshot = pair(raw);
  const original = searches().candidate.repetitions.map((row) => row.outcome);

  expect(collect(raw.candidate).status).toBe("complete");
  expect(raw.candidate.repetitions.map((row) => row.outcome)).toEqual(original);
  expect(snapshot.baseline.reference.digest).not.toBe(snapshot.candidate.reference.digest);

  const report = statistics(snapshot);
  if (report.status !== "inconclusive") throw Error("Different queries cannot be paired");

  expect(report.artifact.baseline).toEqual(snapshot.baseline);
  expect(report.artifact.candidate).toEqual(snapshot.candidate);
  expect(report.artifact.issues).toContain("candidate:profile");
  expect(report.artifact).not.toHaveProperty("estimate");
});

it("retains both captures when the candidate drops or moves the absent-key control", () => {
  for (const rows of [
    ["a", "d", "h"],
    ["missing", "a", "d", "h"],
  ]) {
    const raw = searches(queries, rows);
    const snapshot = pair(raw);
    const report = statistics(snapshot);

    expect(collect(raw.candidate).status).toBe("complete");
    expect(report).toMatchObject({
      status: "inconclusive",
      artifact: {
        baseline: snapshot.baseline,
        candidate: snapshot.candidate,
        issues: ["candidate:profile"],
      },
    });
  }
});

it("checks actual input and trial order even if the declared profile still matches", () => {
  const raw = searches().candidate;
  const drift = searches(queries, different).candidate;
  const reversed = raw.repetitions.toReversed();
  const duplicate = [...raw.repetitions.slice(0, 2), ...raw.repetitions.slice(0, 2)];

  for (const repetitions of [drift.repetitions, reversed, duplicate]) {
    const variant = { ...raw, repetitions };

    expect(collect(variant).status).toBe("inconclusive");
    expect(statistics(withCandidate(variant)).status).toBe("inconclusive");
  }
});

it("refuses partial, extra and failed observations without dropping them", () => {
  const raw = searches().candidate;
  const failed = { _tag: "failed", reason: "Not found" } as const;
  const observations = raw.repetitions.map((row) => ({ ...row, outcome: failed }));

  for (const change of [
    { warmup: [] },
    { warmup: raw.warmup.map((row) => ({ ...row, outcome: failed })) },
    { repetitions: raw.repetitions.slice(0, 2) },
    { repetitions: [...raw.repetitions, ...raw.warmup] },
    { repetitions: observations },
  ]) {
    const variant = { ...raw, ...change };
    const report = statistics(withCandidate(variant));

    expect(report).toMatchObject({
      status: "inconclusive",
      artifact: { candidate: { artifact: variant } },
    });
  }
});

it("binds the comparison to both intended runs, builds and predeclared conditions", () => {
  const raw = searches().candidate;
  const expected = raw.profile;
  const changes = [
    { dataset: digest("new data") },
    { project: "other" },
    { workload: digest("prefix") },
    { environment: { ...expected.environment, concurrency: 2 } },
    { metric: { ...expected.metric, unit: "cycles" } },
    { exclusions: [...expected.exclusions, { id: "row-0", reason: "Outlier" }] },
  ];

  for (const change of changes) {
    const variant = { ...raw, profile: { ...expected, ...change } };

    expect(statistics(withCandidate(variant)).status).toBe("inconclusive");
  }

  for (const change of [{ runId: "replay" }, { build: baseline.build }]) {
    const variant = { ...raw, variant: { ...candidate, ...change } };

    expect(statistics(withCandidate(variant)).status).toBe("inconclusive");
  }
});

it("rejects shared drift from the planned dataset even when the captures agree", () => {
  const snapshot = pair();
  const benchmark = { ...profile.benchmark, dataset: digest("another index") };

  const report = statistics({ ...snapshot, profile: { ...profile, benchmark } });

  expect(report).toMatchObject({
    status: "inconclusive",
    artifact: { issues: ["baseline:profile", "candidate:profile"] },
  });
});

it("requires a scale that supports paired differences", () => {
  const metric = { ...profile.benchmark.metric, scale: "ordinal" } as const;
  const ordinal = withPlan({ ...profile.benchmark, metric });

  expect(statistics(ordinal)).toMatchObject({
    status: "inconclusive",
    artifact: { issues: ["scale"] },
  });
});

it("requires three eligible pairs for leave-one-out uncertainty", () => {
  const exclusions = [...profile.benchmark.exclusions, { id: "row-1", reason: "Reserved" }];
  const benchmark = { ...profile.benchmark, exclusions };
  const snapshot = withPlan(benchmark);

  expect(statistics(snapshot)).toMatchObject({
    status: "inconclusive",
    artifact: { issues: ["insufficient-pairs"] },
  });
});

it("blocks replay on revoked reads, wrong ownership or changed bytes", () => {
  const snapshot = pair();
  const replaced = collect(searches(queries, different).candidate).result.artifact;
  const forged = { ...snapshot.candidate, artifact: replaced };
  const other = { ...snapshot.candidate.reference, ownerId: "other" };

  for (const change of [
    { verified: [snapshot.candidate.reference] },
    { verified: [snapshot.baseline.reference, other] },
    { candidate: forged },
  ]) {
    expect(statistics({ ...snapshot, ...change })).toEqual({
      status: "blocked",
      reason: "Evidence",
    });
  }
});

it("rejects ambiguous plans and untrusted derived fields", () => {
  const snapshot = pair();
  const duplicate = { ...candidate, runId: baseline.runId };
  const invalid = [
    { method: "independent" },
    { candidate: duplicate },
    { minimumGain: 0 },
    { estimate: 42 },
  ];

  for (const change of invalid) {
    expect(() => statistics({ ...snapshot, profile: { ...profile, ...change } })).toThrow();
  }

  const raw = searches().candidate;
  const repeat = [...raw.profile.repetitions, ...raw.profile.repetitions];

  for (const change of [
    { repetitions: repeat },
    { exclusions: [{ id: "unknown", reason: "Noise" }] },
    { exclusions: [...raw.profile.exclusions, ...raw.profile.exclusions] },
    { warmup: raw.profile.repetitions },
  ]) {
    expect(() => collect({ ...raw, profile: { ...raw.profile, ...change } })).toThrow();
  }
});

it("checks the nonnegative domain of required ratio measurements", () => {
  const raw = searches().baseline;
  const outcome = { _tag: "measured", value: -1 } as const;
  const repetitions = raw.repetitions.map((row) => ({ ...row, outcome }));

  expect(collect({ ...raw, repetitions })).toMatchObject({
    status: "inconclusive",
    issues: ["repetitions:scale"],
  });
});

it("checks stored evidence independently of object field order", () => {
  const snapshot = pair();
  const reversed = JSON.stringify(snapshot, (_, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;

    return Object.fromEntries(Object.entries(value).reverse());
  });

  expect(statistics(JSON.parse(reversed))).toEqual(statistics(snapshot));
});

function extremePair(value: number) {
  const metric = { ...profile.benchmark.metric, scale: "interval" } as const;
  const benchmark = { ...profile.benchmark, metric };
  const { baseline, candidate } = searches();

  function replace(raw: typeof baseline, value: number) {
    const outcome = { _tag: "measured", value } as const;
    const repetitions = raw.repetitions.map((row) => ({ ...row, outcome }));

    return { ...raw, profile: benchmark, repetitions };
  }

  const snapshot = pair({
    baseline: replace(baseline, Number.MAX_VALUE),
    candidate: replace(candidate, value),
  });

  return { ...snapshot, profile: { ...profile, benchmark } };
}

it("reports unrepresentable differences without losing finite extreme medians", () => {
  expect(statistics(extremePair(-Number.MAX_VALUE))).toMatchObject({
    status: "inconclusive",
    artifact: { issues: ["nonfinite-gain"] },
  });

  expect(statistics(extremePair(0))).toMatchObject({
    status: "compared",
    artifact: { estimate: { uncertainty: { low: Number.MAX_VALUE, high: Number.MAX_VALUE } } },
  });
});
