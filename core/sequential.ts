import { Result } from "effect";
import type { DomainEvent, DomainError } from "./vocabulary.ts";

type Event = typeof DomainEvent.Type;
type Failure = Extract<typeof DomainError.Type, { _tag: "InvalidHistory" }>;
type Terminal = "succeeded" | "failed" | "cancelled";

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
  let pending: Extract<Event, { _tag: "ApprovalRequested" }> | undefined;
  let approved = false;
  let terminal: Terminal | undefined;
  for (const event of rest) {
    if (event.runId !== start.runId || event.executionId !== start.executionId)
      return invalid(event, "identity");
    if (terminal) return invalid(event, "terminal");
    if (event.sequence <= previous || seen.has(event.eventId)) return invalid(event, "order");
    previous = event.sequence;
    seen.add(event.eventId);
    if (
      "attemptId" in event &&
      (event.attemptId !== start.attemptId ||
        event.operationId !== start.operationId ||
        event.stageId !== start.stageId)
    )
      return invalid(event, "identity");
    switch (event._tag) {
      case "ExecutionStarted":
        return invalid(event, "transition");
      case "ApprovalRequested":
        if (pending) return invalid(event, "approval");
        pending = event;
        break;
      case "ApprovalGranted":
        if (approved || event.approvalId !== pending?.approvalId) return invalid(event, "approval");
        approved = true;
        break;
      case "ExecutionSucceeded":
        if (
          !approved ||
          !pending ||
          pending.approvalId !== event.approvalId ||
          pending.candidate !== event.candidate
        )
          return invalid(event, "approval");
        terminal = "succeeded";
        break;
      case "ExecutionFailed":
        terminal = "failed";
        break;
      case "ExecutionCancelled":
        terminal = "cancelled";
        break;
    }
  }
  if (terminal) return Result.succeed(terminal);
  if (approved) return Result.succeed("approved");
  return Result.succeed(pending ? "waiting" : "running");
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
