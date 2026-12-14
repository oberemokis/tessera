import { Schema as S } from "effect";
import { expect, it } from "vitest";
import { fingerprint } from "./artifacts.ts";
import { experimentRoute, ExperimentSnapshot, type Trial } from "./experiment.ts";
import { checkedOutput } from "./harness-fixture.ts";
import { researchRoute } from "./research.ts";
import { request } from "./study.ts";

const scope = {
  schemaVersion: 1,
  protocolVersion: 2,
  projectId: "PROJECT-encoding",
  runId: "RUN-width",
  revision: "a".repeat(40),
} as const;

const source = { ownerId: "archive", digest: fingerprint("One byte each for count and value") };
const research = {
  protocol: { ...scope, question: "Can we shorten binary rows?", sources: [source] },
  verified: [source],
  result: null,
};
const citation = { source, locator: "line 1" };
const findings = {
  schemaVersion: 1,
  approaches: ["Encode runs as count and value pairs"],
  findings: [{ claim: "A run costs two bytes.", citations: [citation] }],
  uncertainties: ["The run length distribution is unknown."],
  hypotheses: ["Encoding each row reduces its size."],
};

function investigate(artifact = findings) {
  const request = researchRoute(research);
  if (request.status !== "ready") throw Error("Missing research request");

  const output = checkedOutput(request, fingerprint(artifact));

  return { ...research, result: { output, artifact } };
}

it("finish a cited investigation without requesting a change", () => {
  const snapshot = investigate();
  const decision = researchRoute(snapshot);
  if (decision.status !== "accepted") throw Error("Missing research result");

  expect(decision.artifact).toMatchObject({ protocol: research.protocol, result: snapshot.result });
  expect(decision.reference).toBe(fingerprint(decision.artifact));
  expect(researchRoute(JSON.parse(JSON.stringify(snapshot)))).toEqual(decision);
});

it("require the authorized source owner and content before dispatch and replay", () => {
  const other = { ...source, ownerId: "another" };

  for (const snapshot of [research, investigate()]) {
    expect(researchRoute({ ...snapshot, verified: [other] }).status).toBe("blocked");
    expect(researchRoute({ ...snapshot, verified: [] }).status).toBe("blocked");
  }
});

it("require coverage of every pinned source even when the cited source is valid", () => {
  const sources = [source, { ...source, digest: fingerprint("Independent observation") }];
  const protocol = { ...research.protocol, sources };
  const study = { ...research, protocol, verified: sources };
  const target = researchRoute(study);
  if (target.status !== "ready") throw Error("Missing multi-source request");

  const output = checkedOutput(target, fingerprint(findings));
  const result = { output, artifact: findings };

  expect(() => researchRoute({ ...study, result })).toThrow("Missing citation");
});

it("reject uncited findings, undeclared sources and changed interpretations", () => {
  const foreign = { ...citation, source: { ...source, digest: "b".repeat(64) } };
  const altered = { ...findings, hypotheses: ["All encodings succeed."] };

  for (const citations of [[], [foreign], [citation, foreign]]) {
    const snapshot = { ...findings, findings: [{ claim: "Cheap.", citations }] };

    expect(() => researchRoute(investigate(snapshot))).toThrow();
  }

  const { result } = investigate();
  expect(() => researchRoute({ ...research, result: { ...result, artifact: altered } })).toThrow();
});

const protocol = {
  ...scope,
  question: "Is run-length encoding always smaller?",
  hypothesis: "strict-improvement-per-seed",
  inputs: "Four binary digits of the seed, padded on the left. One byte per digit.",
  control: "Raw row",
  candidate: "One byte each for count and value per run",
  metric: { name: "length", unit: "bytes", better: "lower" },
  seeds: [0, 5, 16],
  stop: "fixed",
} as const;

function start() {
  return { protocol, goal: "investigate", history: [], verified: [] };
}

const limitation = "Other rows were not sampled. No population estimate.";

// Run both representations. Seeds beyond the declared width produce a diagnostic.
function encode(seed: number) {
  const row = seed.toString(2).padStart(4, "0");
  if (row.length !== 4) return { _tag: "failed", reason: "Row exceeds four bits" } as const;

  const raw = Uint8Array.from(row, Number);
  const runs = row.match(/0+|1+/gu) ?? [];
  const encoded = Uint8Array.from(runs.flatMap((run) => [run.length, Number(run[0])]));

  return { _tag: "measured", control: raw.byteLength, candidate: encoded.byteLength } as const;
}

function observe(seed: number): Trial {
  const outcome = encode(seed);
  const report = { ownerId: "lab", digest: fingerprint({ seed, outcome }) };

  return { schemaVersion: 1, seed, outcome, report, uncertainty: limitation };
}

function append(snapshot: ExperimentSnapshot, target: ReturnType<typeof request>, seed: number) {
  const artifact = observe(seed);
  const output = checkedOutput(target, fingerprint(artifact));

  return {
    ...snapshot,
    verified: [...snapshot.verified, artifact.report],
    history: [...snapshot.history, { output, artifact }],
  };
}

function record(input: unknown) {
  const snapshot = S.decodeUnknownSync(ExperimentSnapshot)(input);
  const next = experimentRoute(snapshot);
  if (next.status !== "ready") throw Error("Missing trial request");

  return append(snapshot, next, next.seed);
}

function collect() {
  const first = record(start());
  const second = record(first);

  return record(second);
}

it("retain actual paired sizes, a failed trial and uncertainty in a valid refutation", () => {
  const snapshot = collect();
  const result = experimentRoute(snapshot);
  if (result.status !== "accepted") throw Error("A counterexample decides the question");

  expect(result.artifact.assessment).toBe("refuted");
  expect(result.artifact.protocol).toEqual(protocol);
  expect(result.artifact.history.map(({ artifact }) => artifact.outcome)).toEqual([
    { _tag: "measured", control: 4, candidate: 2 },
    { _tag: "measured", control: 4, candidate: 8 },
    { _tag: "failed", reason: "Row exceeds four bits" },
  ]);
  expect(result.artifact.history.map(({ artifact }) => artifact.uncertainty)).toEqual([
    limitation,
    limitation,
    limitation,
  ]);
  expect(result.artifact.history).toEqual(snapshot.history);
  expect(experimentRoute(JSON.parse(JSON.stringify(snapshot)))).toEqual(result);
});

it("reject a demand for improvement with exactly the same evidence", () => {
  const snapshot = collect();
  const negative = experimentRoute(snapshot);
  const delivery = experimentRoute({ ...snapshot, goal: "improve" });

  expect(negative.status).toBe("accepted");
  expect(delivery).toMatchObject({
    status: "rejected",
    artifact: { assessment: "refuted", history: snapshot.history, goal: "improve" },
  });
});

it("require every planned improvement, including the final observation", () => {
  const plan = { ...start(), goal: "improve", protocol: { ...protocol, seeds: [0, 15] } };
  const first = record(plan);

  expect(experimentRoute(first)).toMatchObject({ status: "ready", seed: 15 });
  expect(experimentRoute(record(first))).toMatchObject({
    status: "accepted",
    artifact: { assessment: "supported" },
  });
});

it("count a tie as a counterexample and honor the early stop", () => {
  const plan = { ...protocol, seeds: [3, 5], stop: "first-counterexample" };
  const first = record({ ...start(), protocol: plan });

  expect(experimentRoute(first)).toMatchObject({
    status: "accepted",
    artifact: { assessment: "refuted" },
  });

  const previous = first.history[0]?.output;
  if (!previous) throw Error("Missing first receipt");

  const extra = request(first.protocol, "trial", previous);
  const overrun = append(first, extra, 5);

  expect(() => experimentRoute(overrun)).toThrow("Trial after stop");
});

it("never use an execution failure as a counterexample or a successful sample", () => {
  const first = record({ ...start(), protocol: { ...protocol, seeds: [16, 0] } });
  const result = record(first);

  for (const goal of ["investigate", "improve"]) {
    expect(experimentRoute({ ...result, goal })).toMatchObject({
      status: "inconclusive",
      artifact: { assessment: "inconclusive", history: result.history },
    });
  }
});

it("use the declared direction when testing for an increase", () => {
  const plan = {
    ...protocol,
    question: "Is the encoded row strictly longer?",
    metric: { ...protocol.metric, better: "higher" },
    seeds: [5, 0],
    stop: "first-counterexample",
  };
  const first = record({ ...start(), protocol: plan });

  expect(experimentRoute(first)).toMatchObject({ status: "ready", seed: 0 });
  expect(experimentRoute(record(first))).toMatchObject({
    status: "accepted",
    artifact: { assessment: "refuted" },
  });
});

it("reject reordered evidence, reused operations and modified outcomes", () => {
  const snapshot = collect();
  const [first, second] = snapshot.history;
  if (!first || !second) throw Error("Expected paired trials");

  const output = { ...second.output, operationId: first.output.operationId };
  const artifact = { ...first.artifact, outcome: second.artifact.outcome };

  const replay = (history: ExperimentSnapshot["history"]) =>
    experimentRoute({ ...snapshot, history });

  expect(() => replay([second, first])).toThrow("Unexpected trial seed");
  expect(() => replay([first, { ...second, output }])).toThrow("Repeated operation");
  expect(() => replay([{ ...first, artifact }])).toThrow("Changed study artifact");
});

it("block both progress and acceptance after losing evidence", () => {
  for (const snapshot of [record(start()), collect()]) {
    expect(experimentRoute({ ...snapshot, verified: snapshot.verified.slice(1) }).status).toBe(
      "blocked",
    );
  }
});

it("reject stale trials after changing any part of the frozen protocol or run", () => {
  const snapshot = record(start());
  const changes = [
    { protocolVersion: 3 },
    { runId: "RUN-other" },
    { revision: "c".repeat(40) },
    { control: "Packed bits" },
    { seeds: [0, 5] },
    { stop: "first-counterexample" },
    { metric: { ...protocol.metric, better: "higher" } },
  ];

  for (const change of changes) {
    expect(() => experimentRoute({ ...snapshot, protocol: { ...protocol, ...change } })).toThrow();
  }
});

it("reject duplicate seeds, absent controls, invalid versions and injected verdicts", () => {
  const changes = [
    { seeds: [1, 1] },
    { seeds: [] },
    { candidate: protocol.control },
    { control: " " },
    { schemaVersion: 2 },
    { hypothesis: "improves-on-average" },
    { protocolVersion: 0 },
    { assessment: "supported" },
  ];

  for (const change of changes) {
    expect(() => experimentRoute({ ...start(), protocol: { ...protocol, ...change } })).toThrow();
  }
});
