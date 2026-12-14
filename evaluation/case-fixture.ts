import { Result } from "effect";
import { selectSkills } from "../agents/selection.ts";
import { discoverSkills } from "../agents/skills.ts";
import { evaluateCases } from "./cases.ts";
import {
  type CaseProfile,
  type CaseRun,
  type CaseSnapshot,
  caseTarget,
  checkTarget,
  fingerprint,
  type Judgment,
  judgmentReference,
} from "./rubric.ts";

const current = "project:skill/current";
const legacy = "project:skill/legacy";
const tools = ["selectSkills"];
const files = [
  ["current/SKILL.md", "Use current guidance"],
  ["current/skill.jsonc", '{"activation":"automatic","majors":{"effect":4}}'],
  ["legacy/SKILL.md", "Use legacy guidance"],
  ["legacy/skill.jsonc", '{"activation":"automatic","majors":{"effect":3}}'],
] as const;
const input = { effect: 4, available: [current, legacy], files };

function reference(value: unknown) {
  return { ownerId: "lab", digest: fingerprint(value) };
}

function stack(model: string) {
  const expected = { model, tools, skills: [current] };

  return { id: model, version: 1, build: fingerprint(expected), producer: "writer", expected };
}

/** Scripted variants share one versioned skill catalog and one mandatory rubric. */
export const profile = {
  schemaVersion: 1,
  project: "library",
  revision: "example-1",
  fixture: {
    id: "major",
    version: 2,
    input: reference(input),
    question: "Which review skill applies to Effect 4? Cite its qualified ID and explain why.",
  },
  rubric: {
    id: "review",
    version: 3,
    checks: [
      {
        id: "citation",
        tool: "exact-id",
        improvement: "Verify the qualified ID before submitting the answer.",
      },
    ],
    quality: [
      {
        id: "explanation",
        pass: "Explains the major constraint",
        fail: "Names a skill without a reason",
        improvement: "Add a worked version-matching example to the review skill.",
      },
    ],
  },
  baseline: stack("model-a"),
  candidate: stack("model-b"),
  trials: ["first", "second"],
  judges: ["ada", "ben"],
} as const satisfies CaseProfile;

function select() {
  const catalogFiles = new Map<string, string>(input.files);
  const catalog = Result.getOrThrow(discoverSkills(new Map([["project", catalogFiles]])));
  const plan = Result.getOrThrow(
    selectSkills(catalog, {
      stage: "review",
      role: "correctness",
      task: "change",
      harness: "evaluation",
      paths: [],
      imports: ["effect"],
      majors: new Map([["effect", input.effect]]),
      tools,
      packs: [input.available],
      required: [],
      native: new Map(),
      manual: [],
      requested: [],
      budget: 1024,
    }),
  );

  return plan.selected.map(({ id }) => id);
}

type Example = "good" | "defective" | "insufficient" | "unavailable";

function observe(
  example: Example,
  trial: string,
  side: CaseRun["side"],
  answer: string,
): CaseRun["capture"] {
  const selection = { model: profile[side].id, tools, skills: select() };
  const result =
    example === "unavailable"
      ? ({ _tag: "failed", reason: "Timeout" } as const)
      : ({ _tag: "completed", output: reference({ answer, reason: "Matches Effect 4" }) } as const);

  return {
    target: caseTarget(profile, side, trial),
    id: `${side}-${trial}`,
    source: "fresh",
    selection,
    costMicros: side === "baseline" ? 7 : 5,
    latencyMs: 20,
    interventions: 0,
    result,
  };
}

/** Scripted answers and costs, real skill resolution and an exact-ID check. */
export function sample(
  example: Example = "good",
  trial = "first",
  side: CaseRun["side"] = "candidate",
): CaseRun {
  const answer = example === "defective" ? legacy : current;
  const capture = observe(example, trial, side, answer);
  const base = { side, trial, capture, judgments: [] };
  if (capture.result._tag === "failed") return { ...base, records: [] };

  const candidate = checkTarget(profile, capture);
  const check = answer === current ? "passed" : "failed";
  const report = example === "insufficient" ? null : reference({ candidate, check, answer });

  const record = {
    candidate,
    criterion: "citation",
    tool: "exact-id",
    trial,
    observation: `check-${capture.id}`,
    source: "fresh",
    command: ["exact-id", current],
    operation: "completed",
    check,
    failures: [],
    measurement: null,
    report,
  } as const;

  return { ...base, records: [record] };
}

function reads({ capture, records, judgments }: CaseRun) {
  const output = capture.result._tag === "completed" ? capture.result.output : null;

  return [
    ...(output ? [output] : []),
    ...records.flatMap(({ report }) => (report ? [report] : [])),
    ...judgments.map(judgmentReference),
  ];
}

/** Simulate current access to exactly the supplied example artifacts. */
export function snapshot(...runs: CaseRun[]): CaseSnapshot {
  return { profile, runs, verified: [profile.fixture.input, ...runs.flatMap(reads)] };
}

type Grade = Judgment["ratings"][number]["grade"];

/** Supply fixed reviewer answers to requests issued by the deterministic gate. */
export function judge(run: CaseRun, grades: Grade[] = ["passed", "passed"]): CaseRun {
  const { rows } = evaluateCases(snapshot(run));
  const requests = rows.flatMap(({ requests }) => requests);
  if (requests.length !== grades.length) throw Error("Unexpected review count");

  const judgments = requests.map(({ reviewer, token }, index) => {
    const grade = grades[index];
    if (!grade) throw Error("Missing grade");

    return { reviewer, request: token, ratings: [{ criterion: "explanation", grade }] };
  });

  return { ...run, judgments };
}
