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
  type CheckTool,
  type Evaluation,
  type HarnessRun,
  type Stage,
} from "./core/harness.ts";
import type { Move } from "./core/harness-moves.ts";
import { advanceAgent, evaluateCheck } from "./orchestration/harness.ts";
import {
  bindTool,
  callTool,
  chooseTool,
  recallTool,
  type AttemptOperation,
  type Operations,
  type ToolFailure,
  type ToolRefusal,
} from "./orchestration/tools.ts";
import {
  agentContract,
  checkStore,
  chooseAdapter,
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
import { beginHarness, loadHarness, writeHarness, type Guard } from "./state/postgres-harness.ts";
import { validRoute } from "./workflows/harness.ts";

/** Tell admission which implementation one stage really uses. */
export type StageChoice = {
  /** Identify the agent stage, or the check that calls a tool. */
  readonly stage: Stage["id"];

  /** Name the stage's executor or tool. At launch nothing has checked yet that it is registered. */
  readonly adapter: string;
};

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

  /**
   * Supply a rule deciding whether current policy admits a harness plan. Refusing stops a live run.
   * When one host serves runs with different rights, this rule must inspect each stage's `needs`
   * and `tool`: `nativeGrants` and `operations.authorize` learn neither the run nor the stage.
   *
   * `choices` lists, in plan order, what each agent stage and each check with a tool really uses:
   * the selected name at launch and the saved one at every later step. The plan's own `adapter` can
   * be absent, so a rule that restricts services must judge `choices`. No other callback authorizes
   * the choice of an executor, and therefore of the service that receives the objective.
   * A stage without any name is left out, and nothing can run it.
   */
  admit: (plan: HarnessPlan, choices: readonly StageChoice[]) => boolean;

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
   * The call learns neither the run nor the stage, so a grant covers every run this host serves.
   * When those runs have different rights, `admit` must inspect each stage's `needs` and `tool`.
   *
   * Withdrawing a name that the pending stage requires holds the run before its prompt and stops
   * it afterwards. Withdrawing an optional name after the prompt has no effect on that session;
   * refuse `admit` to interrupt it.
   */
  nativeGrants?: () => readonly string[];

  /**
   * Supply the tools that check stages may call, required for plans containing a check with a tool.
   * Launch selects one for each such stage, and later steps accept only that one.
   */
  operations?: Operations;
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

/** Name the stage that has no usable implementation, but not the registration that rejected it. */
function refuseStage(stage: Stage["id"]) {
  return new HarnessBlocked({
    reason: "Invalid",
    stage,
  });
}

/** Deny a step whose recorded executor or tool this host no longer supplies unchanged. */
function denyStep() {
  return denied;
}

/** Report a failed tool call by its reason alone, without the tool's identifier. */
function blockCall({ reason }: ToolFailure) {
  switch (reason) {
    case "Denied":
      return denied;
    // An expired call may still finish, so its outcome is as unknown as a lost reply.
    case "Uncertain":
    case "Deadline":
      return uncertain;
    default:
      return invalid;
  }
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

/** Supply a check stage that calls a tool, the only kind that selects one. */
type ToolStage = Extract<
  Stage,
  {
    /** Select checks rather than sequences or agents. */
    _tag: "check";
  }
> & {
  /** Require the call that a plain check omits. */
  readonly tool: CheckTool;
};

/** Return whether the stage is a check that calls a tool. */
function isToolStage(stage: Stage): stage is ToolStage {
  return stage._tag === "check" && stage.tool !== undefined;
}

/** Supply a stage whose implementation launch must choose. */
type BoundStage =
  /** Agent work needs an executor. */
  | AgentStage
  /** A check with a tool needs that tool's implementation. */
  | ToolStage;

/** Return whether launch must choose an implementation for the stage. */
function needsBinding(stage: Stage): stage is BoundStage {
  return isAgentStage(stage) || isToolStage(stage);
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
type ConfiguredChoices = Pick<
  BindingRequest,
  /** Use the stage's own choice. */
  | "explicit"
  /** Use the host's default when the stage makes no choice. */
  | "fallback"
>;

/** Read the choice that an agent stage or a check's tool makes, or nothing when it names no adapter. */
function explicitChoice({ adapter }: AgentStage | CheckTool): ConfiguredChoices {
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
function defaultChoice({ fallback }: HarnessHost): ConfiguredChoices {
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

/** Request an agent stage's executor. Binding and admission share it, so both see the same choice. */
function executorRequest(host: HarnessHost, stage: AgentStage): BindingRequest {
  return {
    ...agentRequest(stage.id),
    ...agentNeeds(stage),
    ...explicitChoice(stage),
    ...defaultChoice(host),
  };
}

/** Request a check's tool. The host's operations add their own default to it. */
function toolRequest({ id, tool }: ToolStage) {
  return {
    ...explicitChoice(tool),
    stage: id,
    contract: tool.contract,
  };
}

/** Explain a refused choice. The caller learns only that the launch or step was refused. */
type Refusal =
  /** The named implementation is missing, changed or unusable. */
  | ToolRefusal
  /** The host lacks what the stage needs, or the record has no binding for it. */
  | HarnessBlocked;

/** Choose one agent stage's executor by precedence, without contacting a service. */
function bindExecutor(host: HarnessHost, stage: AgentStage): Result.Result<Binding, Refusal> {
  /** Require the place first, because the saved fingerprint covers it. */
  function* chooseExecutor() {
    const { executors, place } = yield* placedExecutors(host);

    return yield* resolveBinding(executors, executorRequest(host, stage), place);
  }

  return Result.gen(chooseExecutor);
}

/** Choose one check's tool by precedence, without calling it. A tool needs no executor or place. */
function bindCheckTool(
  { operations }: HarnessHost,
  stage: ToolStage,
): Result.Result<Binding, Refusal> {
  if (!operations) {
    return Result.fail(invalid);
  }

  return bindTool(operations, toolRequest(stage));
}

/** Choose the implementation that this kind of stage needs, or name the stage that has none. */
function bindStage(host: HarnessHost, stage: BoundStage): Result.Result<Binding, HarnessBlocked> {
  const chosen = isAgentStage(stage) ? bindExecutor(host, stage) : bindCheckTool(host, stage);

  /** Keep the cause private: the caller named this stage and learns nothing else. */
  function nameStage() {
    return refuseStage(stage.id);
  }

  return Result.mapError(chosen, nameStage);
}

/** Choose every executor and tool in plan order. A plan needs only what its stages use. */
function bindStages(host: HarnessHost, { stages }: HarnessPlan) {
  /** Stop at the first unusable choice, because the plan could never finish without it. */
  function* bindInOrder() {
    const bindings: Binding[] = [];

    for (const stage of stages.filter(needsBinding)) {
      bindings.push(yield* bindStage(host, stage));
    }

    return bindings;
  }

  return Result.gen(bindInOrder);
}

/** Pair each stage that needs an implementation with its name, leaving out a stage without one. */
function listChoices(
  { stages }: HarnessPlan,
  nameFor: (stage: BoundStage) => string | undefined,
): readonly StageChoice[] {
  const choices: StageChoice[] = [];

  for (const stage of stages.filter(needsBinding)) {
    const adapter = nameFor(stage);

    if (adapter !== undefined) {
      choices.push({
        stage: stage.id,
        adapter,
      });
    }
  }

  return choices;
}

/** Select a stage's implementation by precedence alone, without a registry, place or service. */
function selectImplementation(host: HarnessHost, stage: BoundStage) {
  return isAgentStage(stage)
    ? chooseAdapter(executorRequest(host, stage))
    : chooseTool(host.operations, toolRequest(stage));
}

/** List what binding would select now, so admission can refuse it before any registry is read. */
function launchChoices(host: HarnessHost, plan: HarnessPlan) {
  /** Return nothing when no level names an implementation. Binding then refuses the launch. */
  function selectedName(stage: BoundStage) {
    return Result.getOrNull(selectImplementation(host, stage))?.adapter;
  }

  return listChoices(plan, selectedName);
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

/** Find the choice recorded for a stage, which has at most one: its executor or its tool. */
function stageBinding(bindings: readonly Binding[], stageId: Stage["id"]) {
  /** The binding belongs to this stage. */
  function bindsStage({ stage }: Binding) {
    return stage === stageId;
  }

  return bindings.find(bindsStage);
}

/** List what the run saved at launch. The host's current defaults have no say in it. */
function savedChoices({ plan, bindings }: HarnessRun) {
  /** Return nothing for a stage that recall would refuse for lack of a saved choice. */
  function savedName(stage: BoundStage) {
    if (bindings) {
      return stageBinding(bindings, stage.id)?.adapter;
    }

    // Before bindings only agent work needed an implementation, and only this adapter served it.
    return isAgentStage(stage) ? legacyAdapter : undefined;
  }

  return listChoices(plan, savedName);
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

/** Recall one saved tool with the operations that authorize its call. No other tool is ever tried. */
function recallSavedTool({ operations }: HarnessHost, binding: Binding) {
  /** Refuse a host without operations, which could neither supply nor authorize the tool. */
  function* recallOperated() {
    if (!operations) {
      return yield* Result.fail(denied);
    }

    const tool = yield* recallTool(operations, binding);

    return {
      operations,
      tool,
    };
  }

  return Result.gen(recallOperated);
}

/** Fingerprint the evaluator version. Each binding separately covers its own service and any place. */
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

/** Report whether an agent stage owns the binding. Its contract cannot tell, as a tool's may share the name. */
function bindsAgentStage({ stages }: HarnessPlan, binding: Binding) {
  /** The stage owns the binding. */
  function isOwner({ id }: Stage) {
    return id === binding.stage;
  }

  return stages.filter(isAgentStage).some(isOwner);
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

/** Report whether the pending agent attempt, if there is one, keeps its recorded executor. */
function recallsPending(host: HarnessHost, run: HarnessRun) {
  const stage = pendingAgentStage(run);

  if (!stage) {
    return true;
  }

  return Result.isSuccess(recallExecutor(host, run, stage.id));
}

/** Report whether this host supplies what even a stopping run needs: its evaluator and pending executor. */
function suppliesPending(host: HarnessHost, run: HarnessRun) {
  // The earlier fingerprint covers the only executor that a run without bindings can use.
  if (!run.bindings) {
    return run.registration === legacyRegistration(host);
  }

  return run.registration === registration(host) && recallsPending(host, run);
}

/** Report whether every saved choice resolves, including those of later stages. */
function recallsEvery(host: HarnessHost, { plan, bindings = [] }: HarnessRun) {
  /** The host still supplies the recorded executor or tool. */
  function isRecalled(binding: Binding) {
    return bindsAgentStage(plan, binding)
      ? Result.isSuccess(recallSaved(host, binding))
      : Result.isSuccess(recallSavedTool(host, binding));
  }

  return bindings.every(isRecalled);
}

/** Report whether the run only drains, so it never starts another stage. */
function isStopping({ progress }: HarnessRun) {
  return progress.stop !== null;
}

/** Report whether the latest attempt has submitted its prompt and awaits the agent's result. */
function isObserving({ progress }: HarnessRun) {
  return progress.attempts.at(-1)?._tag === "observe";
}

/** Report whether the run has no pending attempt and no stage left to start. */
function hasNothingLeft(run: HarnessRun) {
  const { pending, next } = projectHarness(run);

  return !pending && !next;
}

/** Report whether this step can start no other stage: the run drains, awaits an agent's result or is done. */
function startsNoOtherStage(run: HarnessRun) {
  return isStopping(run) || isObserving(run) || hasNothingLeft(run);
}

/**
 * Report whether every saved executor and tool resolves, including those of finished stages.
 * A step that can start no other stage needs none of them.
 */
function suppliesLater(host: HarnessHost, run: HarnessRun) {
  // A held step would end the durable wake, and then nobody could interrupt the agent at the deadline.
  return startsNoOtherStage(run) || recallsEvery(host, run);
}

/** Report whether this host supplies the evaluator, pending executor and any later choices this step needs. */
function suppliesRun(host: HarnessHost, run: HarnessRun) {
  return suppliesPending(host, run) && suppliesLater(host, run);
}

/** Collect the executors that agent stages selected, each once however many stages share it. */
function selectedExecutors(host: HarnessHost, plan: HarnessPlan, bindings: readonly Binding[]) {
  /** Skip tool bindings, because a tool keeps no operation store. */
  function* recallSelected() {
    const selected = new Set<Registration<Executor>>();

    for (const binding of bindings) {
      if (bindsAgentStage(plan, binding)) {
        selected.add(yield* recallSaved(host, binding));
      }
    }

    return selected;
  }

  return Result.gen(recallSelected);
}

/** Require a usable store for every selected executor. Stores the plan does not use are never checked. */
const checkStores = Effect.fn(function* (
  host: HarnessHost,
  plan: HarnessPlan,
  bindings: readonly Binding[],
) {
  const selected = yield* Effect.fromResult(selectedExecutors(host, plan, bindings));

  for (const executor of selected) {
    yield* checkStore(executor);
  }
});

/** Count a failed answer as an unavailable tool. */
function answerUnavailable() {
  return false;
}

/** Ask the host whether one saved tool can run now. A host that answers nothing holds no tool back. */
function canRun(operations: Operations | undefined, binding: Binding | undefined) {
  const available = operations?.available;

  if (!available) {
    return Effect.succeed(true);
  }

  // Recall refuses a check without a saved choice, so there is no tool to ask about.
  if (!binding) {
    return Effect.succeed(true);
  }

  return available(binding).pipe(Effect.orElseSucceed(answerUnavailable));
}

/** Find the first of these checks whose saved tool cannot run now, without looking for another tool. */
const findUnavailable = Effect.fn(function* (
  { operations }: HarnessHost,
  checks: readonly ToolStage[],
  bindings: readonly Binding[],
) {
  for (const check of checks) {
    const runs = yield* canRun(operations, stageBinding(bindings, check.id));

    if (!runs) {
      return check;
    }
  }

  return undefined;
});

/** List the checks with a tool that this run has yet to finish and has not ruled out. */
function toolChecksAhead(run: HarnessRun): readonly ToolStage[] {
  const { nodes } = projectHarness(run);

  /** The stage's outcome is still open, so its tool can still be called. */
  function isAhead({ id }: Stage) {
    /** The node reports this stage as unsettled. */
    function isUnsettled(node: (typeof nodes)[number]) {
      return node.id === id && !node.settled;
    }

    return nodes.some(isUnsettled);
  }

  return run.plan.stages.filter(isToolStage).filter(isAhead);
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

  // Ask admission first, so a refused plan never learns which adapters and tools are registered.
  if (!host.admit(plan, launchChoices(host, plan))) {
    return yield* denied;
  }

  const bindings = yield* Effect.fromResult(bindStages(host, plan));

  yield* checkStores(host, plan, bindings).pipe(Effect.mapError(refuseLaunch));

  const unavailable = yield* findUnavailable(host, plan.stages.filter(isToolStage), bindings);

  if (unavailable) {
    return yield* refuseStage(unavailable.id);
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

/** Report whether policy grants each of these native names now. */
function grantsEvery(host: HarnessHost, names: readonly string[]) {
  const granted = currentNativeGrants(host);

  /** Current policy grants this native name. */
  function isGranted(name: string) {
    return granted.includes(name);
  }

  return names.every(isGranted);
}

/** Report whether policy still grants every native name that the pending agent stage requires. */
function grantsPendingNeeds(host: HarnessHost, run: HarnessRun) {
  const stage = pendingAgentStage(run);

  if (!stage) {
    return true;
  }

  return grantsEvery(host, agentNeeds(stage).required.filter(isNativeName));
}

/** Report whether policy still grants the pending stage's optional names that this step negotiated with. */
function grantsNegotiated(host: HarnessHost, run: HarnessRun, negotiated: readonly string[]) {
  const stage = pendingAgentStage(run);

  if (!stage) {
    return true;
  }

  /** Policy granted this name when the step negotiated. */
  function wasGranted(name: string) {
    return negotiated.includes(name);
  }

  return grantsEvery(host, agentNeeds(stage).optional.filter(wasGranted));
}

/** Decide what a withdrawn required grant does: stop a submitted prompt, or hold work that has none. */
function decideWithoutGrant(run: HarnessRun): ReturnType<Guard> {
  // Holding a submitted prompt would leave the external agent at work with a revoked capability.
  return isObserving(run) ? "stop" : "hold";
}

/**
 * Decide what a move may do under the host's current authority.
 * Refused admission stops work, and so does a required grant withdrawn after the prompt.
 * Neither revokes the driver's authority to clean up.
 */
function authority(host: HarnessHost, run: HarnessRun): ReturnType<Guard> {
  /** The host denies advancement or lacks what even a stopping run needs. */
  function advanceDeniedOrPendingUnsupplied() {
    return !host.allow(run.ticket, "advance") || !suppliesPending(host, run);
  }

  if (advanceDeniedOrPendingUnsupplied()) {
    return "deny";
  }

  if (isStopping(run)) {
    return "allow";
  }

  // Ask admission before looking for gaps, because a gap must not keep a refused run alive.
  if (!host.admit(run.plan, savedChoices(run))) {
    return "stop";
  }

  // Read the grants only once: a name withdrawn between two readings could hold a submitted prompt.
  if (!grantsPendingNeeds(host, run)) {
    return decideWithoutGrant(run);
  }

  // Holding keeps the attempt as it was, so a restored tool, executor or grant can continue the run.
  // A submitted prompt is never held here. Once it is done, the next step holds before a later stage.
  return suppliesLater(host, run) ? "allow" : "hold";
}

/** Guard a move with the authority the host gives the run when the move is written. */
function moveGuard(host: HarnessHost): Guard {
  /** Allow, hold, stop, or deny work according to the current run's authority. */
  function decideMoveAuthority(run: HarnessRun) {
    return authority(host, run);
  }

  return decideMoveAuthority;
}

/**
 * Guard a submission claim, which must not outlive the grants its prompt was negotiated with.
 * @param host Host whose current authority and grants decide the claim.
 * @param negotiated Native names that policy granted when this step negotiated.
 * @param toolsReady Answer that this step got about the tools of later checks. A guard cannot ask.
 * @returns A guard that also holds the claim without those tools or once an optional name is withdrawn.
 */
function claimGuard(host: HarnessHost, negotiated: readonly string[], toolsReady: boolean): Guard {
  /** Apply the usual authority first, so a stop or denial keeps its meaning. */
  function decideClaimAuthority(run: HarnessRun) {
    const decision = authority(host, run);

    if (decision !== "allow") {
      return decision;
    }

    if (!toolsReady) {
      return "hold";
    }

    // The prompt already names what it may use, so only a new negotiation can drop a name.
    return grantsNegotiated(host, run, negotiated) ? "allow" : "hold";
  }

  return decideClaimAuthority;
}

/** Bind harness writes to a guard, default ticket, and SQL client. */
function writer(guard: Guard, ticket: HarnessTicket, sql: SqlClient.SqlClient) {
  return (
    /** Write a move using the original ticket unless the caller supplies another. */
    function saveHarnessMove(move: Move, current = ticket) {
      /** Preserve harness blocks and report all other write failures as uncertain. */
      function classifyMoveFailure(error: unknown) {
        return error instanceof HarnessBlocked ? error : uncertain;
      }

      return writeHarness(current, move, guard).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError(classifyMoveFailure),
      );
    }
  );
}

/** Record submission and permit dispatch only when the latest attempt awaits observation. */
function permit(save: ReturnType<typeof writer>) {
  // The committed attempt and adapter submission must either both advance or neither.

  /** Report an unknown runtime outcome when saving the submission fails. */
  function reportUnknownSubmissionOutcome() {
    return new RuntimeFailure({
      reason: "UnknownOutcome",
    });
  }

  return save({
    type: "submitted",
  }).pipe(Effect.map(isObserving), Effect.mapError(reportUnknownSubmissionOutcome));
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

/** Report whether this step prepares or sends a prompt, rather than watching or ending one. */
function leadsToPrompt(run: HarnessRun, { _tag: phase }: AgentWork) {
  const awaitsPrompt = phase === "open" || phase === "locate" || phase === "send";

  return awaitsPrompt && !isStopping(run);
}

/** Report whether every tool of a later check can run now. Watching and stopping never ask the host. */
const hasToolsAhead = Effect.fn(function* (host: HarnessHost, run: HarnessRun, work: AgentWork) {
  if (!leadsToPrompt(run, work)) {
    return true;
  }

  const unavailable = yield* findUnavailable(host, toolChecksAhead(run), run.bindings ?? []);

  return unavailable === undefined;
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

  const sql = yield* SqlClient.SqlClient;

  const toolsReady = yield* hasToolsAhead(host, run, work);

  // Negotiation and the claim share one reading, so the claim notices a name withdrawn in between.
  const nativeGrants = currentNativeGrants(host);

  const guard = claimGuard(host, nativeGrants, toolsReady);

  const claim = writer(guard, run.ticket, sql);

  // Let the guard refuse before negotiation: a refused submission would report an unknown outcome.
  // A tick changes nothing itself, but still records a deadline that passed during the question.
  if (!toolsReady) {
    return yield* claim({
      type: "tick",
    });
  }

  const runtime = executor.implementation.bind(place, permit(claim));

  const terms = {
    workspace: place.workspace,
    support: executor.support,
    nativeGrants,
  };

  const result = yield* advanceAgent(run, work, terms, save, host.evaluate).pipe(
    Effect.provide(runtime),
  );

  // The dispatch guard can advance the cursor before the service replies.
  return result ?? (yield* loadHarness(run.ticket));
});

/** Find the tool recorded for a check stage, or deny the step. */
function assignedTool(host: HarnessHost, { bindings = [] }: HarnessRun, stageId: Stage["id"]) {
  /** Read only the saved choice, never the plan's adapter name or the host's default. */
  function* recallAssigned() {
    const binding = stageBinding(bindings, stageId);

    if (!binding) {
      return yield* Result.fail(denied);
    }

    return yield* recallSavedTool(host, binding);
  }

  return Result.mapError(Result.gen(recallAssigned), denyStep);
}

/** Call the tool recorded for the operation's stage once. A failure records nothing, so a later step may repeat it. */
const callRecordedTool = Effect.fn(function* (
  host: HarnessHost,
  run: HarnessRun,
  input: string,
  operation: AttemptOperation,
) {
  const { operations, tool } = yield* Effect.fromResult(assignedTool(host, run, operation.stageId));

  return yield* callTool(operations, tool, input, operation).pipe(Effect.mapError(blockCall));
});

/** Supply a pending attempt that only the evaluator decides. */
type CheckWork = Parameters<typeof evaluateCheck>[1];

/** Evaluate a check with what its recorded tool returned, without any executor. */
const runCheck = Effect.fn(function* (
  host: HarnessHost,
  run: HarnessRun,
  work: CheckWork,
  save: ReturnType<typeof writer>,
) {
  /** Keep the host and its registry out of evaluation, which needs only the output. */
  function callStageTool({ input }: CheckTool, operation: AttemptOperation) {
    return callRecordedTool(host, run, input, operation);
  }

  const move = yield* evaluateCheck(run, work, host.evaluate, callStageTool);

  return yield* save(move);
});

/** Evaluate a pending check, or advance a pending agent attempt. */
const execute = Effect.fn(function* (host: HarnessHost, run: HarnessRun, sql: SqlClient.SqlClient) {
  const { pending } = projectHarness(run);
  if (!pending) {
    return run;
  }

  const guard = moveGuard(host);

  const save = writer(guard, run.ticket, sql);

  if (pending._tag === "check") {
    return yield* runCheck(host, run, pending, save);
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
    moveGuard(host),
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
