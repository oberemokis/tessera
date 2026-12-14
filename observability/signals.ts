import { createHmac, type KeyObject } from "node:crypto";
import { Cause, Exit } from "effect";
import type { Progress } from "../core/guided.ts";

/** Only these fields of a validated launch command participate in correlation. */
export type Identity = {
  readonly projectId: string;
  readonly taskId: string;
  readonly runId: string;
  readonly executionId: string;
};

/** Smallest committed state required for a guided observation. */
export type Position = { readonly progress: Progress };

/** Fixed operation names also bound the metric label set. */
export type Operation = "run" | "start" | "step";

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

/** Use project-scoped pseudonyms; never forward payloads or workspace paths. */
export function correlation(key: KeyObject, id: Identity) {
  function tag(domain: string, ...parts: string[]) {
    const input = JSON.stringify([domain, id.projectId, ...parts]);

    return createHmac("sha256", key).update(input).digest("hex");
  }

  const root = {
    project: tag("project"),
    task: tag("task", id.taskId),
    run: tag("run", id.runId),
    execution: tag("execution", id.runId, id.executionId),
  };

  function step(progress: Progress) {
    const phase = phases.has(progress._tag) ? progress._tag : "unknown";
    if (!("lease" in progress)) return { phase };

    const { identity, generation } = progress.lease;
    const workspace = tag("workspace", identity, generation);
    if (!Number.isSafeInteger(progress.attempt) || progress.attempt < 1)
      return { phase, workspace };

    const attempt = progress.attempt;
    const work = { phase, workspace, attempt };

    return "session" in progress ? { ...work, session: tag("session", progress.session) } : work;
  }

  return { root, step };
}

/** A committed failed run is a failure even though the operation returned a value. */
export function outcome(before: Progress | undefined, exit: Exit.Exit<Position, unknown>) {
  if (Exit.isFailure(exit)) return Cause.hasInterruptsOnly(exit.cause) ? "interrupted" : "failed";

  const next = exit.value.progress;
  if (next._tag === "failed" || next._tag === "cancelled") return next._tag;
  if (before?._tag === "verify" && next._tag === "open" && next.attempt > before.attempt)
    return "retry";

  return "completed";
}

type Metric = {
  operation: Operation;
  outcome: ReturnType<typeof outcome>;
  count: number;
  durationMs: number;
};

/** Cumulative per-scope counters and duration sums, limited to 3 × 5 label pairs. */
export function measurements() {
  const series = new Map<string, Metric>();

  function record(operation: Operation, outcome: Metric["outcome"], durationMs: number) {
    const label = `${operation}:${outcome}`;
    const current = series.get(label) ?? { operation, outcome, count: 0, durationMs: 0 };

    current.count++;
    current.durationMs += durationMs;
    series.set(label, current);
  }

  return { record, snapshot: () => Array.from(series.values(), (value) => ({ ...value })) };
}
