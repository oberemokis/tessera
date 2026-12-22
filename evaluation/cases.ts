import { isDeepStrictEqual } from "node:util";
import { Schema as S } from "effect";
import { evaluate, type Verdict } from "./evidence.ts";
import { judgments } from "./judgments.ts";
import { type CaseProfile, type CaseRun, CaseSnapshot, caseTarget, checkTarget } from "./rubric.ts";

/** Callers identify the run as either baseline or candidate. */
type Side = CaseRun["side"];

/** A capture records the selected model, tools, and skills. */
type Selection = CaseRun["capture"]["selection"];

/** Callers receive one side's trial verdict, capture details, checks, and quality review. */
type Row = ReturnType<typeof assess>;

/** Require a strict case snapshot before matching runs and evidence. */
const decode = S.decodeUnknownSync(CaseSnapshot, {
  onExcessProperty: "error",
});

const sides = ["baseline", "candidate"] as const;

/** Reject repeated observations even when they are attached to different trials. */
function registerObservations(run: CaseRun, observations: Set<string>) {
  for (const record of run.records) {
    if (observations.has(record.observation)) {
      throw Error("Repeated observation");
    }

    observations.add(record.observation);
  }
}

/** Index runs, rejecting unlisted trials and duplicate side-trial pairs, capture IDs, or observations. */
function indexRuns({ profile, runs }: CaseSnapshot) {
  const slots = new Map<string, CaseRun>();

  const captures = new Set<string>();

  const observations = new Set<string>();

  for (const run of runs) {
    const key = `${run.side}:${run.trial}`;

    /** The profile omits this trial or the same side already recorded it. */
    function isUnlistedOrRepeatedTrial() {
      return !profile.trials.includes(run.trial) || slots.has(key);
    }

    if (isUnlistedOrRepeatedTrial()) {
      throw Error("Unexpected trial");
    }

    if (captures.has(run.capture.id)) {
      throw Error("Repeated capture");
    }

    registerObservations(run, observations);

    captures.add(run.capture.id);

    slots.set(key, run);
  }

  return slots;
}

/** Match models exactly and compare tools and skills as sets. */
function matches(actual: Selection, expected: Selection) {
  return (
    actual.model === expected.model &&
    isDeepStrictEqual(new Set(actual.tools), new Set(expected.tools)) &&
    isDeepStrictEqual(new Set(actual.skills), new Set(expected.skills))
  );
}

/** Return this trial's check verdicts using run records and verified evidence. */
function checkAnswer({ profile, verified }: CaseSnapshot, run: CaseRun) {
  const candidate = checkTarget(profile, run.capture);

  /** Use the check's ID and tool for this trial alone, with no metric. */
  function scopeCheckToTrial({ id, tool }: NonNullable<typeof profile.rubric.checks>[number]) {
    return {
      id,
      tool,
      metric: null,
      trials: [run.trial],
    };
  }

  /** Build one criterion per rubric check for the current trial only. */
  function buildTrialCriteria() {
    return profile.rubric.checks.map(scopeCheckToTrial);
  }

  const criteria = buildTrialCriteria();

  return evaluate({
    candidate,
    criteria,
    verified,
    records: run.records,
  }).verdicts;
}

/** Fail if any criterion fails, pass if all pass, otherwise report inconclusive. */
function combine(criteria: readonly Pick<Verdict, "status">[]) {
  /** Detect an explicit failure for this criterion. */
  function hasFailedVerdict({ status }: NonNullable<typeof criteria>[number]) {
    return status === "failed";
  }

  /** A failed criterion defeats the overall verdict. */
  function hasFailure() {
    return criteria.some(hasFailedVerdict);
  }

  if (hasFailure()) {
    return "failed";
  }

  /** Match any criterion that did not pass, including failures. */
  function criterionDidNotPass({ status }: NonNullable<typeof criteria>[number]) {
    return status !== "passed";
  }

  /** Detect criteria without a passing verdict. */
  function hasUnresolvedCriterion() {
    return criteria.some(criterionDidNotPass);
  }

  if (hasUnresolvedCriterion()) {
    return "inconclusive";
  }

  return "passed";
}

/** A known selection mismatch fails even when no check could run. */
function selectionFailure(reason: string) {
  return {
    status: "failed",
    reason,
    selectionMatched: false,
    checks: [],
  } as const;
}

/** Missing checks leave matching or unknown selections inconclusive. */
function missingChecks(
  reason: string,
  selectionMatched:
    /** The observed selection matched the profile. */
    | true
    /** No comparison was possible. */
    | null,
) {
  return {
    status: "inconclusive",
    reason,
    selectionMatched,
    checks: [],
  } as const;
}

/** Report the reason without checks; fail on selection mismatch, otherwise return inconclusive. */
function unavailable(
  reason: string,
  selectionMatched:
    /** True indicates a matching selection; false indicates a mismatch. */
    | boolean
    /** The default leaves the selection match unknown. */
    | null = null,
) {
  if (selectionMatched === false) {
    return selectionFailure(reason);
  }

  return missingChecks(reason, selectionMatched);
}

/** Require the verified list to contain the fixture input and a supplied output. */
function available(
  { profile, verified }: CaseSnapshot,
  output:
    /** Callers supply an output reference for comparison with verified entries. */
    | CaseSnapshot["verified"][number]
    /** Callers indicate that no output reference is available. */
    | null,
) {
  if (!output) {
    return false;
  }

  const required = [profile.fixture.input, output];

  /** Determine whether verified evidence includes this input or output reference. */
  function hasVerifiedReference(ref: (typeof required)[number]) {
    /** Require the verified entry to match the reference exactly, including nested values. */
    function matchesEvidenceReference(entry: NonNullable<typeof verified>[number]) {
      return isDeepStrictEqual(entry, ref);
    }

    return verified.some(matchesEvidenceReference);
  }

  return required.every(hasVerifiedReference);
}

/** Evaluate comparable runs against selection and answer requirements, failing selection mismatches even without answers. */
function deterministic(
  snapshot: CaseSnapshot,
  run:
    /** Callers supply a run for selection and answer checks. */
    | CaseRun
    /** Omitting the run marks the trial missing and its outcome inconclusive. */
    | undefined,
) {
  if (!run) {
    return unavailable("MissingTrial");
  }

  const { profile } = snapshot;
  const { capture, side, trial } = run;

  /** The capture's target differs from this side's trial target or its source isn't fresh. */
  function hasTargetOrFreshnessMismatch() {
    return capture.target !== caseTarget(profile, side, trial) || capture.source !== "fresh";
  }

  if (hasTargetOrFreshnessMismatch()) {
    return unavailable("Incomparable");
  }

  // Selection is observable even when the chosen stack produces no answer.
  const selectionMatched = matches(capture.selection, profile[side].expected);

  if (capture.result._tag === "failed") {
    return unavailable("OperationFailed", selectionMatched);
  }

  if (!available(snapshot, capture.result.output)) {
    return unavailable("MissingEvidence", selectionMatched);
  }

  const checks = checkAnswer(snapshot, run);

  const status = selectionMatched ? combine(checks) : "failed";

  return {
    status,
    reason: null,
    selectionMatched,
    checks,
  } as const;
}

/** Use quality verdicts to determine trial status only after preliminary checks pass. */
function assess(
  snapshot: CaseSnapshot,
  run:
    /** The run supplies capture details, evidence records, and any operation failure. */
    | CaseRun
    /** Without a run, callers receive an inconclusive assessment with no capture details. */
    | undefined,
  side: Side,
  trial: string,
) {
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

/** List selection advice first, then check and skill improvements from the rubric. */
function suggestions(profile: CaseProfile) {
  /** Keep this rule's details and classify its suggestion as a check. */
  function markCheckSuggestion(rule: NonNullable<typeof profile.rubric.checks>[number]) {
    return {
      ...rule,
      kind: "check",
    };
  }

  /** Turn rubric checks into improvement suggestions in rubric order. */
  function collectCheckImprovements() {
    return profile.rubric.checks.map(markCheckSuggestion);
  }

  const checks = collectCheckImprovements();

  /** Keep this quality rule's details and classify its suggestion as a skill. */
  function markSkillSuggestion(rule: NonNullable<typeof profile.rubric.quality>[number]) {
    return {
      ...rule,
      kind: "skill",
    };
  }

  /** Turn quality rules into skill improvement suggestions in rubric order. */
  function collectSkillImprovements() {
    return profile.rubric.quality.map(markSkillSuggestion);
  }

  const quality = collectSkillImprovements();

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

/** Detect a selection mismatch or, for other criteria, an explicit failure. */
function failed(row: Row, id: string) {
  if (id === "selection") {
    return row.selectionMatched === false;
  }

  /** Match only failed verdicts for the requested criterion. */
  function hasFailedCriterion() {
    const criteria = [...row.checks, ...row.quality];

    /** Match only failed verdicts for the requested criterion. */
    function matchesFailedCriterion({ criterion, status }: NonNullable<typeof criteria>[number]) {
      return criterion === id && status === "failed";
    }

    return criteria.some(matchesFailedCriterion);
  }

  return hasFailedCriterion();
}

/** Propose improvements for criteria that fail in at least two trials on this side. */
function propose(profile: CaseProfile, rows: readonly Row[], side: Side) {
  /** Return this improvement with its failing trials only when at least two qualify. */
  function proposalsForFailedTrials() {
    const proposals = suggestions(profile);

    /** Return this improvement with its failing trials only when at least two qualify. */
    function proposeCriterionChange({
      id,
      kind,
      improvement,
    }: NonNullable<typeof proposals>[number]) {
      /** Select assessments for this side that show the requested criterion's failure. */
      function failsCriterionOnSide(row: NonNullable<typeof rows>[number]) {
        return row.side === side && failed(row, id);
      }

      /** Return the trial identifier from the matching assessment. */
      function failedTrialId({ trial }: (typeof rows)[number]) {
        return trial;
      }

      /** Collect trial identifiers for this side's failures on the selected criterion. */
      function collectFailedTrialIds() {
        return rows.filter(failsCriterionOnSide).map(failedTrialId);
      }

      const trials = collectFailedTrialIds();
      if (trials.length < 2) {
        return [];
      }

      return [
        {
          status: "proposed",
          kind,
          side,
          criterion: id,
          trials,
          change: improvement,
        } as const,
      ];
    }

    return proposals.flatMap(proposeCriterionChange);
  }

  return proposalsForFailedTrials();
}

/** Recompute both sides for every trial. Return pending reviews and proposals, never policy edits. */
export function evaluateCases(input: unknown) {
  const snapshot = decode(input);

  const slots = indexRuns(snapshot);

  const { profile } = snapshot;

  /** Return assessments for one side in the profile's trial order. */
  function assessSideTrials(side: NonNullable<typeof sides>[number]) {
    /** Assess this trial using the side's matching run or record its absence. */
    function assessTrialRun(trial: string) {
      return assess(snapshot, slots.get(`${side}:${trial}`), side, trial);
    }

    return profile.trials.map(assessTrialRun);
  }

  /** Assess every baseline trial, then every candidate trial, including missing runs. */
  function assessBothSides() {
    return sides.flatMap(assessSideTrials);
  }

  const rows = assessBothSides();

  /** Generate proposals from repeated failures on this side alone. */
  function proposeSideImprovements(side: NonNullable<typeof sides>[number]) {
    return propose(profile, rows, side);
  }

  /** Collect baseline improvement proposals followed by candidate improvement proposals. */
  function collectSideProposals() {
    return sides.flatMap(proposeSideImprovements);
  }

  const proposals = collectSideProposals();

  return {
    profile,
    rows,
    proposals,
  };
}
