import { Schema as S } from "effect";
import { projectHarness } from "./composition.ts";
import type { Attempt, HarnessRun, Pending, Progress, Verdict } from "./harness.ts";
import { OperationId } from "./vocabulary.ts";

export type Move =
  | { type: "tick" | "cancel" | "opening" | "submitted" | "interrupting" | "draining" }
  | { type: "attached"; session: string }
  | { type: "finish"; observation: string | null; verdict: Verdict | null };

function replace(progress: Progress, attempt: Attempt): Progress {
  return { ...progress, attempts: [...progress.attempts.slice(0, -1), attempt] };
}

function finish(
  progress: Progress,
  work: Pending,
  observation: string | null,
  verdict: Verdict | null,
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

function stop(progress: Progress, work: Pending | undefined, reason: "cancelled" | "timeout") {
  const stopped = { ...progress, stop: reason };
  if (!work || work._tag === "locate") return stopped;

  if (work._tag === "observe") return replace(stopped, { ...work, _tag: "interrupt" });

  return finish(stopped, work, null, null);
}

function reserve(run: HarnessRun, next: NonNullable<ReturnType<typeof projectHarness>["next"]>) {
  const { stage, input, number, feedback } = next;
  const { progress, ticket } = run;
  const operationId = S.decodeUnknownSync(OperationId)(`OP-${ticket.digest}-${stage.id}-${number}`);
  const attempt: Pending = {
    _tag: stage._tag === "agent" ? "open" : "check",
    stageId: stage.id,
    operationId,
    number,
    input,
    feedback,
  };

  return { ...progress, attempts: [...progress.attempts, attempt] };
}

/** Apply a move to pending work, or return undefined if its current phase does not accept it. */
function transition(progress: Progress, work: Pending, move: Move): Progress | undefined {
  switch (move.type) {
    case "opening":
      if (work._tag === "open") return replace(progress, { ...work, _tag: "locate" });
      break;
    case "attached": {
      // Only work awaiting a session may accept an attachment.
      if (work._tag !== "locate") break;

      // If a synthetic feedback getter throws during this copy, move.session must remain unread.
      const assigned = { ...work, _tag: "send", session: move.session } as const;

      return progress.stop ? finish(progress, assigned, null, null) : replace(progress, assigned);
    }
    case "submitted":
      if (work._tag === "send") return replace(progress, { ...work, _tag: "observe" });
      break;
    case "interrupting":
      if (work._tag === "interrupt") return replace(progress, { ...work, _tag: "cancelling" });
      break;
    case "draining":
      if (work._tag === "cancelling") return replace(progress, { ...work, _tag: "draining" });
      break;
    case "finish":
      if (work._tag === "open" || work._tag === "locate" || work._tag === "send") break;

      return finish(progress, work, move.observation, move.verdict);
  }

  return undefined;
}

/** Apply the deadline at the commit fence, including after a slow probe or evaluation. */
export function moveHarness(run: HarnessRun, move: Move, now: number): Progress | undefined {
  const { progress } = run;
  const { pending, next } = projectHarness(run);
  if (!pending && !next) return progress;

  if (!progress.stop && now >= run.deadline) return stop(progress, pending, "timeout");

  if (move.type === "cancel") {
    if (!progress.stop) return stop(progress, pending, "cancelled");

    // A fresh operator decision is required to re-arm a lost interrupt.
    if (pending?._tag === "cancelling") return replace(progress, { ...pending, _tag: "interrupt" });

    return progress;
  }

  if (move.type === "tick") return next ? reserve(run, next) : progress;

  return pending ? transition(progress, pending, move) : undefined;
}
