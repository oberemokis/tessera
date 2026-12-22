import { sha256 } from "../digest.ts";
import { Schema as S } from "effect";
import { propose } from "../evaluation/changes.ts";
import {
  prepareStageArtifact,
  EngineeringCandidate,
  EngineeringPlan,
  type EngineeringSnapshot,
} from "./artifacts.ts";
import { engineeringRoute } from "./engineering.ts";
import { checkedOutput } from "./harness-fixture.ts";

const projectId = "PROJECT-journal";
const runId = "RUN-recovery";

export const criteria = [
  {
    id: "resume",
    description: "Resume the original job",
  },
  {
    id: "once",
    description: "Do not repeat delivery",
  },
];

/** Build a restart check using the criterion identifier as Vitest's argument. */
function criterionRestartCheck(criterion: NonNullable<typeof criteria>[number]) {
  return {
    ...criterion,
    command: ["vitest", criterion.id],
    tool: "vitest",
    trials: ["restart"],
    metric: null,
  };
}

/** Create Vitest restart checks without metrics for both recovery criteria. */
function buildRestartChecks() {
  return criteria.map(criterionRestartCheck);
}

const checks = buildRestartChecks();

const report = {
  ownerId: "ci",
  digest: sha256("runner report"),
};

/** Check plan overrides before assembling a fixture history. */
const decodePlan = S.decodeUnknownSync(EngineeringPlan);

/** Use the same candidate schema for each proposed revision. */
const decodeCandidate = S.decodeUnknownSync(EngineeringCandidate);

/** Validate plan overrides and start with empty history, no candidate, and one verified report. */
export function start(overrides: Partial<EngineeringPlan> = {}): EngineeringSnapshot {
  const plan = decodePlan({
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

  return {
    plan,
    current: null,
    history: [],
    verified: [report],
  };
}

/** Return manifest, requirement, and decision files with the requirement document's digest. */
function specificationTree() {
  const base = {
    schemaVersion: 1,
    status: "accepted",
    relations: [],
  };

  const doc = JSON.stringify({
    ...base,
    id: "REQ",
    kind: "requirement",
    title: "Resume",
    acceptanceCriteria: criteria,
  });

  const decision = {
    ...base,
    id: "ADR",
    kind: "decision",
    title: "Use a journal",
  };

  const documents = [
    {
      id: "REQ",
      path: "req.json",
    },
    {
      id: "ADR",
      path: "adr.json",
    },
  ];

  const files = new Map([
    [
      "manifest.json",
      JSON.stringify({
        schemaVersion: 1,
        documents,
      }),
    ],
    ["req.json", doc],
    ["adr.json", JSON.stringify(decision)],
  ]);

  return {
    files,
    expected: sha256(doc),
  };
}

/** Link each check to the requirement, journal decision, resume symbol, and corresponding test. */
function checkLinks() {
  /** Use the criterion identifier as the test identifier and retain its execution settings. */
  function criterionTestLink({ id, command, tool, trials }: NonNullable<typeof checks>[number]) {
    return {
      requirement: "REQ",
      criterion: id,
      decision: "ADR",
      symbol: "resume",
      test: id,
      command,
      tool,
      trials,
    };
  }

  return checks.map(criterionTestLink);
}

// Use the specification gate's identity, including the bytes of the documentation proposal.

/** Propose a requirement title change and return the validated workspace candidate. */
export function candidate(title: string) {
  const { files, expected } = specificationTree();

  const patch = [
    {
      op: "replace",
      path: "/title",
      value: title,
    },
  ];

  const edits = [
    {
      id: "REQ",
      expected,
      patch,
    },
  ];

  const proposal = propose(files, edits, {
    project: projectId,
    revision: "b".repeat(40),
    inputs: sha256("workspace"),
    links: checkLinks(),
  });

  return decodeCandidate(proposal.candidate);
}

/** Receive the engineering candidate representing the proposed requirement title change. */
export type Candidate = ReturnType<typeof candidate>;

/**
 * Identify one restart observation across genuine and replayed records.
 * @param candidate - The source candidate whose inputs identify the run.
 * @param criterion - The planned check that produced the sample.
 * @returns The observation ID shared by all presentations of this sample.
 */
export function observationId(candidate: Candidate, criterion: string) {
  return `${candidate.inputs}-${criterion}`;
}

/** Generate passing restart records by default, failing only the specified criterion. */
export function testing(candidate: Candidate, failed?: string) {
  /** Build a completed restart record using candidate inputs and criterion to identify the observation. */
  function candidateRestartRecord({ id, tool, command }: NonNullable<typeof checks>[number]) {
    return {
      candidate,
      criterion: id,
      observation: observationId(candidate, id),
      trial: "restart",
      tool,
      source: "fresh",
      command,
      operation: "completed",
      check: failed === id ? "failed" : "passed",
      failures: [],
      measurement: null,
      report,
    };
  }

  /** Create one fresh restart record per fixture check for the supplied candidate. */
  function buildRestartRecords() {
    return checks.map(candidateRestartRecord);
  }

  const records = buildRestartRecords();

  return {
    _tag: "testing",
    records,
  };
}

/** Append the artifact and checked output; reject invalid artifacts or unavailable stages. */
function append(snapshot: EngineeringSnapshot, input: unknown): EngineeringSnapshot {
  const request = engineeringRoute(snapshot);
  if (request.status !== "ready") {
    throw Error("No next stage");
  }

  return appendStage(snapshot, request, input);
}

/** Only an outstanding engineering request may produce another handoff. */
export type StageRequest = Extract<
  ReturnType<typeof engineeringRoute>,
  {
    /** The route is waiting for a checked result. */
    status: "ready";
  }
>;

/**
 * Append a checked result to the snapshot that produced the request.
 * @param snapshot - The original history, left untouched.
 * @param request - The ready decision already observed for this history.
 * @param input - Proposed artifact, checked before its output is recorded.
 * @returns A new history with one additional receipt, or an exception for an invalid artifact.
 */
export function appendStage(
  snapshot: EngineeringSnapshot,
  request: StageRequest,
  input: unknown,
): EngineeringSnapshot {
  const { artifact, reference } = prepareStageArtifact(input);

  const { projectId, runId } = snapshot.plan;

  const output = checkedOutput(
    {
      ...request,
      projectId,
      runId,
    },
    reference,
  );

  const verified = [...snapshot.verified];

  if (artifact._tag === "review") {
    verified.push({
      ownerId: artifact.ownerId,
      digest: output.reference,
    });
  }

  return {
    ...snapshot,
    current: artifact._tag === "development" ? artifact.candidate : snapshot.current,
    verified,
    history: [
      ...snapshot.history,
      {
        artifact,
        output,
      },
    ],
  };
}

/** Apply artifacts in order, returning the updated snapshot or propagating the first error. */
export function provide(snapshot: EngineeringSnapshot, ...artifacts: unknown[]) {
  return artifacts.reduce<EngineeringSnapshot>(append, snapshot);
}
