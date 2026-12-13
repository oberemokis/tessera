import { Result } from "effect";
import type { DomainEvent, DomainError } from "./vocabulary.ts";

type Event = typeof DomainEvent.Type;
type Failure = Extract<typeof DomainError.Type, { _tag: "InvalidHistory" }>;
type Terminal = "succeeded" | "failed" | "cancelled";

type Start = Extract<Event, { _tag: "ExecutionStarted" }>;
type Approval = Extract<Event, { _tag: "ApprovalRequested" }>;

type Progress =
  | { status: "running" }
  | { status: "waiting" | "approved"; request: Approval }
  | { status: Terminal };

/** Replay one filtered execution with one attempt and one approval gate.
 * Run sequence gaps may belong to other executions. No dispatch or authorization occurs here.
 */
export function replaySequential(
  history: readonly [Event, ...Event[]],
): Result.Result<Terminal | "running" | "waiting" | "approved", Failure> {
  const [start, ...rest] = history;

  if (start._tag !== "ExecutionStarted") return invalid(start, "transition");

  let previous = start.sequence;
  const seen = new Set([start.eventId]);
  let progress: Progress = { status: "running" };

  for (const event of rest) {
    const reason = checkPosition(start, event, progress, previous, seen);
    if (reason) return invalid(event, reason);

    const next = transition(progress, event);
    if (Result.isFailure(next)) return Result.fail(next.failure);

    progress = next.success;
    previous = event.sequence;
    seen.add(event.eventId);
  }

  return Result.succeed(progress.status);
}

function checkPosition(
  start: Start,
  event: Event,
  progress: Progress,
  previous: number,
  seen: ReadonlySet<Event["eventId"]>,
): Failure["reason"] | undefined {
  if (event.runId !== start.runId || event.executionId !== start.executionId) return "identity";

  if (
    progress.status !== "running" &&
    progress.status !== "waiting" &&
    progress.status !== "approved"
  )
    return "terminal";

  if (event.sequence <= previous || seen.has(event.eventId)) return "order";

  if (
    "attemptId" in event &&
    (event.attemptId !== start.attemptId ||
      event.operationId !== start.operationId ||
      event.stageId !== start.stageId)
  )
    return "identity";

  return undefined;
}

function transition(progress: Progress, event: Event): Result.Result<Progress, Failure> {
  switch (event._tag) {
    case "ExecutionStarted":
      return invalid(event, "transition");

    case "ApprovalRequested":
      if (progress.status !== "running") return invalid(event, "approval");

      return Result.succeed({ status: "waiting", request: event });

    case "ApprovalGranted":
      if (progress.status !== "waiting" || progress.request.approvalId !== event.approvalId)
        return invalid(event, "approval");

      return Result.succeed({ status: "approved", request: progress.request });

    case "ExecutionSucceeded":
      if (
        progress.status !== "approved" ||
        progress.request.approvalId !== event.approvalId ||
        progress.request.candidate !== event.candidate
      )
        return invalid(event, "approval");

      return Result.succeed({ status: "succeeded" });

    case "ExecutionFailed":
      return Result.succeed({ status: "failed" });

    case "ExecutionCancelled":
      return Result.succeed({ status: "cancelled" });
  }
}

function invalid(event: Event, reason: Failure["reason"]) {
  const { schemaVersion, runId, executionId, eventId } = event;

  return Result.fail<Failure>({
    _tag: "InvalidHistory",
    schemaVersion,
    runId,
    executionId,
    eventId,
    reason,
  });
}
