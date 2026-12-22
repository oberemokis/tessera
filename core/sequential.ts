import { Result } from "effect";
import type { DomainEvent, DomainError } from "./vocabulary.ts";

/** Supply an execution start, approval request, approval grant, success, failure, or cancellation event. */
type Event = typeof DomainEvent.Type;

/** An invalid history error identifies the offending event, execution, run, and reason. */
type Failure = Extract<
  typeof DomainError.Type,
  {
    /** The error tag distinguishes invalid history from other domain errors. */
    _tag: "InvalidHistory";
  }
>;

/** An execution ends in success, failure, or cancellation. */
type Terminal =
  /** The execution completed successfully for the approved candidate. */
  | "succeeded"
  /** The execution ended with a reported failure. */
  | "failed"
  /** Cancellation ended the execution without success or failure. */
  | "cancelled";

/** The opening event establishes the run, execution, stage, attempt, and operation identities. */
type Start = Extract<
  Event,
  {
    /** The event tag marks the start of execution. */
    _tag: "ExecutionStarted";
  }
>;

/** Supply the event requesting approval for a specific candidate and action. */
type Approval = Extract<
  Event,
  {
    /** The event tag distinguishes an approval request from a grant. */
    _tag: "ApprovalRequested";
  }
>;

/** An execution runs, awaits approval, holds approval, or reaches a final outcome. */
type Progress =
  /** The running state carries no approval request. */
  | {
      /** The execution has started but has not yet requested approval. */
      status: "running";
    }
  /** Waiting and approved executions retain the original approval request. */
  | {
      /** The status distinguishes a pending request from a granted one. */
      status:
        /** The execution awaits a grant for its pending request. */
        | "waiting"
        /** The execution has received approval for the requested candidate. */
        | "approved";
      /** The original request supplies the approval identifier and candidate for later comparisons. */
      request: Approval;
    }
  /** Terminal progress retains only the execution's final status. */
  | {
      /** The final status reports success, failure, or cancellation. */
      status: Terminal;
    };

/** Start replay with no outstanding approval. */
function running(): Progress {
  return {
    status: "running",
  };
}

/** Remember the exact request whose grant can unblock this execution. */
function waiting(request: Approval): Progress {
  return {
    status: "waiting",
    request,
  };
}

/** Keep the authorized candidate available for the success check. */
function approved(request: Approval): Progress {
  return {
    status: "approved",
    request,
  };
}

/** Seal a successful execution after validating its candidate. */
function succeeded(): Progress {
  return {
    status: "succeeded",
  };
}

/** Seal a failed execution even if its approval never arrived. */
function failed(): Progress {
  return {
    status: "failed",
  };
}

/** Cancellation closes the execution regardless of its previous state. */
function cancelled(): Progress {
  return {
    status: "cancelled",
  };
}

/** Replay one filtered execution with one attempt and one approval gate.
 * Run sequence gaps may belong to other executions. No dispatch or authorization occurs here.
 */
export function replaySequential(history: readonly [Event, ...Event[]]): Result.Result<
  /** Replay returns the execution's final outcome: success, failure, or cancellation. */
  | Terminal
  /** Replay reports an active execution with no approval request. */
  | "running"
  /** Replay reports an approval request still awaiting a matching grant. */
  | "waiting"
  /** Replay reports approval while the execution still awaits a final outcome. */
  | "approved",
  Failure
> {
  const [start, ...rest] = history;

  if (start._tag !== "ExecutionStarted") {
    return invalid(start, "transition");
  }

  let previous = start.sequence;

  const seen = new Set([start.eventId]);

  let progress: Progress = running();

  for (const event of rest) {
    const reason = checkPosition(start, event, progress, previous, seen);
    if (reason) {
      return invalid(event, reason);
    }

    const next = transition(progress, event);
    if (Result.isFailure(next)) {
      return Result.fail(next.failure);
    }

    progress = next.success;

    previous = event.sequence;

    seen.add(event.eventId);
  }

  return Result.succeed(progress.status);
}

/** Return the first identity, terminal state, or ordering violation, if any. */
function checkPosition(
  start: Start,
  event: Event,
  progress: Progress,
  previous: number,
  seen: ReadonlySet<Event["eventId"]>,
):
  /** A rejection reason identifies mismatched identities, events after termination, or ordering violations. */
  | Failure["reason"]
  /** The event passes position checks but still requires transition validation. */
  | undefined {
  /** The event's run or execution ID differs from the opening event's. */
  function hasDifferentRunOrExecution() {
    return event.runId !== start.runId || event.executionId !== start.executionId;
  }

  if (hasDifferentRunOrExecution()) {
    return "identity";
  }

  /** The execution has already ended in success, failure, or cancellation. */
  function followsTerminalOutcome() {
    return (
      progress.status !== "running" &&
      progress.status !== "waiting" &&
      progress.status !== "approved"
    );
  }

  if (followsTerminalOutcome()) {
    return "terminal";
  }

  /** The sequence does not increase, or the event reuses a previous ID. */
  function breaksOrderOrRepeatsId() {
    return event.sequence <= previous || seen.has(event.eventId);
  }

  if (breaksOrderOrRepeatsId()) {
    return "order";
  }

  /** The event includes an attempt ID but mismatches the original attempt, operation, or stage. */
  function hasMismatchedWorkIdentity() {
    return (
      "attemptId" in event &&
      (event.attemptId !== start.attemptId ||
        event.operationId !== start.operationId ||
        event.stageId !== start.stageId)
    );
  }

  if (hasMismatchedWorkIdentity()) {
    return "identity";
  }

  return undefined;
}

/** Only a running execution can open a new approval request. */
function requestApproval(progress: Progress, event: Approval) {
  if (progress.status !== "running") {
    return invalid(event, "approval");
  }

  return Result.succeed(waiting(event));
}

/** Accept a grant only for the pending request, retaining its original candidate. */
function grantApproval(
  progress: Progress,
  event: Extract<
    Event,
    {
      /** A grant names the pending request it authorizes. */
      _tag: "ApprovalGranted";
    }
  >,
) {
  if (progress.status !== "waiting") {
    return invalid(event, "approval");
  }

  if (progress.request.approvalId !== event.approvalId) {
    return invalid(event, "approval");
  }

  return Result.succeed(approved(progress.request));
}

/** Reject success if either the approval or the approved candidate changed. */
function completeExecution(
  progress: Progress,
  event: Extract<
    Event,
    {
      /** A completion receipt names both the grant and the candidate. */
      _tag: "ExecutionSucceeded";
    }
  >,
) {
  if (progress.status !== "approved") {
    return invalid(event, "approval");
  }

  if (progress.request.approvalId !== event.approvalId) {
    return invalid(event, "approval");
  }

  if (progress.request.candidate !== event.candidate) {
    return invalid(event, "approval");
  }

  return Result.succeed(succeeded());
}

/** Apply one event, rejecting repeated starts, invalid approvals, or success without matching approval. */
function transition(progress: Progress, event: Event): Result.Result<Progress, Failure> {
  switch (event._tag) {
    case "ExecutionStarted":
      return invalid(event, "transition");

    case "ApprovalRequested":
      return requestApproval(progress, event);

    case "ApprovalGranted":
      return grantApproval(progress, event);

    case "ExecutionSucceeded":
      return completeExecution(progress, event);

    case "ExecutionFailed":
      return Result.succeed(failed());

    case "ExecutionCancelled":
      return Result.succeed(cancelled());
  }
}

/** Return an invalid history failure identifying the run, execution, event, schema version, and reason. */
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
