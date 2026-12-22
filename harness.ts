import { continueWith, type NextStep, runWorkflow } from "./workflow.ts";
import { jsonDigest } from "./digest.ts";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { Effect, Option, Result, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { classifyLegacy, legacyAdapter, type Binding } from "./core/binding.ts";
import { projectHarness } from "./core/composition.ts";
import {
  agentGrants,
  agentNeeds,
  HarnessBlocked,
  HarnessKey,
  HarnessPlan,
  HarnessTicket,
  isNativeName,
  type Evaluation,
  type HarnessRun,
  type Stage,
} from "./core/harness.ts";
import type { Move } from "./core/harness-moves.ts";
import { advanceAgent, evaluateCheck } from "./orchestration/harness.ts";
import {
  agentContract,
  recallBinding,
  resolveBinding,
  savedOperations,
  type BindingFailure,
  type BindingRequest,
  type Executor,
  type Named,
  type Place,
  type Registration,
  type Registry,
} from "./runtime/adapters.ts";
import { RuntimeFailure } from "./runtime/runtime.ts";
import { beginHarness, loadHarness, writeHarness } from "./state/postgres-harness.ts";
import { validRoute } from "./workflows/harness.ts";

/** Trusted caller access, current plan policy and versioned, pure evaluators. */
export type HarnessHost = {
  /** Supply a rule that decides access by harness key and action. */
  allow: (
    key: HarnessKey,
    action:
      /** Request permission to inspect a harness run and its status. */
      | "read"
      /** Request permission to bind a harness plan to an existing execution. */
      | "start"
      /** Request permission to advance the harness by one step. */
      | "advance"
      /** Request permission to stop the harness and its children. */
      | "cancel",
  ) => boolean;

  /** Supply a rule deciding whether current policy admits a harness plan. */
  admit: (plan: HarnessPlan) => boolean;

  /** Supply a nonblank evaluator version for the harness registration fingerprint. */
  evaluatorVersion: string;

  /** Supply a pure evaluator that accepts evaluation input and returns any value. */
  evaluate: (input: Evaluation) => unknown;

  /**
   * Supply every agent executor this host trusts, required for plans containing agent stages.
   * Launch selects one for each agent stage, and later steps accept only that one.
   */
  executors?: Registry<Executor>;

  /** Supply the directory and workspace assigned to agent stages, required whenever a plan has one. */
  place?: Place;

  /** Supply the default executor for agent stages that name none. Only launch consults it. */
  fallback?: Named;

  /**
   * Read the adapter capabilities that policy grants now, called at every step and submission.
   * Never derive them from adapter support. Names that a plan can grant are ignored here.
   */
  nativeGrants?: () => readonly string[];
};

const strict = {
  onExcessProperty: "error",
} as const;

const denied = new HarnessBlocked({
  reason: "Denied",
});

const invalid = new HarnessBlocked({
  reason: "Invalid",
});

const uncertain = new HarnessBlocked({
  reason: "Uncertain",
});

/** Refuse a launch without revealing which registration rejected it. */
function refuseLaunch() {
  return invalid;
}

/** Deny a step whose recorded executor this host no longer supplies unchanged. */
function denyStep() {
  return denied;
}

/** Supply a stage that runs an agent, the only kind that selects an executor. */
type AgentStage = Extract<
  Stage,
  {
    /** Select agent stages rather than sequences or checks. */
    _tag: "agent";
  }
>;

/** Return whether the stage calls for an agent. */
function isAgentStage(stage: Stage): stage is AgentStage {
  return stage._tag === "agent";
}

/** Hold the two host fields that agent work cannot run without. */
type PlacedExecutors = {
  /** Supply every executor the host trusts. */
  readonly executors: Registry<Executor>;

  /** Supply the directory and workspace that each executor is bound to. */
  readonly place: Place;
};

/** Pair the trusted executors with their place. Agent work can use neither alone. */
function placedExecutors({
  executors,
  place,
}: HarnessHost): Result.Result<PlacedExecutors, HarnessBlocked> {
  if (!executors) {
    return Result.fail(invalid);
  }

  if (!place) {
    return Result.fail(invalid);
  }

  return Result.succeed({
    executors,
    place,
  });
}

/** Carry the configured choices into selection, omitting a level that names no adapter. */
type Choices = Pick<
  BindingRequest,
  /** Use the stage's own choice. */
  | "explicit"
  /** Use the host's default when the stage makes no choice. */
  | "fallback"
>;

/** Read the stage's own choice, or nothing when it names no adapter. */
function stageChoice({ adapter }: AgentStage): Choices {
  if (adapter === undefined) {
    return {};
  }

  return {
    explicit: {
      adapter,
      from: ["plan"],
    },
  };
}

/** Read the host's default, or nothing when it names no adapter. */
function defaultChoice({ fallback }: HarnessHost): Choices {
  if (!fallback) {
    return {};
  }

  return {
    fallback,
  };
}

/** Request the agent contract for a stage, allowing the legacy adapter when nothing names one. */
function agentRequest(stage: string): BindingRequest {
  return {
    stage,
    contract: agentContract,
    legacy: legacyAdapter,
    required: agentGrants,
    optional: [],
  };
}

/** Choose one stage's executor by precedence, without contacting a service. */
function bindStage(host: HarnessHost, stage: AgentStage) {
  /** Require the place first, because the saved fingerprint covers it. */
  function* chooseExecutor() {
    const { executors, place } = yield* placedExecutors(host);

    const request = {
      ...agentRequest(stage.id),
      ...agentNeeds(stage),
      ...stageChoice(stage),
      ...defaultChoice(host),
    };

    return yield* resolveBinding(executors, request, place);
  }

  return Result.gen(chooseExecutor);
}

/** Choose an executor for every agent stage in plan order. A plan without one needs no executors. */
function bindAgentStages(host: HarnessHost, { stages }: HarnessPlan) {
  /** Stop at the first unusable choice, because the plan could never finish without it. */
  function* bindInOrder() {
    const bindings: Binding[] = [];

    for (const stage of stages.filter(isAgentStage)) {
      bindings.push(yield* bindStage(host, stage));
    }

    return bindings;
  }

  return Result.mapError(Result.gen(bindInOrder), refuseLaunch);
}

/** Receive a stage's executor, or the reason this host cannot supply it. */
type Recalled = Result.Result<
  Registration<Executor>,
  /** The named adapter is missing, changed or unusable. */
  | BindingFailure
  /** The host lacks executors or a place, or the record has no binding for the stage. */
  | HarnessBlocked
>;

/** Recall one saved choice at the host's place. No other adapter is ever tried. */
function recallSaved(host: HarnessHost, binding: Binding): Recalled {
  /** Compare the recorded service and place with the ones the host supplies now. */
  function* recallPlaced() {
    const { executors, place } = yield* placedExecutors(host);

    return yield* recallBinding(executors, binding, place);
  }

  return Result.gen(recallPlaced);
}

/** Recall the only executor that could have served a run recorded without bindings. */
function recallLegacy(host: HarnessHost): Recalled {
  /** Admit the legacy adapter by the launch rules, without consulting the host's default. */
  function* recallPlaced() {
    const { executors, place } = yield* placedExecutors(host);

    // The stage only labels this request: the rebuilt choice is never saved.
    const binding = yield* resolveBinding(executors, agentRequest("legacy"), place);

    return yield* recallBinding(executors, binding, place);
  }

  return Result.gen(recallPlaced);
}

/** Find the choice recorded for one stage's agent work. */
function stageBinding(bindings: readonly Binding[], stageId: Stage["id"]) {
  /** The binding selects the executor for this stage's agent work. */
  function bindsStage({ stage, contract }: Binding) {
    return stage === stageId && contract.id === agentContract.id;
  }

  return bindings.find(bindsStage);
}

/** Find the recorded executor of an agent stage. A run without bindings can only use the legacy one. */
function recallExecutor(
  host: HarnessHost,
  { bindings }: HarnessRun,
  stageId: Stage["id"],
): Recalled {
  if (!bindings) {
    return recallLegacy(host);
  }

  const binding = stageBinding(bindings, stageId);

  return binding ? recallSaved(host, binding) : Result.fail(denied);
}

/** Fingerprint the evaluator version. Each binding separately covers its own service and place. */
function registration({ evaluatorVersion }: HarnessHost) {
  // The null keeps the shape of earlier digests, which held the only service in its position.
  return jsonDigest([evaluatorVersion, null]);
}

/** List the values that identified the service before bindings, or null when the host has none. */
function legacyEndpoint(host: HarnessHost) {
  /** The executor lists its values in the order that earlier digests cover. */
  function identify(executor: Registration<Executor>) {
    return executor.identity(host.place);
  }

  return Result.getOrNull(Result.map(recallLegacy(host), identify));
}

/** Rebuild the fingerprint that a host without bindings recorded for the same configuration. */
function legacyRegistration(host: HarnessHost) {
  return jsonDigest([host.evaluatorVersion, legacyEndpoint(host)]);
}

/** Only compatibility with earlier runs selected this adapter. */
function isLegacyChoice({ origin }: Binding) {
  return origin._tag === "legacy";
}

/**
 * Rebuild the definition that a host without bindings would have stored for this launch.
 * Return nothing when a stage or default chose an adapter, because no earlier run could record that.
 */
function definitionBeforeBindings(
  host: HarnessHost,
  plan: HarnessPlan,
  bindings: readonly Binding[],
) {
  if (!bindings.every(isLegacyChoice)) {
    return undefined;
  }

  return {
    plan,
    registration: legacyRegistration(host),
  };
}

/** Report whether every saved choice still resolves, including those of later stages. */
function recallsEvery(host: HarnessHost, bindings: readonly Binding[]) {
  /** The host still supplies the recorded service at the recorded place. */
  function isRecalled(binding: Binding) {
    return Result.isSuccess(recallSaved(host, binding));
  }

  return bindings.every(isRecalled);
}

/** Report whether this host still supplies the evaluator and executors the run was recorded with. */
function suppliesRun(host: HarnessHost, run: HarnessRun) {
  const { bindings } = run;

  if (!bindings) {
    return run.registration === legacyRegistration(host);
  }

  return run.registration === registration(host) && recallsEvery(host, bindings);
}

/** Bind one validated harness to an existing execution. Replays reuse the exact plan. */
export const startHarness = Effect.fn(function* (host: HarnessHost, input: unknown) {
  const plan = yield* S.decodeUnknownEffect(HarnessPlan, strict)(input);
  if (!host.allow(plan, "start")) {
    return yield* denied;
  }

  /** The route fails validation or the evaluator version is blank. */
  function routeInvalidOrVersionBlank() {
    return !validRoute(plan) || !host.evaluatorVersion.trim();
  }

  if (routeInvalidOrVersionBlank()) {
    return yield* invalid;
  }

  const bindings = yield* Effect.fromResult(bindAgentStages(host, plan));

  if (!host.admit(plan)) {
    return yield* denied;
  }

  const definition = {
    plan,
    registration: registration(host),
    bindings,
  };

  return yield* beginHarness(definition, definitionBeforeBindings(host, plan, bindings));
});

/** Resolve status, immutable child identities, allocation and checked outputs from one snapshot. */
export const readHarness = Effect.fn(function* (host: HarnessHost, input: unknown) {
  const key = yield* S.decodeUnknownEffect(HarnessKey)(input);
  if (!host.allow(key, "read")) {
    return yield* denied;
  }

  const run = yield* loadHarness(key);

  return {
    ...run,
    ...projectHarness(run),
  };
});

/** Stop the tree. A pending external effect keeps its reservation until reconciled. */
export const cancelHarness = Effect.fn(function* (host: HarnessHost, input: unknown) {
  const ticket = yield* S.decodeUnknownEffect(HarnessTicket, strict)(input);

  /** Return whether the host permits cancellation for this ticket. */
  const allow = () => host.allow(ticket, "cancel");
  if (!allow()) {
    return yield* denied;
  }

  const run = yield* writeHarness(
    ticket,
    {
      type: "cancel",
    },
    /** Recheck cancellation permission and allow or deny the write. */
    function decideCancellationAccess() {
      return allow() ? "allow" : "deny";
    },
  );

  return run.ticket;
});

/** Read the native names policy grants now. A name the plan can grant counts only in the plan. */
function currentNativeGrants(host: HarnessHost) {
  const granted = host.nativeGrants?.() ?? [];

  return granted.filter(isNativeName);
}

/** Find the agent stage whose attempt is pending. Other stages have no say in the current step. */
function pendingAgentStage(run: HarnessRun) {
  const stageId = projectHarness(run).pending?.stageId;

  /** The pending attempt belongs to this stage. */
  function isPending({ id }: Stage) {
    return id === stageId;
  }

  return run.plan.stages.filter(isAgentStage).find(isPending);
}

/** Report whether policy still grants every native name that the pending agent stage requires. */
function grantsPendingNeeds(host: HarnessHost, run: HarnessRun) {
  const stage = pendingAgentStage(run);

  if (!stage) {
    return true;
  }

  const granted = currentNativeGrants(host);

  /** Current policy grants this native name. */
  function isGranted(name: string) {
    return granted.includes(name);
  }

  return agentNeeds(stage).required.filter(isNativeName).every(isGranted);
}

/** Revoked plan admission stops work; it does not revoke the driver's authority to clean up. */
function authority(host: HarnessHost, run: HarnessRun) {
  /** The host denies advancement or no longer supplies what the run was recorded with. */
  function advanceDeniedOrRunUnsupplied() {
    return !host.allow(run.ticket, "advance") || !suppliesRun(host, run);
  }

  if (advanceDeniedOrRunUnsupplied()) {
    return "deny";
  }

  if (run.progress.stop !== null) {
    return "allow";
  }

  if (!host.admit(run.plan)) {
    return "stop";
  }

  // Denying keeps the attempt as it was, so a restored grant can continue the same run.
  return grantsPendingNeeds(host, run) ? "allow" : "deny";
}

/** Bind harness writes to a host, default ticket, and SQL client. */
function writer(host: HarnessHost, ticket: HarnessTicket, sql: SqlClient.SqlClient) {
  return (
    /** Write a move using the original ticket unless the caller supplies another. */
    function saveHarnessMove(move: Move, current = ticket) {
      /** Preserve harness blocks and report all other write failures as uncertain. */
      function classifyMoveFailure(error: unknown) {
        return error instanceof HarnessBlocked ? error : uncertain;
      }

      return writeHarness(
        current,
        move,
        /** Allow, stop, or deny work according to the current run's authority. */
        function decideMoveAuthority(run) {
          return authority(host, run);
        },
      ).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.mapError(classifyMoveFailure));
    }
  );
}

/** Record submission and permit dispatch only when the latest attempt awaits observation. */
function permit(save: ReturnType<typeof writer>) {
  // The committed attempt and adapter submission must either both advance or neither.

  /** Return whether the latest attempt is observing, defaulting to false when absent. */
  function isLatestAttemptObserving(run: HarnessRun) {
    return run.progress.attempts.at(-1)?._tag === "observe";
  }

  /** Report an unknown runtime outcome when saving the submission fails. */
  function reportUnknownSubmissionOutcome() {
    return new RuntimeFailure({
      reason: "UnknownOutcome",
    });
  }

  return save({
    type: "submitted",
  }).pipe(Effect.map(isLatestAttemptObserving), Effect.mapError(reportUnknownSubmissionOutcome));
}

/** Supply a pending attempt that an agent executor can advance. */
type AgentWork = Parameters<typeof advanceAgent>[1];

/** Find the pending stage's executor with the place to bind it to, or deny the step. */
function assignedExecutor(host: HarnessHost, run: HarnessRun, { stageId }: AgentWork) {
  /** Keep the registry too, because an earlier run must be checked against every store. */
  function* recallAssigned() {
    const placed = yield* placedExecutors(host);

    const executor = yield* recallExecutor(host, run, stageId);

    return {
      ...placed,
      executor,
    };
  }

  return Result.mapError(Result.gen(recallAssigned), denyStep);
}

/** Report whether the binding or an unopened attempt already rules out another original operation. */
function hasKnownOperation({ bindings }: HarnessRun, work: AgentWork) {
  return bindings !== undefined || work._tag === "open";
}

/** Require one matching OpenCode record before a run without bindings touches its started operation. */
const requireOriginalOperation = Effect.fn(function* (
  executors: Registry<Executor>,
  run: HarnessRun,
  work: AgentWork,
) {
  if (hasKnownOperation(run, work)) {
    return;
  }

  const records = yield* savedOperations(executors, run.ticket);

  const expected = {
    operationId: work.operationId,
    session: "session" in work ? work.session : null,
  };

  // Observing the wrong session could finish the stage with someone else's result.
  if (classifyLegacy(expected, records) !== "unambiguous") {
    return yield* uncertain;
  }
});

/** Advance an agent attempt through the executor its run recorded, bound to the host's place. */
const runAgent = Effect.fn(function* (
  host: HarnessHost,
  run: HarnessRun,
  work: AgentWork,
  save: ReturnType<typeof writer>,
) {
  const { executors, executor, place } = yield* Effect.fromResult(
    assignedExecutor(host, run, work),
  );

  yield* requireOriginalOperation(executors, run, work);

  const runtime = executor.implementation.bind(place, permit(save));

  const terms = {
    workspace: place.workspace,
    support: executor.support,
    nativeGrants: currentNativeGrants(host),
  };

  const result = yield* advanceAgent(run, work, terms, save, host.evaluate).pipe(
    Effect.provide(runtime),
  );

  // The dispatch guard can advance the cursor before the service replies.
  return result ?? (yield* loadHarness(run.ticket));
});

/** Evaluate a pending check without any executor, or advance a pending agent attempt. */
const execute = Effect.fn(function* (host: HarnessHost, run: HarnessRun, sql: SqlClient.SqlClient) {
  const { pending } = projectHarness(run);
  if (!pending) {
    return run;
  }

  const save = writer(host, run.ticket, sql);

  if (pending._tag === "check") {
    const move = yield* evaluateCheck(run, pending, host.evaluate);

    return yield* save(move);
  }

  return yield* runAgent(host, run, pending, save);
});

/** Replay first catches up with the stored cursor instead of executing stale work. */
const advance = Effect.fn(function* (host: HarnessHost, input: unknown) {
  const ticket = yield* S.decodeUnknownEffect(HarnessTicket, strict)(input);
  if (!host.allow(ticket, "advance")) {
    return yield* denied;
  }

  const sql = yield* SqlClient.SqlClient;
  if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) {
    return yield* uncertain;
  }

  const run = yield* writeHarness(
    ticket,
    {
      type: "tick",
    },
    /** Determine whether to allow, stop, or deny advancement of the stored run. */
    function decideTickAuthority(state) {
      return authority(host, state);
    },
  );
  if (run.ticket.cursor !== ticket.cursor) {
    return run;
  }

  return yield* execute(host, run, sql);
});

/** Drive a single durable move from an explicit caller or a new observation. */
export const stepHarness = Effect.fn(function* (host: HarnessHost, input: unknown) {
  return (yield* advance(host, input)).ticket;
});

/** Failures for which another caller may already have advanced the same cursor. */
type AdvanceFailure =
  /** A conflicting harness move may have won the race. */
  | (HarnessBlocked & {
      /** Only conflicts or uncertain completion justify checking for a winner. */
      readonly reason:
        /** Another transaction changed the cursor. */
        | "Stale"
        /** The move's result could not be established. */
        | "Uncertain";
    })
  /** A runtime request may have raced a change to the operation or its grant. */
  | (RuntimeFailure & {
      /** Only an ambiguous submission or changed authorization permits reconciliation. */
      readonly reason:
        /** The provider did not confirm delivery. */
        | "UnknownOutcome"
        /** A competing command may have invalidated the grant. */
        | "Denied";
    });

/** Recognize stale or uncertain harness blocks, runtime denials, and unknown runtime outcomes. */
function mayHaveAdvanced(error: unknown): error is AdvanceFailure {
  // A probe can see a running prompt after an operator has re-armed its interrupt.
  if (error instanceof HarnessBlocked) {
    return error.reason === "Stale" || error.reason === "Uncertain";
  }

  return (
    error instanceof RuntimeFailure &&
    (error.reason === "UnknownOutcome" || error.reason === "Denied")
  );
}

/** Follow a committed winner, never rerun the losing effect at the same cursor. */
const followWinner = Effect.fn(function* (
  host: HarnessHost,
  attempt: HarnessTicket,
  error: AdvanceFailure,
) {
  if (!host.allow(attempt, "advance")) {
    return yield* denied;
  }

  const run = yield* loadHarness(attempt);

  /** The stored digest differs or the stored cursor hasn't passed the attempted cursor. */
  function lacksNewerMatchingTicket() {
    return run.ticket.digest !== attempt.digest || run.ticket.cursor <= attempt.cursor;
  }

  if (lacksNewerMatchingTicket()) {
    return yield* error;
  }

  if (!suppliesRun(host, run)) {
    return yield* denied;
  }

  return run;
});

/** Advance or follow concurrent progress, flagging unchanged attempts that observe or drain. */
const turn = Effect.fn(function* (host: HarnessHost, current: HarnessTicket) {
  /** Follow a newer matching run without repeating the attempted work. */
  function followCommittedAdvance(error: Parameters<typeof followWinner>[2]) {
    return followWinner(host, current, error);
  }

  const run = yield* advance(host, current).pipe(
    Effect.catchIf(mayHaveAdvanced, followCommittedAdvance),
  );

  const { ticket } = run;

  const phase = projectHarness(run).pending?._tag;

  /** An unchanged cursor needs another poll only while work or cancellation is outstanding. */
  function waitingForRuntime() {
    return ticket.cursor === current.cursor && (phase === "observe" || phase === "draining");
  }

  const waiting = waitingForRuntime();

  return {
    ticket,
    waiting,
  };
});

/** A persisted advance result, including whether observation needs another wake. */
type HarnessTurn = {
  /** The committed attempt after advancing or following the concurrent winner. */
  ticket: HarnessTicket;
  /** True while an unchanged attempt is observing or draining. */
  waiting: boolean;
};

/** Wake a pending observation or drain after one durable second. */
function waitForObservation(ticket: HarnessTicket) {
  return {
    ticket,
    delay: 1000,
  };
}

/** A pending observation must wake even when nobody advances the cursor externally. */
function decideNextStep(current: HarnessTicket, next: HarnessTurn): NextStep<HarnessTicket> {
  // A cursor check first would leave an expiring child asleep forever.
  if (next.waiting) {
    return waitForObservation(next.ticket);
  }

  if (next.ticket.cursor === current.cursor) {
    return undefined;
  }

  return continueWith(next.ticket);
}

/** Register before DBOS.launch. A running prompt needs a durable wake even without notifications. */
export function registerHarness(
  host: HarnessHost,
  perform: (step: ReturnType<typeof turn>) => Promise<HarnessTurn>,
) {
  /** Keep private harness failures out of the durable DBOS history. */
  async function executeStep(ticket: HarnessTicket) {
    try {
      return await perform(turn(host, ticket));
    } catch {
      throw Error("Harness step blocked; reconcile the durable attempt");
    }
  }

  /** Resume this registration with the original step payload and cursor policy. */
  async function run(initial: HarnessTicket) {
    return runWorkflow(initial, executeStep, decideNextStep);
  }

  return DBOS.registerWorkflow(run, {
    name: "tessera-harness-v1",
  });
}
