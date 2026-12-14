import { isDeepStrictEqual } from "node:util";
import { Schema as S } from "effect";
import { evaluate, type Verdict } from "./evidence.ts";
import { judgments } from "./judgments.ts";
import { type CaseProfile, type CaseRun, CaseSnapshot, caseTarget, checkTarget } from "./rubric.ts";

type Side = CaseRun["side"];
type Selection = CaseRun["capture"]["selection"];
type Row = ReturnType<typeof assess>;

const decode = S.decodeUnknownSync(CaseSnapshot, { onExcessProperty: "error" });
const sides = ["baseline", "candidate"] as const;

function indexRuns({ profile, runs }: CaseSnapshot) {
  const slots = new Map<string, CaseRun>();
  const captures = new Set<string>();
  const observations = new Set<string>();

  for (const run of runs) {
    const key = `${run.side}:${run.trial}`;
    if (!profile.trials.includes(run.trial) || slots.has(key)) throw Error("Unexpected trial");
    if (captures.has(run.capture.id)) throw Error("Repeated capture");

    for (const record of run.records) {
      if (observations.has(record.observation)) throw Error("Repeated observation");
      observations.add(record.observation);
    }

    captures.add(run.capture.id);
    slots.set(key, run);
  }

  return slots;
}

function matches(actual: Selection, expected: Selection) {
  return (
    actual.model === expected.model &&
    isDeepStrictEqual(new Set(actual.tools), new Set(expected.tools)) &&
    isDeepStrictEqual(new Set(actual.skills), new Set(expected.skills))
  );
}

function checkAnswer({ profile, verified }: CaseSnapshot, run: CaseRun) {
  const candidate = checkTarget(profile, run.capture);
  const criteria = profile.rubric.checks.map(({ id, tool }) => ({
    id,
    tool,
    metric: null,
    trials: [run.trial],
  }));

  return evaluate({ candidate, criteria, verified, records: run.records }).verdicts;
}

function combine(criteria: readonly Pick<Verdict, "status">[]) {
  if (criteria.some(({ status }) => status === "failed")) return "failed";
  if (criteria.some(({ status }) => status !== "passed")) return "inconclusive";

  return "passed";
}

function unavailable(reason: string, selectionMatched: boolean | null = null) {
  return {
    status: selectionMatched === false ? "failed" : "inconclusive",
    reason,
    selectionMatched,
    checks: [],
  } as const;
}

function available(
  { profile, verified }: CaseSnapshot,
  output: CaseSnapshot["verified"][number] | null,
) {
  if (!output) return false;

  return [profile.fixture.input, output].every((ref) =>
    verified.some((entry) => isDeepStrictEqual(entry, ref)),
  );
}

function deterministic(snapshot: CaseSnapshot, run: CaseRun | undefined) {
  if (!run) return unavailable("MissingTrial");

  const { profile } = snapshot;
  const { capture, side, trial } = run;
  if (capture.target !== caseTarget(profile, side, trial) || capture.source !== "fresh")
    return unavailable("Incomparable");

  // Selection is observable even when the chosen stack produces no answer.
  const selectionMatched = matches(capture.selection, profile[side].expected);
  if (capture.result._tag === "failed") return unavailable("OperationFailed", selectionMatched);

  if (!available(snapshot, capture.result.output))
    return unavailable("MissingEvidence", selectionMatched);

  const checks = checkAnswer(snapshot, run);
  const status = selectionMatched ? combine(checks) : "failed";

  return {
    status,
    reason: null,
    selectionMatched,
    checks,
  } as const;
}

function assess(snapshot: CaseSnapshot, run: CaseRun | undefined, side: Side, trial: string) {
  const gate = deterministic(snapshot, run);
  const review = judgments(snapshot, gate.status === "passed" ? run : undefined);
  const status = gate.status === "passed" ? combine(review.quality) : gate.status;

  const capture = run?.capture;

  return {
    side,
    trial,
    status,
    reason: gate.reason,
    observation: capture?.id ?? null,
    selection: capture?.selection ?? null,
    selectionMatched: gate.selectionMatched,
    costMicros: capture?.costMicros ?? null,
    latencyMs: capture?.latencyMs ?? null,
    interventions: capture?.interventions ?? null,
    failure: capture?.result._tag === "failed" ? capture.result.reason : null,
    checks: gate.checks,
    ...review,
  };
}

function suggestions(profile: CaseProfile) {
  const checks = profile.rubric.checks.map((rule) => ({ ...rule, kind: "check" }));
  const quality = profile.rubric.quality.map((rule) => ({ ...rule, kind: "skill" }));

  return [
    {
      id: "selection",
      kind: "check",
      improvement: "Check the selected stack against the fixture before dispatch.",
    },
    ...checks,
    ...quality,
  ];
}

function failed(row: Row, id: string) {
  if (id === "selection") return row.selectionMatched === false;

  return [...row.checks, ...row.quality].some(
    ({ criterion, status }) => criterion === id && status === "failed",
  );
}

function propose(profile: CaseProfile, rows: readonly Row[], side: Side) {
  return suggestions(profile).flatMap(({ id, kind, improvement }) => {
    const trials = rows
      .filter((row) => row.side === side && failed(row, id))
      .map(({ trial }) => trial);
    if (trials.length < 2) return [];

    return [
      { status: "proposed", kind, side, criterion: id, trials, change: improvement } as const,
    ];
  });
}

/** Recompute both sides for every trial. Return pending reviews and proposals, never policy edits. */
export function evaluateCases(input: unknown) {
  const snapshot = decode(input);
  const slots = indexRuns(snapshot);
  const { profile } = snapshot;

  const rows = sides.flatMap((side) =>
    profile.trials.map((trial) => assess(snapshot, slots.get(`${side}:${trial}`), side, trial)),
  );
  const proposals = sides.flatMap((side) => propose(profile, rows, side));

  return { profile, rows, proposals };
}
