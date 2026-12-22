import { Schema as S } from "effect";
import { projectHarness } from "./composition.ts";
import type { Attempt, HarnessRun, Pending, Progress, Verdict } from "./harness.ts";
import { OperationId } from "./vocabulary.ts";

/** The caller requests a harness action or reports an attempt milestone. */
export type Move =
  /** The caller requests scheduling or cancellation, or reports progress without additional data. */
  | {
      /** The caller selects scheduling, cancellation, opening, submission, interruption, or draining. */
      type:
        /** The caller requests reservation of the next attempt, if available. */
        | "tick"
        /** The caller requests cancellation or renews an interrupt during cancellation. */
        | "cancel"
        /** The caller reports that opening has begun so session lookup can start. */
        | "opening"
        /** The caller reports submission so the attempt can enter observation. */
        | "submitted"
        /** The caller reports that interruption has begun, advancing the attempt into cancellation. */
        | "interrupting"
        /** The caller reports that a cancelling attempt has begun draining. */
        | "draining";
    }
  /** The caller reports session attachment and supplies the session identifier. */
  | {
      /** The caller signals that session attachment has completed. */
      type: "attached";
      /** The caller identifies the session assigned to the pending attempt. */
      session: string;
    }
  /** The caller reports completion with or without an observation or verdict. */
  | {
      /** The caller requests completion of the pending attempt. */
      type: "finish";
      /** The caller supplies observation text or indicates no observation. */
      observation:
        /** The caller provides observation text to record at completion. */
        | string
        /** The caller indicates that no observation accompanies completion. */
        | null;
      /** The caller supplies a verdict or indicates none. */
      verdict:
        /** The caller supplies a verdict that the harness discards after a stop. */
        | Verdict
        /** The caller reports completion without a verdict. */
        | null;
    };

/** Replace the last attempt while preserving earlier attempts and other progress. */
function replace(progress: Progress, attempt: Attempt): Progress {
  return {
    ...progress,
    attempts: [...progress.attempts.slice(0, -1), attempt],
  };
}

/** Complete the attempt, retaining its observation but discarding any verdict after a stop. */
function finish(
  progress: Progress,
  work: Pending,
  observation:
    /** The caller supplies observation text to retain even after a stop. */
    | string
    /** The caller supplies no observation for the completed attempt. */
    | null,
  verdict:
    /** The caller supplies a verdict to retain only if the run has not stopped. */
    | Verdict
    /** The caller requests completion without recording a verdict. */
    | null,
): Progress {
  return replace(progress, {
    ...work,
    _tag: "done",
    session: "session" in work ? work.session : null,
    observation,
    verdict: progress.stop ? null : verdict,
    stopped: progress.stop,
  });
}

/** An attempt whose runtime session has already been identified. */
type Assigned = Extract<
  Pending,
  {
    /** Remote handle committed before submission. */
    session: string;
  }
>;

/** Preserve the submitted session for the operator's next interrupt. */
function interrupt(work: Assigned): Pending {
  return {
    ...work,
    _tag: "interrupt",
  };
}

/** An unacknowledged session creation must resume with lookup. */
function locate(work: Pending): Pending {
  return {
    ...work,
    _tag: "locate",
  };
}

/** The report that a runtime session now belongs to the pending attempt. */
type Attachment = Extract<
  Move,
  {
    /** Select the only move that carries a session. */
    type: "attached";
  }
>;

/** Only an attached session can enter the dispatch queue. */
function send(work: Pending, move: Attachment): Pending {
  // If a synthetic feedback getter throws during this copy, move.session must remain unread.
  return {
    ...work,
    _tag: "send",
    session: move.session,
  };
}

/** Observe the committed submission without dispatching it again. */
function observe(work: Assigned): Pending {
  return {
    ...work,
    _tag: "observe",
  };
}

/** Persist the interrupt fence before asking the runtime to stop. */
function cancelling(work: Assigned): Pending {
  return {
    ...work,
    _tag: "cancelling",
  };
}

/** Reconcile an acknowledged interrupt until the runtime becomes idle. */
function draining(work: Assigned): Pending {
  return {
    ...work,
    _tag: "draining",
  };
}

/** A session may already exist, so its lookup must finish before the attempt can end. */
type UnresolvedLookup = Extract<
  Pending,
  {
    /** Select work whose session is still being looked up. */
    _tag: "locate";
  }
>;

/** Without work, or while a session lookup is unresolved, only the stop itself can be recorded. */
function waitsForLookup(
  work:
    /** The attempt that is pending when the stop arrives. */
    | Pending
    /** No attempt is pending. */
    | undefined,
): work is UnresolvedLookup | undefined {
  return !work || work._tag === "locate";
}

/** Record the stop reason; preserve pending lookup, interrupt observation, or finish other work. */
function stop(
  progress: Progress,
  work:
    /** The caller supplies the pending attempt affected by the stop. */
    | Pending
    /** The caller indicates that no attempt is pending. */
    | undefined,
  reason:
    /** The caller attributes the stop to a cancellation request. */
    | "cancelled"
    /** The caller attributes the stop to the run reaching its deadline. */
    | "timeout",
) {
  const stopped = {
    ...progress,
    stop: reason,
  };

  if (waitsForLookup(work)) {
    return stopped;
  }

  if (work._tag === "observe") {
    return replace(stopped, interrupt(work));
  }

  return finish(stopped, work, null, null);
}

/** Pending work starts with a single reserved operation, before any session exists. */
type Reservation = Pick<
  Pending,
  /** Identify the runnable stage. */
  | "stageId"
  /** Keep one operation identity for the lifetime of this attempt. */
  | "operationId"
  /** Count attempts from one, independently for each stage. */
  | "number"
  /** Include the checked dependency output when the stage requires one. */
  | "input"
  /** Carry the prior attempt's correction request into a retry. */
  | "feedback"
>;

/** Queue the newly reserved agent operation for opening a session. */
function openAgent(reservation: Reservation): Pending {
  return {
    _tag: "open",
    ...reservation,
  };
}

/** A local rule check needs no agent session. */
function checkRule(reservation: Reservation): Pending {
  return {
    _tag: "check",
    ...reservation,
  };
}

/** Append the next attempt or throw if its operation identifier fails validation. */
function reserve(run: HarnessRun, next: NonNullable<ReturnType<typeof projectHarness>["next"]>) {
  const { stage, input, number, feedback } = next;
  const { progress, ticket } = run;

  const operationId = S.decodeUnknownSync(OperationId)(`OP-${ticket.digest}-${stage.id}-${number}`);

  const reservation = {
    stageId: stage.id,
    operationId,
    number,
    input,
    feedback,
  };

  const attempt = stage._tag === "agent" ? openAgent(reservation) : checkRule(reservation);

  return {
    ...progress,
    attempts: [...progress.attempts, attempt],
  };
}

/** Record the discovered session even when a stop arrived during lookup. */
function attachSession(progress: Progress, work: Pending, move: Attachment) {
  // Only work awaiting a session may accept an attachment.
  if (work._tag !== "locate") {
    return undefined;
  }

  const assigned = send(work, move);

  return progress.stop ? finish(progress, assigned, null, null) : replace(progress, assigned);
}

/** Refuse a completion before the runtime could have received the work. */
function awaitsSubmission(work: Pending) {
  return work._tag === "open" || work._tag === "locate" || work._tag === "send";
}

/** Apply a move to pending work or return undefined for incompatible moves. */
function transition(
  progress: Progress,
  work: Pending,
  move: Move,
):
  /** The caller receives progress reflecting the pending attempt's new state. */
  | Progress
  /** The caller receives no update when the move conflicts with the attempt's state. */
  | undefined {
  switch (move.type) {
    case "opening":
      return work._tag === "open" ? replace(progress, locate(work)) : undefined;
    case "attached":
      return attachSession(progress, work, move);
    case "submitted":
      return work._tag === "send" ? replace(progress, observe(work)) : undefined;
    case "interrupting":
      return work._tag === "interrupt" ? replace(progress, cancelling(work)) : undefined;
    case "draining":
      return work._tag === "cancelling" ? replace(progress, draining(work)) : undefined;
    case "finish":
      if (awaitsSubmission(work)) {
        return undefined;
      }

      return finish(progress, work, move.observation, move.verdict);
  }

  return undefined;
}

/** Apply the deadline at the commit fence, including after a slow probe or evaluation. */
export function moveHarness(
  run: HarnessRun,
  move: Move,
  now: number,
):
  /** The caller receives harness progress, which may remain unchanged. */
  | Progress
  /** The caller receives no progress when a move lacks compatible pending work. */
  | undefined {
  const { progress } = run;

  const { pending, next } = projectHarness(run);

  /** The run has neither a pending attempt nor a next attempt. */
  function lacksPendingAndNextWork() {
    return !pending && !next;
  }

  if (lacksPendingAndNextWork()) {
    return progress;
  }

  /** The run has reached or passed its deadline without a recorded stop. */
  function hasReachedDeadlineWithoutStop() {
    return !progress.stop && now >= run.deadline;
  }

  if (hasReachedDeadlineWithoutStop()) {
    return stop(progress, pending, "timeout");
  }

  if (move.type === "cancel") {
    if (!progress.stop) {
      return stop(progress, pending, "cancelled");
    }

    // A fresh operator decision is required to re-arm a lost interrupt.
    if (pending?._tag === "cancelling") {
      return replace(progress, interrupt(pending));
    }

    return progress;
  }

  if (move.type === "tick") {
    return next ? reserve(run, next) : progress;
  }

  return pending ? transition(progress, pending, move) : undefined;
}
