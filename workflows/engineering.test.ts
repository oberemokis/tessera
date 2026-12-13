import { expect, it } from "vitest";
import { artifactReference, type EngineeringSnapshot } from "./artifacts.ts";
import { engineeringRoute } from "./engineering.ts";
import {
  candidate,
  type Candidate,
  criteria,
  provide,
  start,
  testing,
} from "./engineering-fixture.ts";

const requirements = {
  _tag: "requirements",
  goals: ["Recover work"],
  exclusions: ["Publishing"],
  criteria,
};
const research = {
  _tag: "research",
  observations: [{ source: "trace:42", observation: "The worker can exit after sending" }],
  uncertainties: ["Remote state"],
  missingEvidence: [],
};
const specification = {
  _tag: "specification",
  proposals: [{ document: "REQ", change: "Specify delivery recovery" }],
};
const architecture = {
  _tag: "architecture",
  design: "Read the journal",
  compatibility: ["v1"],
  decisions: ["ADR"],
};
const first = { id: "restore", dependsOn: [], verify: ["resume"] };
const second = { id: "deduplicate", dependsOn: [first.id], verify: ["once"] };
const planning = { _tag: "planning", tasks: [first, second] };

const original = candidate("Resume from the journal");
const repaired = candidate("Resume without a second send");

function development(candidate = original, securitySensitive = false) {
  const changes = [{ id: "REQ", securitySensitive }];

  return { _tag: "development", candidate, changes };
}

function documentation(candidate = original) {
  return { _tag: "documentation", candidate, updates: ["REQ"] };
}

function review(role: "code" | "security", candidate = original) {
  return {
    _tag: "review",
    role,
    candidate,
    ownerId: `${role}-reviewer`,
    decision: "approve",
    findings: [],
  };
}

function expectBlock(snapshot: EngineeringSnapshot, reason: string) {
  expect(engineeringRoute(snapshot)).toEqual({ status: "blocked", reason });
}

function implemented(initial = start()) {
  return provide(initial, requirements, development());
}

function failed(snapshot: EngineeringSnapshot, candidate: Candidate, id: string) {
  return provide(snapshot, testing(candidate, id));
}

it("bind every stage to checked harness outputs and issue a per-criterion acceptance", () => {
  const initial = start({
    preparation: ["research", "requirements", "specification", "architecture", "planning"],
    documentation: true,
  });
  const ready = provide(initial, research, requirements, specification, architecture, planning);
  const built = provide(ready, development(original, true), documentation());
  const checked = provide(built, testing(original), review("code"));

  expect(engineeringRoute(checked)).toMatchObject({
    status: "ready",
    stage: "review",
    role: "security",
    candidate: original,
    input: checked.history.at(-1)?.output,
  });

  const completed = provide(checked, review("security"));
  const decision = engineeringRoute(completed);
  expect(decision).toMatchObject({
    status: "accepted",
    artifact: {
      schemaVersion: 1,
      _tag: "acceptance",
      candidate: original,
      revision: original.revision,
      criteria: [
        { criterion: "resume", status: "passed", samples: [`${original.inputs}-resume`] },
        { criterion: "once", status: "passed", samples: [`${original.inputs}-once`] },
      ],
      inputs: completed.history.map(({ output }) => output),
    },
  });
  expect(engineeringRoute(JSON.parse(JSON.stringify(completed)))).toEqual(decision);
  expect(() =>
    engineeringRoute({ ...completed, history: [...completed.history, ...checked.history] }),
  ).toThrow();
});

it("reorder optional stages or omit them without dropping mandatory gates", () => {
  const initial = start({ preparation: ["requirements", "architecture", "research"] });
  const planned = provide(initial, requirements, architecture, research);
  expect(engineeringRoute(planned)).toMatchObject({
    stage: "development",
    revision: initial.plan.base,
  });

  const minimal = implemented();
  expect(engineeringRoute(minimal)).toMatchObject({ stage: "testing" });

  const checked = provide(minimal, testing(original));
  expect(engineeringRoute(checked)).toMatchObject({ stage: "review", role: "code" });
  expect(engineeringRoute(provide(checked, review("code"))).status).toBe("accepted");

  const skipped = provide(minimal, review("code"));
  expect(() => engineeringRoute(skipped)).toThrow("Unexpected engineering stage");
});

it("reject malformed artifacts, ambiguous checks and invalid routes before use", () => {
  expect(() => artifactReference({ ...research, observations: [] })).toThrow();
  expect(() => artifactReference({ ...requirements, approved: true })).toThrow();
  expect(() => artifactReference({ ...development(), changes: [{ id: "unknown" }] })).toThrow();

  const { plan } = start();
  expect(() => engineeringRoute(start({ preparation: ["planning"] }))).toThrow(
    "Missing requirements",
  );
  expect(() => engineeringRoute(start({ checks: [plan.checks[0], plan.checks[0]] }))).toThrow(
    "Duplicate criterion",
  );
  expect(() => engineeringRoute(start({ maxRework: 9 }))).toThrow();
  expect(() =>
    engineeringRoute(start({ preparation: ["requirements", "requirements"] })),
  ).toThrow();
});

it("block weakened criteria and plans with missing checks or forward dependencies", () => {
  const weaker = { ...requirements, criteria: criteria.slice(1) };
  expectBlock(provide(start(), weaker), "Plan");

  const initial = start({ preparation: ["requirements", "planning"] });
  const prepared = provide(initial, requirements);

  for (const tasks of [[second, first], [first], [first, first, second]]) {
    expectBlock(provide(prepared, { ...planning, tasks }), "Plan");
  }
});

it("bind documentation to the captured change set including edits at the same revision", () => {
  const built = implemented(start({ documentation: true }));

  expectBlock(provide(built, documentation(repaired)), "Candidate");
  expectBlock(provide(built, { ...documentation(), updates: ["other"] }), "Documentation");
  expectBlock({ ...built, current: repaired }, "Candidate");
});

it("give rework the failed check and its receipt, then require fresh docs, tests and review", () => {
  const initial = start({ documentation: true });
  const built = provide(initial, requirements, development(original, true), documentation());
  const rework = failed(built, original, "once");
  const next = engineeringRoute(rework);

  expect(next).toMatchObject({
    status: "ready",
    stage: "development",
    failed: ["once"],
    candidate: original,
    input: rework.history.at(-1)?.output,
  });
  expect(engineeringRoute(structuredClone(rework))).toEqual(next);

  const changed = provide(rework, development(repaired));
  expect(engineeringRoute(changed)).toMatchObject({ stage: "documentation", candidate: repaired });

  const documented = provide(changed, documentation(repaired));
  expectBlock(provide(documented, testing(original)), "Evidence");

  const checked = provide(documented, testing(repaired));
  expectBlock(provide(checked, review("code", original)), "Candidate");

  const reviewed = provide(checked, review("code", repaired));
  expect(engineeringRoute(reviewed)).toMatchObject({ stage: "review", role: "security" });

  const accepted = provide(reviewed, review("security", repaired));
  expect(engineeringRoute(accepted)).toMatchObject({
    status: "accepted",
    artifact: { candidate: repaired },
  });
});

it("collapse exact replays without counting one trial twice", () => {
  const { checks } = start().plan;
  const [resume, once] = checks;
  if (!once) throw Error("Missing check");

  const initial = start({ checks: [{ ...resume, trials: ["restart", "reconnect"] }, once] });
  const built = implemented(initial);
  const { records } = testing(original);
  const [restart] = records;
  if (!restart) throw Error("Missing restart");

  const replay = { _tag: "testing", records: [...records, restart] };
  expectBlock(provide(built, replay), "Evidence");

  const reconnect = { ...restart, trial: "reconnect", observation: "new-connection" };
  const complete = { ...replay, records: [...replay.records, reconnect] };
  const reviewed = provide(built, complete, review("code"));

  expect(engineeringRoute(reviewed)).toMatchObject({
    status: "accepted",
    artifact: {
      criteria: [
        { criterion: "resume", samples: [restart.observation, "new-connection"] },
        { criterion: "once", status: "passed" },
      ],
    },
  });
});

it("do not relabel an earlier observation as a fresh result after rework", () => {
  const rework = failed(implemented(), original, "once");
  const changed = provide(rework, development(repaired));

  const records = testing(repaired).records.map((record) => ({
    ...record,
    observation: `${original.inputs}-${record.criterion}`,
  }));
  const reused = provide(changed, { _tag: "testing", records });

  expect(() => engineeringRoute(reused)).toThrow("Conflicting observation identity");
});

it("stop at zero or one correction and reject a reused workspace snapshot", () => {
  const disabled = implemented(start({ maxRework: 0 }));
  expectBlock(failed(disabled, original, "resume"), "Limit");

  const rework = failed(implemented(), original, "once");
  expectBlock(provide(rework, development()), "Repeated");

  const changed = provide(rework, development(repaired));
  expectBlock(failed(changed, repaired, "resume"), "Limit");
});

it("stop a cycle of failed criteria with capacity left", () => {
  const firstFailure = failed(implemented(start({ maxRework: 8 })), original, "once");
  const secondFailure = failed(provide(firstFailure, development(repaired)), repaired, "resume");

  const third = candidate("Resume once");
  expectBlock(failed(provide(secondFailure, development(third)), third, "once"), "Repeated");
});

it("reject swapped, changed or stale receipts and replay under a different plan", () => {
  const snapshot = implemented();
  const [a, b] = snapshot.history;
  if (!a || !b) throw Error("Missing handoffs");

  const replay = (output: unknown, artifact: unknown = b.artifact) =>
    engineeringRoute({ ...snapshot, history: [a, { artifact, output }] });

  expect(() => replay(a.output)).toThrow("Repeated operation");
  expect(() => replay({ ...b.output, revision: original.revision })).toThrow("Stale stage output");
  expect(() => replay(b.output, development(repaired))).toThrow("Changed stage artifact");

  const other = provide(start(), { ...requirements, goals: ["Changed"] });
  expect(() => engineeringRoute({ ...snapshot, history: [...other.history, b] })).toThrow(
    "Stale stage output",
  );
  expect(() =>
    engineeringRoute({ ...snapshot, plan: start({ securityReview: true }).plan }),
  ).toThrow("Stale stage output");
});

it("require the configured security role even on an ordinary change", () => {
  const built = implemented(start({ securityReview: true }));
  const reviewed = provide(built, testing(original), review("code"));

  expect(engineeringRoute(reviewed)).toMatchObject({ stage: "review", role: "security" });
  const wrongRole = provide(reviewed, review("code"));
  expect(() => engineeringRoute(wrongRole)).toThrow("Unexpected engineering stage");

  const rejected = provide(reviewed, { ...review("security"), decision: "reject" });
  expectBlock(rejected, "Review");

  const findings = [{ description: "Access bypass", evidence: "trace:5", blocking: true }];
  expectBlock(provide(reviewed, { ...review("security"), findings }), "Review");
});

it("recheck the candidate and every protected report on recovery", () => {
  const built = implemented(start({ securityReview: true }));
  const completed = provide(built, testing(original), review("code"), review("security"));

  expectBlock({ ...completed, current: repaired }, "Candidate");
  expectBlock({ ...completed, verified: [] }, "Evidence");

  for (const ownerId of ["code-reviewer", "security-reviewer"]) {
    const verified = completed.verified.filter((ref) => ref.ownerId !== ownerId);
    expectBlock({ ...completed, verified }, "Review");
  }
});

it.each([
  ["owner", { ownerId: "another-reviewer" }],
  ["digest", { digest: "0".repeat(64) }],
])("block acceptance when only the security report %s changes", (_, change) => {
  const built = implemented(start({ securityReview: true }));
  const security = review("security");
  const completed = provide(built, testing(original), review("code"), security);

  expect(engineeringRoute(completed).status).toBe("accepted");

  const verified = completed.verified.map((ref) =>
    ref.ownerId === security.ownerId ? { ...ref, ...change } : ref,
  );

  expectBlock({ ...completed, verified }, "Review");
});

it.each([
  ["model claim", { source: "model" }],
  ["cached result", { source: "cache" }],
  ["unplanned command", { command: ["true"] }],
  ["unavailable report", { report: null }],
  ["different owner", { report: { ownerId: "other", digest: "a".repeat(64) } }],
  ["skipped check", { check: "skipped" }],
  ["failed tool", { operation: "failed" }],
  ["missing read", { failures: [{ path: ["read"], required: true, code: "Unavailable" }] }],
])("block invalid evidence (%s) instead of accepting or scheduling rework", (_, override) => {
  const outcomes = testing(original);
  const records = outcomes.records.map((entry) => ({ ...entry, ...override }));

  expectBlock(provide(implemented(), { ...outcomes, records }), "Evidence");
});

it("do not accept an empty or partial set of passing observations", () => {
  const outcomes = testing(original);

  for (const records of [[], outcomes.records.slice(1)]) {
    expectBlock(provide(implemented(), { ...outcomes, records }), "Evidence");
  }
});
