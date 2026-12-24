import { Result, Schema as S } from "effect";
import { AttemptId, OperationId } from "../core/vocabulary.ts";
import type { ObservationResult } from "./runtime.ts";

/** Supply the host's own name for one round of work. It is unique within the stage attempt. */
const key = S.String.check(S.isPattern(/\S/u));

/** One piece of native work that a stage attempt may start. Only enrolled work is observed. */
export const WorkUnit = S.Struct({
  /** Identify the operation that started the work. */
  operationId: OperationId,

  /** Identify the stage attempt that accounts for the work. */
  attemptId: AttemptId,

  /** Name the work at its host. A further round of the same child has a key of its own. */
  key,

  /** Tell the kinds of native work apart. They never decide on the progress of a stage. */
  kind: S.Literals([
    /** The turn of the agent that Tessera prompted. */
    "turn",
    /** A round of a child session that the agent started. */
    "child",
    /** A command that runs in the background. */
    "command",
    /** One attempt of an Orca worker at a task. */
    "worker",
  ]),

  /** State what the stage needs from the work. Any work that can still write holds the stage. */
  needs: S.Literals([
    /** The stage needs a passed check in addition to the outcome. */
    "check",
    /** The stage needs a successful outcome. */
    "outcome",
    /** The stage needs only the end of the work. */
    "nothing",
  ]),
});

/** Identify one enrolled piece of native work and what the stage needs from it. */
export type WorkUnit = typeof WorkUnit.Type;

/** What a host reported about one unit. Each fact stands alone and proves none of the others. */
export const WorkObservation = S.Struct({
  /** Name the observed work. */
  key,

  /** Report how the operation ended, which says nothing about its process. */
  outcome: S.Literals([
    /** The operation has not ended yet. */
    "pending",
    /** The operation ended as intended. Its check can still have failed. */
    "succeeded",
    /** The operation could not do its work. */
    "failed",
    /** The host confirmed that the operation was cancelled. */
    "cancelled",
    /** The host cannot say how the operation ended. */
    "unknown",
  ]),

  /** Report the verdict of the check that the operation ran. An absent key means none was given. */
  check: S.optionalKey(
    S.Literals([
      /** The check accepted the work. */
      "passed",
      /** The check ran and refused the work. */
      "failed",
      /** The check gave no usable verdict. */
      "inconclusive",
    ]),
  ),

  /** Report whether the work can still write. */
  process: S.Literals([
    /** The process or session still runs. */
    "running",
    /** The host proved the end. */
    "exited",
    /** The host cannot prove the end, so a writer may remain. */
    "unverifiable",
  ]),

  /** Report what became of the resource of the host, such as a terminal. */
  release: S.optionalKey(
    S.Literals([
      /** The resource stays on purpose. */
      "held",
      /** The release has begun. */
      "pending",
      /** The host confirmed the release. */
      "released",
      /** The host cannot say whether it released the resource. */
      "unknown",
    ]),
  ),
});

/** Receive the separate facts that a host reported about one unit. */
export type WorkObservation = typeof WorkObservation.Type;

/** Everything known about the native work of one stage attempt. */
export type WorkRecord = {
  /** The enrolled units in the order of their enrollment. */
  readonly units: readonly WorkUnit[];

  /** The observations in the order of their arrival, possibly repeated or late. */
  readonly observations: readonly WorkObservation[];

  /** A cancellation was recorded for the attempt. */
  readonly cancelled: boolean;
};

/** Say why the state of the work cannot be decided. */
export type BlockReason =
  /** Two final reports about one unit exclude each other. */
  | "contradiction"
  /** The host reports work that nobody enrolled. */
  | "unassociated"
  /** Nothing is known about an enrolled unit. */
  | "missing"
  /** The end of a process is not proven. */
  | "exit-unproven"
  /** The outcome of an ended unit is not known. */
  | "outcome-unknown"
  /** The release of a resource is not confirmed. */
  | "release-unknown";

/** Name the next step that cannot cause a second effect. */
export type NextAction =
  /** Compare the record with the host. */
  | "inspect-host"
  /** Find the work again under its recorded identity. */
  | "reattach"
  /** Obtain a proof that the process ended. */
  | "confirm-exit"
  /** Ask the host again what became of the resource. */
  | "confirm-release";

/** What a stage attempt may do next. */
export type WorkDecision =
  /** All work is accounted for. */
  | {
      /** The attempt has ended. */
      readonly decision: "advance";

      /** The result of the attempt. */
      readonly result:
        /** Every needed operation succeeded. */
        | "completed"
        /** A needed operation failed. */
        | "failed"
        /** The attempt was cancelled. */
        | "cancelled";

      /** The joint verdict of the needed checks. */
      readonly check:
        /** Every needed check passed. */
        | "passed"
        /** A needed check refused the work. */
        | "failed"
        /** A needed check gave no verdict. */
        | "inconclusive"
        /** The attempt needs no check. */
        | "none";
    }
  /** Work is still going on. */
  | {
      /** The attempt cannot end yet. */
      readonly decision: "wait";

      /** The keys of the units that are not finished. */
      readonly keys: readonly string[];
    }
  /** The state of the work is uncertain. */
  | {
      /** Nothing may be released, reused or started again. */
      readonly decision: "block";

      /** The unit or observation that caused the block. */
      readonly key: string;

      /** The cause. */
      readonly reason: BlockReason;

      /** The next safe step. */
      readonly next: NextAction;
    };

/** A joined value, or the refusal to join two final values that exclude each other. */
type Joined<Value> = Result.Result<Value, "Contradiction">;

/**
 * Join two values of one fact, where a final value wins on either side.
 * @param prior Value that is known so far.
 * @param later Value that counts unless the prior one is final.
 * @param isFinal Tells whether no further report can change a value.
 * @returns The value that counts, or a contradiction between two different final values.
 */
function preferFinal<Value>(
  prior: Value,
  later: Value,
  isFinal: (value: Value) => boolean,
): Joined<Value> {
  /** Tell whether the later value is final as well, but a different one. */
  function excludesPrior() {
    return isFinal(later) && later !== prior;
  }

  if (!isFinal(prior)) {
    return Result.succeed(later);
  }

  if (excludesPrior()) {
    return Result.fail("Contradiction");
  }

  return Result.succeed(prior);
}

/** Tell whether an operation has ended in a known way. */
function isFinalOutcome(outcome: WorkObservation["outcome"]) {
  return outcome === "succeeded" || outcome === "failed" || outcome === "cancelled";
}

/** Join two outcomes. Between two open ones the later report counts. */
function mergeOutcome(prior: WorkObservation, next: WorkObservation) {
  return preferFinal(prior.outcome, next.outcome, isFinalOutcome);
}

/** Tell whether a check has decided. An inconclusive or absent verdict leaves it open. */
function isFinalVerdict(check: WorkObservation["check"]) {
  return check === "passed" || check === "failed";
}

/** Join two verdicts. A report without a verdict never removes one. */
function mergeCheck(prior: WorkObservation, next: WorkObservation) {
  return preferFinal(prior.check, next.check ?? prior.check, isFinalVerdict);
}

/** Keep a proven exit. Without one the later report counts. */
function mergeProcess(prior: WorkObservation, next: WorkObservation) {
  return prior.process === "exited" ? prior.process : next.process;
}

/** Keep a confirmed release. Otherwise the later report counts, if it mentions the resource. */
function mergeRelease(prior: WorkObservation, next: WorkObservation) {
  if (prior.release === "released") {
    return prior.release;
  }

  return next.release ?? prior.release;
}

/** Leave out an absent verdict, because the schema refuses a key that holds `undefined`. */
function checkField(check: WorkObservation["check"]): Pick<WorkObservation, "check"> {
  return check === undefined
    ? {}
    : {
        check,
      };
}

/** Leave out an absent release, because the schema refuses a key that holds `undefined`. */
function releaseField(release: WorkObservation["release"]): Pick<WorkObservation, "release"> {
  return release === undefined
    ? {}
    : {
        release,
      };
}

/** Join two reports about one unit. A proven end is never undone by a late or repeated report. */
export function mergeObservation(
  prior: WorkObservation,
  next: WorkObservation,
): Result.Result<WorkObservation, "Contradiction"> {
  if (prior.key !== next.key) {
    return Result.fail("Contradiction");
  }

  /** Join each fact on its own and stop at the first contradiction. */
  function* joinFacts() {
    const outcome = yield* mergeOutcome(prior, next);

    const check = yield* mergeCheck(prior, next);

    return {
      key: prior.key,
      outcome,
      process: mergeProcess(prior, next),
      ...checkField(check),
      ...releaseField(mergeRelease(prior, next)),
    };
  }

  return Result.gen(joinFacts);
}

/** The joined reports of each observed key, in the order in which the keys first arrived. */
type JoinedReports = ReadonlyMap<string, Joined<WorkObservation>>;

/** Add one report to what is known about its key. */
function joinReport(
  known: Joined<WorkObservation> | undefined,
  next: WorkObservation,
): Joined<WorkObservation> {
  if (known === undefined) {
    return Result.succeed(next);
  }

  // No later report can settle which of two final reports was wrong.
  if (Result.isFailure(known)) {
    return known;
  }

  return mergeObservation(known.success, next);
}

/** Join all reports per key. A repeated key keeps the place of its first report. */
function joinReports(observations: readonly WorkObservation[]): JoinedReports {
  const reports = new Map<string, Joined<WorkObservation>>();

  for (const observation of observations) {
    reports.set(observation.key, joinReport(reports.get(observation.key), observation));
  }

  return reports;
}

/** One enrolled unit with the facts that decide about it. */
type TrackedUnit = {
  /** The unit as it was enrolled. */
  readonly unit: WorkUnit;

  /** The joined report about the unit, or `undefined` if there is no usable one. */
  readonly report: WorkObservation | undefined;

  /** The stage still needs the outcome. A recorded cancellation ends this need. */
  readonly needsOutcome: boolean;
};

/** Find the joined report about one unit. */
function reportAbout({ key: unitKey }: WorkUnit, reports: JoinedReports) {
  const joined = reports.get(unitKey);

  if (joined === undefined) {
    return undefined;
  }

  // A contradiction blocks before any rule for one unit could take it for a missing report.
  return Result.isSuccess(joined) ? joined.success : undefined;
}

/** Tell whether the outcome of a unit can still change the result of the attempt. */
function stillNeedsOutcome({ needs }: WorkUnit, cancelled: boolean) {
  return needs !== "nothing" && !cancelled;
}

/** Bring each enrolled unit together with its report, in the order of enrollment. */
function trackUnits({ units, cancelled }: WorkRecord, reports: JoinedReports) {
  /** Gather the facts about one unit. */
  function track(unit: WorkUnit): TrackedUnit {
    return {
      unit,
      report: reportAbout(unit, reports),
      needsOutcome: stillNeedsOutcome(unit, cancelled),
    };
  }

  return units.map(track);
}

/** Name a tracked unit as its host does. */
function keyOf({ unit }: TrackedUnit) {
  return unit.key;
}

/** Hold everything until the named cause is resolved. */
function blockOn(cause: string, reason: BlockReason, next: NextAction): WorkDecision {
  return {
    decision: "block",
    key: cause,
    reason,
    next,
  };
}

/** Block on the first observed key whose reports exclude each other. */
function blockOnContradiction(reports: JoinedReports) {
  for (const [observed, report] of reports) {
    if (Result.isFailure(report)) {
      return blockOn(observed, "contradiction", "inspect-host");
    }
  }

  return undefined;
}

/** Collect the keys of all enrolled units. */
function enrolledKeys(tracked: readonly TrackedUnit[]): ReadonlySet<string> {
  return new Set(tracked.map(keyOf));
}

/** Block on the first observed key without a unit, because nobody enrolled that work. */
function blockOnUnassociated(tracked: readonly TrackedUnit[], reports: JoinedReports) {
  const enrolled = enrolledKeys(tracked);

  for (const observed of reports.keys()) {
    if (!enrolled.has(observed)) {
      return blockOn(observed, "unassociated", "inspect-host");
    }
  }

  return undefined;
}

/** Tell whether no host has reported the unit. */
function isMissing({ report }: TrackedUnit) {
  return report === undefined;
}

/** Tell whether the unit may still write unseen, which matters even if the stage needs nothing. */
function isExitUnproven({ report }: TrackedUnit) {
  return report?.process === "unverifiable";
}

/** Tell whether the end of the unit is proven. */
function hasExited({ report }: TrackedUnit) {
  return report?.process === "exited";
}

/** Tell whether the unit ended and its host cannot say what became of the resource. */
function isReleaseUnknown(tracked: TrackedUnit) {
  return hasExited(tracked) && tracked.report?.release === "unknown";
}

/** Tell whether the unit ended without the known outcome that the stage still needs. */
function isOutcomeUnknown(tracked: TrackedUnit) {
  return hasExited(tracked) && tracked.needsOutcome && tracked.report?.outcome === "unknown";
}

/** One reason why an enrolled unit is not accounted for. */
type UnitRule = {
  /** Tell whether the rule blocks the unit. */
  readonly applies: (tracked: TrackedUnit) => boolean;

  /** The cause to report. */
  readonly reason: BlockReason;

  /** The next safe step for this cause. */
  readonly next: NextAction;
};

/** The rules for one unit. Their order matters, because only the first cause is reported. */
const unitRules: readonly UnitRule[] = [
  {
    applies: isMissing,
    reason: "missing",
    next: "reattach",
  },
  {
    applies: isExitUnproven,
    reason: "exit-unproven",
    next: "confirm-exit",
  },
  {
    applies: isReleaseUnknown,
    reason: "release-unknown",
    next: "confirm-release",
  },
  {
    applies: isOutcomeUnknown,
    reason: "outcome-unknown",
    next: "reattach",
  },
];

/** Find the first rule that blocks one unit. */
function findBlockingRule(tracked: TrackedUnit) {
  /** Tell whether one rule blocks this unit. */
  function blocksUnit(rule: UnitRule) {
    return rule.applies(tracked);
  }

  return unitRules.find(blocksUnit);
}

/** Block on the first enrolled unit that is not accounted for. */
function blockOnUncertainUnit(tracked: readonly TrackedUnit[]) {
  for (const candidate of tracked) {
    const rule = findBlockingRule(candidate);

    if (rule !== undefined) {
      return blockOn(keyOf(candidate), rule.reason, rule.next);
    }
  }

  return undefined;
}

/** Find the first cause of uncertainty. Reports that cannot be trusted come before the units. */
function findBlock(tracked: readonly TrackedUnit[], reports: JoinedReports) {
  return (
    blockOnContradiction(reports) ??
    blockOnUnassociated(tracked, reports) ??
    blockOnUncertainUnit(tracked)
  );
}

/** Tell whether the unit can still write, even if its task has already settled. */
function isRunning({ report }: TrackedUnit) {
  return report?.process === "running";
}

/** Tell whether an outcome that the stage still needs has not arrived. */
function awaitsOutcome({ report, needsOutcome }: TrackedUnit) {
  return needsOutcome && report?.outcome === "pending";
}

/** Tell whether the host has begun a release without confirming it. */
function awaitsRelease({ report }: TrackedUnit) {
  return report?.release === "pending";
}

/** Tell whether the attempt has to wait for the unit. */
function isUnfinished(tracked: TrackedUnit) {
  return isRunning(tracked) || awaitsOutcome(tracked) || awaitsRelease(tracked);
}

/** List the units that the attempt has to wait for, in the order of enrollment. */
function unfinishedKeys(tracked: readonly TrackedUnit[]) {
  return tracked.filter(isUnfinished).map(keyOf);
}

/** Tell whether the attempt cannot end yet. Without units nothing started or can be complete. */
function mustWait(tracked: readonly TrackedUnit[], unfinished: readonly string[]) {
  return tracked.length === 0 || unfinished.length > 0;
}

/** Keep the attempt open for the named units. */
function waitFor(keys: readonly string[]): WorkDecision {
  return {
    decision: "wait",
    keys,
  };
}

/** Select the decision that ends an attempt. */
type Advance = Extract<
  WorkDecision,
  {
    /** Only an advance carries a result and a check. */
    readonly decision: "advance";
  }
>;

/** Tell whether an operation failed whose outcome the stage needs. */
function hasNeededFailure({ report, needsOutcome }: TrackedUnit) {
  return needsOutcome && report?.outcome === "failed";
}

/** Tell whether the host cancelled an operation whose outcome the stage needs. */
function hasNeededCancellation({ report, needsOutcome }: TrackedUnit) {
  return needsOutcome && report?.outcome === "cancelled";
}

/** Join the outcomes of all units into the result of the attempt. */
function joinResults(tracked: readonly TrackedUnit[], cancelled: boolean): Advance["result"] {
  // A late success or failure stays in the record, but it must not undo the intent to cancel.
  if (cancelled) {
    return "cancelled";
  }

  if (tracked.some(hasNeededFailure)) {
    return "failed";
  }

  if (tracked.some(hasNeededCancellation)) {
    return "cancelled";
  }

  return "completed";
}

/** Tell whether the stage needs a check from the unit. */
function needsCheck({ unit }: TrackedUnit) {
  return unit.needs === "check";
}

/** Read the verdict of a unit. A missing one proves nothing, so it is inconclusive. */
function verdictOf({ report }: TrackedUnit) {
  return report?.check ?? "inconclusive";
}

/** Collect the verdicts of all units that need a check. */
function neededVerdicts(tracked: readonly TrackedUnit[]) {
  return tracked.filter(needsCheck).map(verdictOf);
}

/** Join the needed verdicts. The worst one counts. */
function joinChecks(tracked: readonly TrackedUnit[]): Advance["check"] {
  const verdicts = neededVerdicts(tracked);

  if (verdicts.length === 0) {
    return "none";
  }

  if (verdicts.includes("failed")) {
    return "failed";
  }

  if (verdicts.includes("inconclusive")) {
    return "inconclusive";
  }

  return "passed";
}

/** End the attempt. Its result and its check stay apart, as a check can fail in a good run. */
function advanceWith(tracked: readonly TrackedUnit[], cancelled: boolean): WorkDecision {
  return {
    decision: "advance",
    result: joinResults(tracked, cancelled),
    check: joinChecks(tracked),
  };
}

/** Decide what a stage attempt may do from everything that is known about its native work. */
export function decideWork(record: WorkRecord): WorkDecision {
  const reports = joinReports(record.observations);

  const tracked = trackUnits(record, reports);

  const block = findBlock(tracked, reports);

  if (block !== undefined) {
    return block;
  }

  const unfinished = unfinishedKeys(tracked);

  if (mustWait(tracked, unfinished)) {
    return waitFor(unfinished);
  }

  return advanceWith(tracked, record.cancelled);
}

/** Describe a stage that has no completion to refer to. */
function stageWithoutReference(
  state: Exclude<ObservationResult["state"], "completed">,
): ObservationResult {
  return {
    state,
  };
}

/** Describe a completed stage with the reference to its completion. */
function completedStage(reference: string): ObservationResult {
  return {
    state: "completed",
    reference,
  };
}

/** Tell whether the joint check lets a stage accept its attempt. */
function isAcceptable(check: Advance["check"]) {
  return check === "passed" || check === "none";
}

/** Translate the end of an attempt into the state of its stage. */
function endedStage({ result, check }: Advance, reference: string) {
  if (result !== "completed") {
    return stageWithoutReference(result);
  }

  // The stage fails although its operations succeeded. The decision still tells the two apart.
  if (!isAcceptable(check)) {
    return stageWithoutReference("failed");
  }

  return completedStage(reference);
}

/** Translate a decision into the state of the stage, in the same way for every host. */
export function stageObservation(decision: WorkDecision, reference: string): ObservationResult {
  switch (decision.decision) {
    case "wait":
      return stageWithoutReference("running");

    case "block":
      return stageWithoutReference("unknown");

    case "advance":
      return endedStage(decision, reference);
  }
}

/** Tell whether the checkout of the attempt may be given to other work. */
export function releasesLease(work: WorkDecision): work is Advance {
  return work.decision === "advance";
}
