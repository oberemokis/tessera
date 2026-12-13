import { createHash } from "node:crypto";
import { Schema as S } from "effect";
import { projectHarness } from "../core/composition.ts";
import { moveHarness } from "../core/harness-moves.ts";
import { HarnessPlan, type HarnessRun } from "../core/harness.ts";
import { propose } from "../evaluation/changes.ts";
import {
  artifactReference,
  EngineeringCandidate,
  EngineeringPlan,
  type EngineeringSnapshot,
  StageArtifact,
} from "./artifacts.ts";
import { engineeringRoute } from "./engineering.ts";
import { validRoute } from "./harness.ts";

const projectId = "PROJECT-journal";
const runId = "RUN-recovery";
export const criteria = [
  { id: "resume", description: "Resume the original job" },
  { id: "once", description: "Do not repeat delivery" },
];

const checks = criteria.map((criterion) => ({
  ...criterion,
  command: ["vitest", criterion.id],
  tool: "vitest",
  trials: ["restart"],
  metric: null,
}));

function hash(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

const report = { ownerId: "ci", digest: hash("runner report") };

export function start(overrides: Partial<EngineeringPlan> = {}): EngineeringSnapshot {
  const plan = S.decodeUnknownSync(EngineeringPlan)({
    schemaVersion: 1,
    projectId,
    runId,
    base: "a".repeat(40),
    checks,
    preparation: ["requirements"],
    documentation: false,
    securityReview: false,
    maxRework: 1,
    ...overrides,
  });

  return { plan, current: null, history: [], verified: [report] };
}

function specificationTree() {
  const base = { schemaVersion: 1, status: "accepted", relations: [] };
  const doc = JSON.stringify({
    ...base,
    id: "REQ",
    kind: "requirement",
    title: "Resume",
    acceptanceCriteria: criteria,
  });
  const decision = { ...base, id: "ADR", kind: "decision", title: "Use a journal" };
  const documents = [
    { id: "REQ", path: "req.json" },
    { id: "ADR", path: "adr.json" },
  ];
  const files = new Map([
    ["manifest.json", JSON.stringify({ schemaVersion: 1, documents })],
    ["req.json", doc],
    ["adr.json", JSON.stringify(decision)],
  ]);

  return { files, expected: hash(doc) };
}

function checkLinks() {
  return checks.map(({ id, command, tool, trials }) => ({
    requirement: "REQ",
    criterion: id,
    decision: "ADR",
    symbol: "resume",
    test: id,
    command,
    tool,
    trials,
  }));
}

// Use the specification gate's identity, including the bytes of the documentation proposal.
export function candidate(title: string) {
  const { files, expected } = specificationTree();
  const patch = [{ op: "replace", path: "/title", value: title }];
  const edits = [{ id: "REQ", expected, patch }];

  const proposal = propose(files, edits, {
    project: projectId,
    revision: "b".repeat(40),
    inputs: hash("workspace"),
    links: checkLinks(),
  });

  return S.decodeUnknownSync(EngineeringCandidate)(proposal.candidate);
}

export type Candidate = ReturnType<typeof candidate>;

export function testing(candidate: Candidate, failed?: string) {
  const records = checks.map(({ id, tool, command }) => ({
    candidate,
    criterion: id,
    observation: `${candidate.inputs}-${id}`,
    trial: "restart",
    tool,
    source: "fresh",
    command,
    operation: "completed",
    check: failed === id ? "failed" : "passed",
    failures: [],
    measurement: null,
    report,
  }));

  return { _tag: "testing", records };
}

type Request = Extract<ReturnType<typeof engineeringRoute>, { status: "ready" }>;

function stagePlan(request: Request) {
  const executionId = `EXEC-${request.producer}`;
  const leaf = {
    _tag: "check",
    id: request.producer,
    rule: request.stage,
    grants: ["check"],
    units: 1,
    maxAttempts: 1,
    parent: null,
    input: null,
    when: "always",
    failure: "block",
  };
  const plan = S.decodeUnknownSync(HarnessPlan)({
    schemaVersion: 1,
    projectId,
    runId,
    executionId,
    objective: { revision: request.revision, brief: request.stage, selected: [] },
    bounds: { depth: 0, children: 0, concurrency: 1, retries: 0, timeoutMs: 1000 },
    stages: [leaf],
  });
  if (!validRoute(plan)) throw Error("Invalid stage binding");

  return plan;
}

function harness(request: Request): HarnessRun {
  const plan = stagePlan(request);
  const registration = hash("evaluator");
  const digest = hash(JSON.stringify({ plan, registration }));
  const ticket = {
    runId: plan.runId,
    projectId: plan.projectId,
    executionId: plan.executionId,
    digest,
    cursor: 1,
  };

  return { ticket, registration, plan, deadline: 1000, progress: { stop: null, attempts: [] } };
}

function checkedOutput(request: Request, artifact: StageArtifact) {
  const run = harness(request);
  const started = moveHarness(run, { type: "tick" }, 0);
  if (!started) throw Error("Missing reservation");

  const verdict = { status: "passed", reference: artifactReference(artifact) } as const;
  const finish = { type: "finish", observation: null, verdict } as const;
  const progress = moveHarness({ ...run, progress: started }, finish, 1);
  if (!progress) throw Error("Missing verdict");

  const { output } = projectHarness({ ...run, progress });
  if (!output) throw Error("Missing checked output");

  return output;
}

function append(snapshot: EngineeringSnapshot, input: unknown): EngineeringSnapshot {
  const request = engineeringRoute(snapshot);
  if (request.status !== "ready") throw Error("No next stage");

  const artifact = S.decodeUnknownSync(StageArtifact, { onExcessProperty: "error" })(input);
  const output = checkedOutput(request, artifact);
  const verified = [...snapshot.verified];

  if (artifact._tag === "review") {
    verified.push({ ownerId: artifact.ownerId, digest: output.reference });
  }

  return {
    ...snapshot,
    current: artifact._tag === "development" ? artifact.candidate : snapshot.current,
    verified,
    history: [...snapshot.history, { artifact, output }],
  };
}

export function provide(snapshot: EngineeringSnapshot, ...artifacts: unknown[]) {
  return artifacts.reduce<EngineeringSnapshot>(append, snapshot);
}
