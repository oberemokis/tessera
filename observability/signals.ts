import { createHmac, type KeyObject } from "node:crypto";
import { Cause, Exit } from "effect";
import type { Progress } from "../core/guided.ts";

/** Only these fields of a validated launch command participate in correlation. */
export type Identity = {
  /** Supply the project identifier that scopes all correlation tags. */
  readonly projectId: string;

  /** Supply the task identifier for project-scoped task correlation. */
  readonly taskId: string;

  /** Supply the run identifier for both run and execution correlation. */
  readonly runId: string;

  /** Supply the execution identifier that distinguishes executions within the run. */
  readonly executionId: string;
};

/** Smallest committed state required for a guided observation. */
export type Position = {
  /** Supply the run's committed progress for observation. */
  readonly progress: Progress;
};

/** Fixed operation names also bound the metric label set. */
export type Operation =
  /** Group measurements for the entire guided run. */
  | "run"
  /** Group measurements for launching a guided run. */
  | "start"
  /** Group measurements for an individual guided step. */
  | "step";

const phases = new Set<Progress["_tag"]>([
  "waiting",
  "ready",
  "paused",
  "allocating",
  "open",
  "locate",
  "send",
  "observe",
  "interrupt",
  "cancelling",
  "draining",
  "capture",
  "verify",
  "checking",
  "succeeded",
  "failed",
  "cancelled",
]);

/**
 * Limit the published phase to the labels this version knows.
 * @param phase Phase tag recorded in the committed progress.
 * @returns The same tag if it is listed, otherwise "unknown".
 */
function reportablePhase(phase: Progress["_tag"]) {
  // Stored progress may carry a tag from a newer version. Never forward text this list omits.
  return phases.has(phase) ? phase : "unknown";
}

/**
 * Distinguish leased work from phases before allocation and terminal phases.
 * @param progress Committed progress to inspect.
 * @returns True only when progress holds a lease for ongoing work.
 */
function hasActiveLease(progress: Progress) {
  // A terminal phase may carry a lease under `retire`, where it only awaits retirement.
  return "lease" in progress;
}

/**
 * Accept only an attempt number that diagnostics may publish.
 * @param attempt Attempt recorded in the committed progress.
 * @returns True for a safe integer of at least one.
 */
function isReportableAttempt(attempt: number) {
  return Number.isSafeInteger(attempt) && attempt >= 1;
}

/**
 * Build project-scoped pseudonyms without forwarding payloads or workspace paths.
 * @param key Secret HMAC key for this telemetry scope.
 * @param id Project and execution identifiers to correlate.
 * @returns Root pseudonyms and a step projection for the current execution.
 */
export function correlation(key: KeyObject, id: Identity) {
  /**
   * Keep unrelated domains and projects in separate HMAC namespaces.
   * @param domain Kind of identifier being pseudonymized.
   * @param parts Ordered identity components within the project.
   * @returns Lowercase SHA-256 HMAC in hexadecimal.
   */
  function tag(domain: string, ...parts: string[]) {
    // JSON keeps component boundaries, so different identifiers cannot form the same input.
    const input = JSON.stringify([domain, id.projectId, ...parts]);

    return createHmac("sha256", key).update(input).digest("hex");
  }

  const root = {
    project: tag("project"),
    task: tag("task", id.taskId),
    run: tag("run", id.runId),
    execution: tag("execution", id.runId, id.executionId),
  };

  /** Report only the bounded phase label when progress has no active lease. */
  function phaseOnly(phase: string) {
    return {
      phase,
    };
  }

  /** Retain the workspace pseudonym without publishing an invalid attempt. */
  function leasedPhase(phase: string, workspace: string) {
    return {
      phase,
      workspace,
    };
  }

  /** Attribute the phase to the validated attempt inside its workspace. */
  function attemptedPhase(phase: string, workspace: string, attempt: number) {
    return {
      phase,
      workspace,
      attempt,
    };
  }

  /** Associate an attempt with a pseudonymous session, never its raw identifier. */
  function sessionPhase(work: ReturnType<typeof attemptedPhase>, session: string) {
    return {
      ...work,
      session,
    };
  }

  /** Preserve the fields available at each stage of progress. */
  type StepTags =
    /** No lease is active, either before allocation or in a terminal phase. */
    | ReturnType<typeof phaseOnly>
    /** The active lease has no reportable attempt. */
    | ReturnType<typeof leasedPhase>
    /** The attempt has not recorded a session yet. */
    | ReturnType<typeof attemptedPhase>
    /** A session is bound to the current attempt. */
    | ReturnType<typeof sessionPhase>;

  /** Publish a known phase or unknown, plus the workspace, attempt and session tags it allows. */
  function step(progress: Progress): StepTags {
    const phase = reportablePhase(progress._tag);

    if (!hasActiveLease(progress)) {
      return phaseOnly(phase);
    }

    const { identity, generation } = progress.lease;

    const workspace = tag("workspace", identity, generation);

    if (!isReportableAttempt(progress.attempt)) {
      return leasedPhase(phase, workspace);
    }

    const work = attemptedPhase(phase, workspace, progress.attempt);

    return "session" in progress ? sessionPhase(work, tag("session", progress.session)) : work;
  }

  return {
    root,
    step,
  };
}

/**
 * A committed failed run is a failure even though the operation returned a value.
 * @param before Progress committed before the operation, if any.
 * @param exit Exit of the operation, with the observed progress on success.
 * @returns "interrupted" only when interruption is the sole cause, "failed" for any other failed
 * exit, "failed" or "cancelled" for a run committed as such, "retry" for a higher attempt opened
 * after verification, otherwise "completed".
 */
export function outcome(
  before:
    /** Supply prior progress to identify retries after verification. */
    | Progress
    /** Indicate no previous progress, preventing classification as a retry. */
    | undefined,
  exit: Exit.Exit<Position, unknown>,
) {
  if (Exit.isFailure(exit)) {
    return Cause.hasInterruptsOnly(exit.cause) ? "interrupted" : "failed";
  }

  const next = exit.value.progress;

  /** The run ended in failure or cancellation. */
  function isFailedOrCancelled(tag: Progress["_tag"]) {
    return tag === "failed" || tag === "cancelled";
  }

  if (isFailedOrCancelled(next._tag)) {
    return next._tag;
  }

  /** Progress moves from verification to open with a strictly higher attempt number. */
  function opensHigherAttemptAfterVerification() {
    return before?._tag === "verify" && next._tag === "open" && next.attempt > before.attempt;
  }

  if (opensHigherAttemptAfterVerification()) {
    return "retry";
  }

  return "completed";
}

/** Receive cumulative counts and elapsed milliseconds for one operation and outcome pair. */
type Metric = {
  /** Receive the operation that groups these measurements: run, start, or step. */
  operation: Operation;

  /** Receive the recorded outcome: completion, failure, cancellation, retry, or interruption. */
  outcome: ReturnType<typeof outcome>;

  /** Receive the cumulative observation count for this operation and outcome. */
  count: number;

  /** Receive total elapsed milliseconds for this operation and outcome. */
  durationMs: number;
};

/** Cumulative per-scope counters and duration sums, limited to 3 × 5 label pairs. */
export function measurements() {
  const series = new Map<string, Metric>();

  /** Start the series for an operation and outcome that has no observations yet. */
  function emptyMetric(operation: Operation, outcome: Metric["outcome"]): Metric {
    return {
      operation,
      outcome,
      count: 0,
      durationMs: 0,
    };
  }

  /** Count one observation and accumulate milliseconds for its operation and outcome. */
  function record(operation: Operation, outcome: Metric["outcome"], durationMs: number) {
    const label = `${operation}:${outcome}`;

    const current = series.get(label) ?? emptyMetric(operation, outcome);

    current.count++;

    current.durationMs += durationMs;

    series.set(label, current);
  }

  /** Copy one metric so snapshot changes cannot affect accumulated measurements. */
  function copyMetric(value: Metric) {
    return {
      ...value,
    };
  }

  /** Take a snapshot without exposing the live counters. */
  function snapshot() {
    return Array.from(series.values(), copyMetric);
  }

  return {
    record,
    snapshot,
  };
}
