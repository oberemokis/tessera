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

const uncertain = new HarnessBlocked({
  reason: "Uncertain",
});

const invalid = new HarnessBlocked({
  reason: "Invalid",
});

/** Treat malformed stage verdicts as unavailable rather than trusting partial results. */
const decodeVerdict = S.decodeUnknownOption(Verdict, {
  onExcessProperty: "error",
});

/** Submit a move with an optional ticket for an updated run or blocking reason. */
type Save = (move: Move, after?: HarnessTicket) => Effect.Effect<HarnessRun, HarnessBlocked>;

/** Supply an evaluator that returns an unvalidated verdict for the attempt. */
type Evaluate = (evaluation: Evaluation) => unknown;

/** Provide a pending attempt that already carries a session identifier. */
type Assigned = Extract<
  Pending,
  {
    /** Specify the runtime session identifier for this attempt. */
    session: string;
  }
>;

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

/** Record the lookup obligation before requesting a new session. */
function opening(): Move {
  return {
    type: "opening",
  };
}

/** Bind the exact session that the runtime found. */
function attached(session: string): Move {
  return {
    type: "attached",
    session,
  };
}

/** Commit one cancellation intent before running it. */
function interrupting(): Move {
  return {
    type: "interrupting",
  };
}

/** Switch to observation after the runtime acknowledges the interrupt. */
function draining(): Move {
  return {
    type: "draining",
  };
}

/** Persist the observation independently of the evaluator's verdict. */
function finish(
  observation: Evaluation["observation"],
  verdict: Extract<
    Move,
    {
      /** Only this move can carry a verdict. */
      type: "finish";
    }
  >["verdict"],
): Move {
  return {
    type: "finish",
    observation,
    verdict,
  };
}

/** Return a finish move preserving the observation and replacing invalid verdicts with null. */
function decision(evaluate: Evaluate, input: Evaluation): Move {
  const verdict = Option.getOrNull(decodeVerdict(evaluate(input)));

  return finish(input.observation, verdict);
}

/** Record opening before session creation; later attach the existing session or block if missing. */
const attach = Effect.fn(function* (target: Target, work: Pending, save: Save) {
  const sessions = yield* Sessions;

  if (work._tag === "open") {
    const run = yield* save(opening());
    if (run.progress.attempts.at(-1)?._tag !== "locate") {
      return run;
    }

    // Leave the handle in the runtime store. Recovery must locate it, never create it again.
    yield* sessions.create(target);

    return run;
  }

  const session = yield* sessions.locate(target);
  if (!session) {
    return yield* uncertain;
  }

  return yield* save(attached(session));
});

/** Only a newly requested interrupt can send a cancellation to the runtime. */
const interruptRunning = Effect.fn(function* (
  handle: {
    /** Identify the execution that owns the remote session. */
    target: Target;
    /** Bound runtime session to interrupt. */
    session: string;
  },
  work: Assigned,
  save: Save,
) {
  // Retrying an unacknowledged cancellation could interrupt a replacement operation.
  if (work._tag === "cancelling") {
    return yield* uncertain;
  }

  if (work._tag !== "interrupt") {
    return undefined;
  }

  // Persist the intent before cancellation, then drain from the ticket that recorded it.
  const pending = yield* save(interrupting());

  const cancellation = yield* Cancellation;

  yield* cancellation.cancel(handle);

  return yield* save(draining(), pending.ticket);
});

/** Reconcile session state, block on uncertainty, and evaluate only observed completions with references. */
const settle = Effect.fn(function* (
  target: Target,
  work: Assigned,
  input: Evaluation,
  save: Save,
  evaluate: Evaluate,
) {
  const handle = {
    target,
    session: work.session,
  };

  const resolver = yield* Reconciliation;

  const result = yield* resolver.reconcile(handle);

  /** The runtime reports an unknown operation state or an absent operation. */
  function isUnknownOrAbsent() {
    return result.state === "unknown" || result.state === "absent";
  }

  if (isUnknownOrAbsent()) {
    return yield* uncertain;
  }

  if (result.state === "running") {
    return yield* interruptRunning(handle, work, save);
  }

  const observation = result.state === "completed" ? result.reference : null;

  /** The attempt is not observing or lacks a nonempty completion reference. */
  function notObservingOrMissingReference() {
    return work._tag !== "observe" || !observation;
  }

  if (notObservingOrMissingReference()) {
    return yield* save(finish(observation, null));
  }

  return yield* save(
    decision(evaluate, {
      ...input,
      observation,
    }),
  );
});

/** Require all agent grants normally; when stopping, require lookup, observation, or observation with cancellation. */
function required(work: Pending, stopping: boolean) {
  if (!stopping) {
    return agentGrants;
  }

  if (work._tag === "locate") {
    return ["loadSession"];
  }

  if (work._tag === "interrupt") {
    return ["observe", "requestCancellation"];
  }

  return ["observe"];
}

/** Deterministic work needs neither a runtime session nor an agent service. */
export const evaluateCheck = Effect.fn(function* (
  run: HarnessRun,
  attempt: Extract<
    Pending,
    {
      /** Identify a deterministic check attempt that needs no runtime session. */
      _tag: "check";
    }
  >,
  evaluate: Evaluate,
) {
  const { objective, stages } = run.plan;

  /** Return whether this stage's identifier matches the check attempt's stage identifier. */
  function matchesCheckStageId(item: NonNullable<typeof stages>[number]) {
    return item.id === attempt.stageId;
  }

  /** Find the first planned stage matching the check attempt's stage identifier. */
  function findCheckAttemptStage() {
    return stages.find(matchesCheckStageId);
  }

  const stage = findCheckAttemptStage();
  if (stage?._tag !== "check") {
    return yield* invalid;
  }

  return decision(evaluate, {
    objective,
    stage,
    attempt,
    observation: null,
  });
});

/** Negotiate agent capabilities within stage grants and deny access unless the offer is ready. */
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
  if (!offer.ready) {
    return yield* new HarnessBlocked({
      reason: "Denied",
    });
  }

  return offer;
});

/** Coordinate one durable intent. Submission and acknowledgement advance different cursors. */
export const advanceAgent = Effect.fn(function* (
  run: HarnessRun,
  work: Exclude<
    Pending,
    {
      /** Exclude deterministic checks when supplying pending work for the agent. */
      _tag: "check";
    }
  >,
  workspace: string,
  save: Save,
  evaluate: Evaluate,
) {
  const { objective, stages } = run.plan;

  /** Return whether this stage's identifier matches the agent attempt's stage identifier. */
  function matchesAgentStageId(item: NonNullable<typeof stages>[number]) {
    return item.id === work.stageId;
  }

  /** Find the first planned stage matching the agent attempt's stage identifier. */
  function findAgentAttemptStage() {
    return stages.find(matchesAgentStageId);
  }

  const stage = findAgentAttemptStage();
  if (stage?._tag !== "agent") {
    return yield* invalid;
  }

  const input = {
    objective,
    stage,
    attempt: work,
    observation: null,
  };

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
