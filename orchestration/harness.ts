import { Effect, Option, Schema as S, Struct } from "effect";
import {
  agentNeeds,
  HarnessBlocked,
  ObservationText,
  Verdict,
  type AgentNeeds,
  type CheckTool,
  type Evaluation,
  type HarnessRun,
  type HarnessTicket,
  type Pending,
} from "../core/harness.ts";
import type { Move } from "../core/harness-moves.ts";
import type { Support } from "../runtime/adapters.ts";
import {
  Cancellation,
  Dispatch,
  type ObservationResult,
  Reconciliation,
  type RuntimeFailure,
  Sessions,
  Target,
} from "../runtime/runtime.ts";
import { admitPreparation, negotiate } from "../runtime/negotiation.ts";
import type { AttemptOperation } from "./tools.ts";

const denied = new HarnessBlocked({
  reason: "Denied",
});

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

/** Refuse a tool output that a completed attempt could not store. */
const decodeObservation = S.decodeUnknownEffect(ObservationText);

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

/** List what identifies an attempt, leaving out the workspace that only an executor is bound to. */
function attemptIdentity({ ticket }: HarnessRun, { operationId, stageId }: Pending) {
  const { projectId, runId, executionId, digest } = ticket;

  return {
    projectId,
    runId,
    executionId,
    stageId,
    operationId,
    attemptId: `ATTEMPT-${operationId}`,
    snapshot: digest,
  };
}

/** Every attempt has a distinct operation; replay uses the original binding. */
export function harnessTarget(run: HarnessRun, attempt: Pending, workspace: string) {
  return S.decodeUnknownEffect(Target)({
    ...attemptIdentity(run, attempt),
    workspace,
  });
}

/** Validate an attempt's operation by the rules of a runtime target, without its workspace. */
const decodeOperation = S.decodeUnknownEffect(S.Struct(Struct.omit(Target.fields, ["workspace"])));

/** Report an attempt whose identifiers cannot name an operation. */
function refuseAttempt() {
  return invalid;
}

/** Identify the attempt to a check's tool. A repeated call of the attempt gets the same operation. */
function attemptOperation(run: HarnessRun, attempt: Pending) {
  return decodeOperation(attemptIdentity(run, attempt)).pipe(Effect.mapError(refuseAttempt));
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

/** Name the remote session of one attempt. */
type SessionHandle = {
  /** Identify the execution that owns the remote session. */
  readonly target: Target;

  /** Identify the runtime session that the attempt is bound to. */
  readonly session: string;
};

/** The state of a session that exists but cannot be read now. */
const unreadState: ObservationResult = {
  state: "unknown",
};

/**
 * Take a lost read for an unknown state if the runtime still names the bound session. Otherwise
 * the read keeps its failure, because the stop could not reach the session either. Only a denied
 * lookup replaces the failure of the read.
 */
const confirmSession = Effect.fn(function* (handle: SessionHandle, failure: RuntimeFailure) {
  if (failure.reason !== "UnknownOutcome") {
    return yield* failure;
  }

  /** Report a denied lookup as it is. Any other failure adds nothing to the lost read. */
  function keepReadFailure(lookup: RuntimeFailure) {
    return lookup.reason === "Denied" ? lookup : failure;
  }

  const sessions = yield* Sessions;

  const session = yield* sessions.locate(handle.target).pipe(Effect.mapError(keepReadFailure));

  if (session !== handle.session) {
    return yield* failure;
  }

  return unreadState;
});

/** Read the state of the work. Only a new interruption can go on after a lost read. */
const readState = Effect.fn(function* (handle: SessionHandle, work: Assigned) {
  const resolver = yield* Reconciliation;

  const reading = resolver.reconcile(handle);

  if (work._tag !== "interrupt") {
    return yield* reading;
  }

  /** Ask for the session once, because work that nobody can read must still be stoppable. */
  function recoverRead(failure: RuntimeFailure) {
    return confirmSession(handle, failure);
  }

  return yield* reading.pipe(Effect.catch(recoverRead));
});

/** Only a newly requested interrupt can send a cancellation to the runtime. */
const passInterrupt = Effect.fn(function* (handle: SessionHandle, work: Assigned, save: Save) {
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

/** Pass a new interruption on without a known state. All other work has to wait for one. */
const settleUnknown = Effect.fn(function* (handle: SessionHandle, work: Assigned, save: Save) {
  if (work._tag !== "interrupt") {
    return yield* uncertain;
  }

  return yield* passInterrupt(handle, work, save);
});

/**
 * Reconcile session state and evaluate only observed completions with references. Uncertainty
 * blocks everything except a new interruption.
 */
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

  const result = yield* readState(handle, work);

  // An absent operation has nothing to interrupt, but it contradicts the saved submission.
  if (result.state === "absent") {
    return yield* uncertain;
  }

  if (result.state === "unknown") {
    return yield* settleUnknown(handle, work, save);
  }

  if (result.state === "running") {
    return yield* passInterrupt(handle, work, save);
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

/** Require only the lifecycle capabilities that watching or ending work uses, not the stage's own needs. */
function lifecycleNeeds(...required: readonly string[]): AgentNeeds {
  return {
    required,
    optional: [],
  };
}

/**
 * Select what this step must negotiate. Work before the prompt requires all the stage's needs.
 * Watching a submitted prompt requires observation alone, and a stopping run only what ends it.
 */
function currentNeeds(work: Pending, stopping: boolean, needs: AgentNeeds) {
  // The host's guard decides whether a withdrawn right stops a submitted prompt.
  // A refusal here would only end the watch and leave nobody to interrupt the agent.
  if (work._tag === "observe") {
    return lifecycleNeeds("observe");
  }

  if (!stopping) {
    return needs;
  }

  if (work._tag === "locate") {
    return lifecycleNeeds("loadSession");
  }

  if (work._tag === "interrupt") {
    return lifecycleNeeds("observe", "requestCancellation");
  }

  return lifecycleNeeds("observe");
}

/**
 * Call a check stage's tool for its validated output, under the operation of the pending attempt.
 * The caller owns the choice of implementation.
 */
type CallTool = (
  tool: CheckTool,
  operation: AttemptOperation,
) => Effect.Effect<unknown, HarnessBlocked>;

/** Report output that cannot become a stored observation. */
function refuseOutput() {
  return invalid;
}

/** Write the output as JSON text, refusing text that a completed attempt could not store. */
const observationText = Effect.fn(function* (output: unknown) {
  /** Serialize the output, which yields no text for a value that JSON cannot represent. */
  function serializeOutput(): unknown {
    return JSON.stringify(output);
  }

  const serialized = yield* Effect.try({
    try: serializeOutput,
    catch: refuseOutput,
  });

  return yield* decodeObservation(serialized).pipe(Effect.mapError(refuseOutput));
});

/** Supply a stage that checks a rule, the only kind that can call a tool. */
type CheckStage = Extract<
  Evaluation["stage"],
  {
    /** Select check stages rather than agents. */
    _tag: "check";
  }
>;

/** Observe the stage's tool for this attempt, or nothing when the check calls none. */
const observeTool = Effect.fn(function* (
  run: HarnessRun,
  attempt: Pending,
  { tool }: CheckStage,
  callTool: CallTool,
) {
  if (!tool) {
    return null;
  }

  const operation = yield* attemptOperation(run, attempt);

  const output = yield* callTool(tool, operation);

  return yield* observationText(output);
});

/**
 * Evaluate a check with its tool's output, needing neither a runtime session nor an agent service.
 * A failed call or an output too long to store stops before evaluation, so the attempt stays pending.
 */
export const evaluateCheck = Effect.fn(function* (
  run: HarnessRun,
  attempt: Extract<
    Pending,
    {
      /** Identify a check attempt that needs no runtime session. */
      _tag: "check";
    }
  >,
  evaluate: Evaluate,
  callTool: CallTool,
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

  const observation = yield* observeTool(run, attempt, stage, callTool);

  return decision(evaluate, {
    objective,
    stage,
    attempt,
    observation,
  });
});

/** Supply a pending attempt that needs an agent. */
type AgentWork = Exclude<
  Pending,
  {
    /** Exclude checks, which run without an agent. */
    _tag: "check";
  }
>;

/** The attempt still lacks its session, so a requirement may wait for that session's proof. */
function lacksSession(work: AgentWork) {
  return work._tag === "open" || work._tag === "locate";
}

/** Keep the place, support and host policy apart, because none of them implies another. */
type Terms = {
  /** Supply the workspace assigned to agent stages. */
  readonly workspace: string;

  /** Supply how the recorded adapter prepares a session. */
  readonly support: Pick<Support, "preparation">;

  /** List the names host policy grants now that no plan grant covers. */
  readonly nativeGrants: readonly string[];
};

/**
 * Negotiate what this step needs and refuse it unless the offer allows the step.
 * Without a session, permitted preparation is enough. With one, only a ready offer is.
 */
const authorizeAgent = Effect.fn(function* (
  run: HarnessRun,
  work: AgentWork,
  stage: Extract<
    Evaluation["stage"],
    {
      /** Only agent stages have needs and negotiate with a runtime. */
      _tag: "agent";
    }
  >,
  terms: Terms,
) {
  const { workspace, support, nativeGrants } = terms;

  const target = yield* harnessTarget(run, work, workspace);

  const { required, optional } = currentNeeds(work, run.progress.stop !== null, agentNeeds(stage));

  const permitted = [...stage.grants, ...nativeGrants];

  const request = {
    target,
    required,
    permitted,
    optional,
    hard: {},
  };

  const offer = yield* negotiate(request, work._tag === "open" ? "entry" : "resume");

  /** The step only prepares a session, which policy and the adapter's isolation allow. */
  function mayPrepareSession() {
    return lacksSession(work) && admitPreparation(offer, support, permitted);
  }

  if (offer.ready) {
    return offer;
  }

  if (!mayPrepareSession()) {
    return yield* denied;
  }

  // Preparation enables nothing: the next step must negotiate again before it can submit.
  return {
    target: offer.target,
    hard: {},
    enabled: [],
  };
});

/** Coordinate one durable intent. Submission and acknowledgement advance different cursors. */
export const advanceAgent = Effect.fn(function* (
  run: HarnessRun,
  work: AgentWork,
  terms: Terms,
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

  const { target, hard, enabled } = yield* authorizeAgent(run, work, stage, terms);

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
