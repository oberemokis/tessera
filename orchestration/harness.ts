import { Effect, Option, Schema as S } from "effect";
import {
  agentGrants,
  HarnessBlocked,
  Verdict,
  type Evaluation,
  type HarnessRun,
  type HarnessTicket,
  type Pending,
} from "../core/harness.ts";
import type { Move } from "../core/harness-moves.ts";
import { Cancellation, Dispatch, Reconciliation, Sessions, Target } from "../runtime/runtime.ts";
import { negotiate } from "../runtime/negotiation.ts";

const uncertain = new HarnessBlocked({ reason: "Uncertain" });
const invalid = new HarnessBlocked({ reason: "Invalid" });
const decodeVerdict = S.decodeUnknownOption(Verdict, { onExcessProperty: "error" });

type Save = (move: Move, after?: HarnessTicket) => Effect.Effect<HarnessRun, HarnessBlocked>;
type Evaluate = (evaluation: Evaluation) => unknown;
type Assigned = Extract<Pending, { session: string }>;

/** Every attempt has a distinct operation; replay uses the original binding. */
export function harnessTarget(run: HarnessRun, attempt: Pending, workspace: string) {
  const { projectId, runId, executionId, digest } = run.ticket;
  const { operationId, stageId } = attempt;

  return S.decodeUnknownEffect(Target)({
    projectId,
    runId,
    executionId,
    stageId,
    operationId,
    attemptId: `ATTEMPT-${operationId}`,
    snapshot: digest,
    workspace,
  });
}

function decision(evaluate: Evaluate, input: Evaluation): Move {
  const verdict = Option.getOrNull(decodeVerdict(evaluate(input)));

  return { type: "finish", observation: input.observation, verdict };
}

const attach = Effect.fn(function* (target: Target, work: Pending, save: Save) {
  const sessions = yield* Sessions;

  if (work._tag === "open") {
    const run = yield* save({ type: "opening" });
    if (run.progress.attempts.at(-1)?._tag !== "locate") return run;

    // Leave the handle in the runtime store. Recovery must locate it, never create it again.
    yield* sessions.create(target);

    return run;
  }

  const session = yield* sessions.locate(target);
  if (!session) return yield* uncertain;

  return yield* save({ type: "attached", session });
});

const settle = Effect.fn(function* (
  target: Target,
  work: Assigned,
  input: Evaluation,
  save: Save,
  evaluate: Evaluate,
) {
  const handle = { target, session: work.session };
  const resolver = yield* Reconciliation;
  const result = yield* resolver.reconcile(handle);

  if (result.state === "unknown" || result.state === "absent") return yield* uncertain;
  if (result.state === "running") {
    if (work._tag === "cancelling") return yield* uncertain;
    if (work._tag !== "interrupt") return undefined;

    const pending = yield* save({ type: "interrupting" });
    const cancellation = yield* Cancellation;

    yield* cancellation.cancel(handle);

    return yield* save({ type: "draining" }, pending.ticket);
  }

  const observation = result.state === "completed" ? result.reference : null;
  if (work._tag !== "observe" || !observation)
    return yield* save({ type: "finish", observation, verdict: null });

  return yield* save(decision(evaluate, { ...input, observation }));
});

function required(work: Pending, stopping: boolean) {
  if (!stopping) return agentGrants;
  if (work._tag === "locate") return ["loadSession"];
  if (work._tag === "interrupt") return ["observe", "requestCancellation"];

  return ["observe"];
}

/** Deterministic work needs neither a runtime session nor an agent service. */
export const evaluateCheck = Effect.fn(function* (
  run: HarnessRun,
  attempt: Extract<Pending, { _tag: "check" }>,
  evaluate: Evaluate,
) {
  const { objective, stages } = run.plan;
  const stage = stages.find((item) => item.id === attempt.stageId);
  if (stage?._tag !== "check") return yield* invalid;

  return decision(evaluate, { objective, stage, attempt, observation: null });
});

const authorizeAgent = Effect.fn(function* (
  run: HarnessRun,
  work: Pending,
  workspace: string,
  grants: Evaluation["stage"]["grants"],
) {
  const target = yield* harnessTarget(run, work, workspace);
  const request = {
    target,
    required: required(work, run.progress.stop !== null),
    permitted: grants,
    optional: [],
    hard: {},
  };
  const offer = yield* negotiate(request, work._tag === "open" ? "entry" : "resume");
  if (!offer.ready) return yield* new HarnessBlocked({ reason: "Denied" });

  return offer;
});

/** Coordinate one durable intent. Submission and acknowledgement advance different cursors. */
export const advanceAgent = Effect.fn(function* (
  run: HarnessRun,
  work: Exclude<Pending, { _tag: "check" }>,
  workspace: string,
  save: Save,
  evaluate: Evaluate,
) {
  const { objective, stages } = run.plan;
  const stage = stages.find((item) => item.id === work.stageId);
  if (stage?._tag !== "agent") return yield* invalid;

  const input = { objective, stage, attempt: work, observation: null };

  const { target, hard, enabled } = yield* authorizeAgent(run, work, workspace, stage.grants);

  switch (work._tag) {
    case "open":
    case "locate":
      return yield* attach(target, work, save);
    case "send": {
      const dispatch = yield* Dispatch;
      const payload = JSON.stringify({
        objective,
        instructions: stage.instructions,
        input: work.input,
        feedback: work.feedback,
      });

      yield* dispatch.submit({
        target,
        session: work.session,
        payload,
        hard,
        enabled,
      });

      return undefined;
    }
    default:
      return yield* settle(target, work, input, save, evaluate);
  }
});
