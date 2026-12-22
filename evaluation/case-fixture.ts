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

const input = {
  effect: 4,
  available: [current, legacy],
  files,
};

/** Return a reference pairing the lab owner with the value's fingerprint. */
function reference(value: unknown) {
  return {
    ownerId: "lab",
    digest: fingerprint(value),
  };
}

/** Build a version 1 writer configuration that fingerprints the model, tools, and current skill. */
function stack(model: string) {
  const expected = {
    model,
    tools,
    skills: [current],
  };

  return {
    id: model,
    version: 1,
    build: fingerprint(expected),
    producer: "writer",
    expected,
  };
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

/** Return selected Effect 4 review skill IDs or throw if discovery or selection fails. */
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

  /** Return the qualified identifier of this selected review skill. */
  function selectedSkillId({ id }: NonNullable<typeof plan.selected>[number]) {
    return id;
  }

  return plan.selected.map(selectedSkillId);
}

/** Choose a correct answer, wrong citation, missing report, or timeout. */
type Example =
  /** Cite the current skill and include a passing citation report. */
  | "good"
  /** Cite the legacy skill and fail the exact identifier check. */
  | "defective"
  /** Cite the current skill but omit the passing check's report. */
  | "insufficient"
  /** Simulate a timeout with no output or citation record. */
  | "unavailable";

/** A timed-out trial cannot supply an output reference. */
function timedOut() {
  return {
    _tag: "failed",
    reason: "Timeout",
  } as const;
}

/** Bind the submitted answer to the fixture's citation rationale. */
function completedAnswer(answer: string) {
  return {
    _tag: "completed",
    output: reference({
      answer,
      reason: "Matches Effect 4",
    }),
  } as const;
}

/** Record selected skills, side-specific cost, 20-millisecond latency, and an output reference or timeout. */
function observe(
  example: Example,
  trial: string,
  side: CaseRun["side"],
  answer: string,
): CaseRun["capture"] {
  const selection = {
    model: profile[side].id,
    tools,
    skills: select(),
  };

  const result = example === "unavailable" ? timedOut() : completedAnswer(answer);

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

/** Preserve the failed capture without inventing evidence or judgments. */
function unobservedTrial(
  side: CaseRun["side"],
  trial: string,
  capture: CaseRun["capture"],
): CaseRun {
  return {
    side,
    trial,
    capture,
    judgments: [],
    records: [],
  };
}

/** Keep the trial's single deterministic check separate from later judgments. */
function checkedTrial(
  side: CaseRun["side"],
  trial: string,
  capture: CaseRun["capture"],
  record: CaseRun["records"][number],
): CaseRun {
  return {
    side,
    trial,
    capture,
    judgments: [],
    records: [record],
  };
}

/** Simulate the exact-ID check, withholding the report only for the insufficient-evidence case. */
function citationCheck(
  example: Example,
  trial: string,
  capture: CaseRun["capture"],
  answer: string,
) {
  const candidate = checkTarget(profile, capture);

  const check = answer === current ? "passed" : "failed";

  const report =
    example === "insufficient"
      ? null
      : reference({
          candidate,
          check,
          answer,
        });

  return {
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
}

/** Scripted answers and costs, real skill resolution and an exact-ID check. */
export function sample(
  example: Example = "good",
  trial = "first",
  side: CaseRun["side"] = "candidate",
): CaseRun {
  const answer = example === "defective" ? legacy : current;

  const capture = observe(example, trial, side, answer);
  if (capture.result._tag === "failed") {
    return unobservedTrial(side, trial, capture);
  }

  return checkedTrial(side, trial, capture, citationCheck(example, trial, capture, answer));
}

/** Collect available output and report references plus all judgment references for the run. */
function reads({ capture, records, judgments }: CaseRun) {
  const output = capture.result._tag === "completed" ? capture.result.output : null;

  /** Include the record's report reference only when present. */
  function availableReportReferences({ report }: NonNullable<typeof records>[number]) {
    return report ? [report] : [];
  }

  return [
    ...(output ? [output] : []),
    ...records.flatMap(availableReportReferences),
    ...judgments.map(judgmentReference),
  ];
}

/** Simulate current access to exactly the supplied example artifacts. */
export function snapshot(...runs: CaseRun[]): CaseSnapshot {
  return {
    profile,
    runs,
    verified: [profile.fixture.input, ...runs.flatMap(reads)],
  };
}

/** Supply the grade for one criterion in a reviewer's judgment. */
type Grade = Judgment["ratings"][number]["grade"];

/** Supply fixed reviewer answers to requests issued by the deterministic gate. */
export function judge(run: CaseRun, grades: Grade[] = ["passed", "passed"]): CaseRun {
  const { rows } = evaluateCases(snapshot(run));

  /** Return all review requests from this evaluation row. */
  function rowReviewRequests({ requests }: NonNullable<typeof rows>[number]) {
    return requests;
  }

  /** Collect review requests across evaluation rows in their original order. */
  function collectReviewRequests() {
    return rows.flatMap(rowReviewRequests);
  }

  const requests = collectReviewRequests();
  if (requests.length !== grades.length) {
    throw Error("Unexpected review count");
  }

  /** Return the reviewer's explanation judgment or throw if the corresponding grade is missing. */
  function gradeExplanationRequest(
    { reviewer, token }: NonNullable<typeof requests>[number],
    index: number,
  ) {
    const grade = grades[index];
    if (!grade) {
      throw Error("Missing grade");
    }

    return {
      reviewer,
      request: token,
      ratings: [
        {
          criterion: "explanation",
          grade,
        },
      ],
    };
  }

  /** Pair review requests with grades in order to produce explanation judgments. */
  function assembleReviewerJudgments() {
    return requests.map(gradeExplanationRequest);
  }

  const judgments = assembleReviewerJudgments();

  return {
    ...run,
    judgments,
  };
}
