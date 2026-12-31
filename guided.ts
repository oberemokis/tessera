import { continueWith, type NextStep, runWorkflow } from "./workflow.ts";
import { jsonDigest, sha256 } from "./digest.ts";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { Cause, Effect, type Exit, Option, Result, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import {
  agentBinding,
  agentStage,
  classifyLegacy,
  legacyAdapter,
  type Binding,
  type ContractRef,
} from "./core/binding.ts";
import {
  Blocked,
  Key,
  type Launch,
  stopping,
  LaunchInput,
  Ticket,
  type Run,
  type Work,
} from "./core/guided.ts";
import type { ManifestEntry } from "./core/input.ts";
import { detectInputType } from "./memory/input-file.ts";
import type { IssueRefusal, IssueSource, SavedIssue } from "./memory/repository-issue.ts";
import {
  advanceRuntime,
  agentCapabilities,
  canPrepare,
  canSubmit,
  GuidedWriter,
  InputReader,
  permitted,
  targetFor,
} from "./orchestration/guided.ts";
import { review, testPlan } from "./orchestration/guided-review.ts";
import { judgeIssueStep, type IssueStanding } from "./orchestration/issue-start.ts";
import type { Policy } from "./orchestration/preflight.ts";
import {
  bindTool,
  callTool,
  recallTool,
  type Bound,
  type Operations,
  type ToolRefusal,
} from "./orchestration/tools.ts";
import {
  agentContract,
  checkStore,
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
import { RuntimeFailure, type Target } from "./runtime/runtime.ts";
import { readArtifact, requireReadable, type Reference } from "./state/postgres-artifacts.ts";
import { denyHandoff } from "./state/postgres-commands.ts";
import {
  beginGuided,
  claimGuided,
  controlGuided,
  finishGuidedReview,
  loadGuided,
  recheckGuided,
  saveGuided,
  type Authority,
} from "./state/postgres-guided.ts";
import { loadRunSource, type RunSourceRefused } from "./state/postgres-issues.ts";
import {
  allocate,
  holdForSubmission,
  inspectExternal,
  retireExternal,
  withActiveCheckout,
  type Lease,
  type Project,
} from "./workspace/allocation.ts";
import { checkpoint } from "./workspace/checkpoint.ts";

/** Choose whether to approve, reject, cancel, pause, or resume a guided run. */
const Control = S.Literals([
  /** Grant approval for the pending guided request. */
  "approve",
  /** Deny approval for the pending guided request. */
  "reject",
  /** Request cancellation of the guided run. */
  "cancel",
  /** Request a temporary halt to guided work. */
  "pause",
  /** Request continuation of a paused guided run. */
  "resume",
]);

/** Specify a guided read, launch, advancement, or control action for authorization. */
type Action =
  /** Request permission to read the committed guided run. */
  | "read"
  /** Request permission to start a guided run. */
  | "start"
  /** Request permission to advance guided work by one step. */
  | "advance"
  /** Request permission to approve, reject, cancel, pause, or resume guided work. */
  | typeof Control.Type;

/** Supply the tools a host trusts with the one contract that its check depends on. */
type CheckOperations = Operations & {
  /** Identify the exact contract of the operation the host's check calls. */
  readonly contract: typeof ContractRef.Type;
};

/**
 * Call the bound operation once with its input as JSON text.
 * It resolves with the validated output and rejects with the original ToolFailure.
 */
type CheckOperation = (input: string) => Promise<unknown>;

/** Identify the authenticated caller who asks for an issue. */
type IssueCaller = {
  /** Name the project whose policy applies. */
  readonly projectId: string;

  /** Name the actor whose access to the repository counts. */
  readonly actorId: string;
};

/** Trusted host bindings. Re-resolve the actor and policy for every command and step. */
export type GuidedHost = {
  /** Supply the project for workspace allocation, checkout inspection, and checkpoints. */
  project: Project;

  /**
   * Supply a rule that decides access by guided run key and action.
   * Allowing `start` also lets the caller learn which adapters and tools are registered, because
   * launch checks the bindings before `authorize` runs.
   */
  allow: (key: Key, action: Action) => boolean;

  /**
   * Supply a function that retrieves the current guided execution policy.
   * A policy that no longer permits the run, like a revoked approval, refuses every further step
   * but does not interrupt a session that is already running. Only the `cancel` command does.
   *
   * That command needs the operator's `cancel` access. Each step that carries it out needs the same
   * access again, the driver's `advance` access and the same registered executor. This policy must
   * still grant `observe` and `requestCancellation`. While one of them is missing, the stop is saved
   * but the session keeps running, so leave both capabilities in place until the run has drained.
   */
  policy: () => Policy;

  /** Supply the authorization used when creating a guided run. */
  authorize: Parameters<typeof beginGuided>[1];

  /** Supply the authority for guided launches, controls, rechecks, prompt claims, and reviews. */
  authority: Authority;
  /** Advance atomically with every change to authority, registration, access or policy. */
  authorizationRevision: () => bigint;

  /**
   * Supply every agent executor this host trusts.
   * Launch selects one from the proposal's settings, and later steps accept only that one.
   *
   * The approval authorizes that choice, and therefore the service that receives the plan: its
   * digest covers the settings and the saved binding, while `policy` never judges the adapter.
   * Show the approver the adapter in `definition.bindings`, which `readGuided` returns, because the
   * settings can leave it to a default.
   */
  executors: Registry<Executor>;

  /**
   * Supply the operation that the check of every new run calls, or omit it when the check needs none.
   * Launch selects one implementation from the test stage or the default, and later steps accept only that one.
   *
   * The operation's `authorize` receives no run, so withdrawing the run's approval while a check is
   * running stops the next step, not the calls that this check still makes.
   */
  operations?: CheckOperations;

  /**
   * Supply an asynchronous test runner that returns observations for review.
   * It receives the operation only when the run saved a tool at launch.
   * A check that handles a rejected operation itself continues. An unhandled rejection leaves
   * the run in its checking phase, and nothing is called again.
   */
  test: (plan: ReturnType<typeof testPlan>, operation?: CheckOperation) => Promise<unknown>;

  /**
   * Supply the issue source for an authenticated caller, or omit it when no start may name an issue.
   * The source must read with the access of that caller alone, because its answers are shown to them.
   */
  issues?: (caller: IssueCaller) => IssueSource;
};

/** A failed host action or journal operation cannot establish a safe point to resume. */
function reportUncertainOutcome() {
  return uncertain;
}

const denied = new Blocked({
  reason: "Denied",
});

const uncertain = new Blocked({
  reason: "Uncertain",
});

const drift = new Blocked({
  reason: "Drift",
});

const invalid = new Blocked({
  reason: "Invalid",
});

const unknownOutcome = new RuntimeFailure({
  reason: "UnknownOutcome",
});

const strict = {
  onExcessProperty: "error",
} as const;

/** Name the only stage whose check can call an operation in the guided route. */
const checkStage = "test";

/** Refuse a launch without revealing which registration rejected it. */
function refuseLaunch() {
  return invalid;
}

/** Report a recorded executor or tool that this host no longer supplies unchanged. */
function reportBindingDrift() {
  return drift;
}

/** Return a hexadecimal SHA-256 fingerprint of the project and the executor's service identity. */
function registration({ project }: GuidedHost, executor: Registration<Executor>) {
  const { root, common, device, inode } = project;

  // Runs recorded before bindings stored this digest, so its order must not change.
  const identity = [root, common, String(device), String(inode), ...executor.identity()];

  return jsonDigest(identity);
}

/** Receive the settings frozen in a proposal. */
type Snapshot = Launch["snapshot"];

/** Carry the configured choices into selection, omitting a level that names no adapter. */
type Choices = Pick<
  BindingRequest,
  /** Use the stage's own choice. */
  | "explicit"
  /** Use the runtime default when the stage makes no choice. */
  | "fallback"
>;

/** Pair an adapter name with the settings locations that supplied it. */
function attributed(
  adapter: string,
  sources: readonly string[] = [],
): Result.Result<Named, Blocked> {
  const [first, ...rest] = sources;

  // Inventing a source would falsify the recorded origin, so the launch is refused instead.
  if (first === undefined) {
    return Result.fail(invalid);
  }

  return Result.succeed({
    adapter,
    from: [first, ...rest],
  });
}

/** Give the name the precedence of a stage's own choice. */
function asStageChoice(explicit: Named): Choices {
  return {
    explicit,
  };
}

/** Give the name the precedence of the configured default. */
function asDefaultChoice(fallback: Named): Choices {
  return {
    fallback,
  };
}

/** Supply a profile stage that may name its own adapter. */
type ChoosingStage = Extract<
  Snapshot["profile"]["stages"][number],
  {
    /** Select the implementation and test stages. */
    id: typeof agentStage | typeof checkStage;
  }
>;

/** Read one stage's own choice, or nothing when it names no adapter. */
function stageChoice(
  { adapter }: ChoosingStage,
  { origins }: Snapshot,
): Result.Result<Choices, Blocked> {
  if (adapter === undefined) {
    return Result.succeed({});
  }

  return Result.map(attributed(adapter, origins["profile"]), asStageChoice);
}

/** Read the runtime default, or nothing when the settings name no adapter. */
function defaultChoice({ values, origins }: Snapshot): Result.Result<Choices, Blocked> {
  const adapter = values["runtime.adapter"];

  if (adapter === undefined) {
    return Result.succeed({});
  }

  return Result.map(attributed(adapter, origins["runtime.adapter"]), asDefaultChoice);
}

/** Request the agent contract with the stage's own needs and those the settings add. */
function agentRequest({ values }: Snapshot, choices: Choices): BindingRequest {
  const {
    "runtime.requiredCapabilities": required = [],
    "runtime.optionalCapabilities": optional = [],
  } = values;

  return {
    ...choices,
    stage: agentStage,
    contract: agentContract,
    legacy: legacyAdapter,
    required: [...agentCapabilities, ...required],
    optional,
  };
}

/** Choose the executor for a new run from its frozen settings, without contacting a service. */
function bindExecutor({ executors }: GuidedHost, snapshot: Snapshot) {
  /** Resolve the choice once and return it with the registration it names. */
  function* selectExecutor() {
    const [, , implementation] = snapshot.profile.stages;

    const explicit = yield* stageChoice(implementation, snapshot);

    const fallback = yield* defaultChoice(snapshot);

    const choices = {
      ...explicit,
      ...fallback,
    };

    const binding = yield* resolveBinding(executors, agentRequest(snapshot, choices));

    const executor = yield* recallBinding(executors, binding);

    return {
      binding,
      executor,
    };
  }

  return Result.mapError(Result.gen(selectExecutor), refuseLaunch);
}

/** Bind no tool on a host without operations, and refuse settings that name one. */
function bindNoTool({ profile }: Snapshot): Result.Result<readonly Binding[], Blocked> {
  const [, , , { adapter }] = profile.stages;

  // Ignoring the choice would hide that this host has no operation to honor it with.
  return adapter === undefined ? Result.succeed([]) : Result.fail(invalid);
}

/** Bind the check's tool to the test stage's choice, then the host's default. */
function bindOfferedTool(
  operations: CheckOperations,
  snapshot: Snapshot,
): Result.Result<
  readonly Binding[],
  /** The chosen tool is unnamed, missing, incompatible or not pure. */
  | ToolRefusal
  /** The settings name a tool without saying where the name came from. */
  | Blocked
> {
  /** Read the settings once, because later steps use only the saved binding. */
  function* selectTool() {
    const [, , , check] = snapshot.profile.stages;

    const explicit = yield* stageChoice(check, snapshot);

    const binding = yield* bindTool(operations, {
      ...explicit,
      stage: checkStage,
      contract: operations.contract,
    });

    return [binding];
  }

  return Result.gen(selectTool);
}

/** Choose the check's tool for a new run without calling it. Hosts without operations record none. */
function bindCheckTool({ operations }: GuidedHost, snapshot: Snapshot) {
  const bindings = operations ? bindOfferedTool(operations, snapshot) : bindNoTool(snapshot);

  return Result.mapError(bindings, refuseLaunch);
}

/** Rebuild the only choice that could have served a run recorded without bindings. */
function legacyBinding(executors: Registry<Executor>) {
  return resolveBinding(executors, {
    stage: agentStage,
    contract: agentContract,
    legacy: legacyAdapter,
    required: agentCapabilities,
    optional: [],
  });
}

/** Read the choice fixed at launch. The proposal's settings are not consulted again. */
function savedBinding(
  executors: Registry<Executor>,
  { bindings }: Launch,
): Result.Result<
  Binding,
  /** The legacy adapter is missing or unusable. */
  | BindingFailure
  /** The record has bindings, but none for agent work. */
  | Blocked
> {
  if (!bindings) {
    return legacyBinding(executors);
  }

  const binding = agentBinding(bindings);

  return binding ? Result.succeed(binding) : Result.fail(drift);
}

/** Return the saved needs and the executor they were approved with, or drift. No other adapter is tried. */
function recallExecutor(host: GuidedHost, definition: Launch) {
  const { executors } = host;

  /** Check the service identity first, then the project the registration digest also covers. */
  function* recallRegistered() {
    const binding = yield* savedBinding(executors, definition);

    const executor = yield* recallBinding(executors, binding);

    if (registration(host, executor) !== definition.registration) {
      return yield* Result.fail(drift);
    }

    return {
      binding,
      executor,
    };
  }

  return Result.mapError(Result.gen(recallRegistered), reportBindingDrift);
}

/** The binding selects the tool that the host's check may call. */
function bindsCheckStage({ stage }: Binding) {
  return stage === checkStage;
}

/** Return the saved tool choice, or nothing when the run saved none. */
function checkBinding(bindings: readonly Binding[]) {
  return bindings.find(bindsCheckStage);
}

/** Let the check call a recalled tool without holding its implementation or authorization. */
function checkOperation(operations: Operations, tool: Bound): CheckOperation {
  /** Call the tool once. The promise rejects with the original failure, so the check can read its reason. */
  function callOperation(input: string) {
    return Effect.runPromise(callTool(operations, tool, input));
  }

  return callOperation;
}

/** Return the saved tool as a call for the check, nothing when the run saved none, or drift. */
function recallOperation({ operations }: GuidedHost, { bindings = [] }: Launch) {
  /** Read only the saved choice, never the settings or the host's default. */
  function* recallSaved() {
    const binding = checkBinding(bindings);

    // A host that gained operations after launch must not add one to this run.
    if (!binding) {
      return undefined;
    }

    if (!operations) {
      return yield* Result.fail(drift);
    }

    const tool = yield* recallTool(operations, binding);

    return checkOperation(operations, tool);
  }

  return Result.mapError(Result.gen(recallSaved), reportBindingDrift);
}

/** Decode and return the run key only with explicit permission for the action. */
const access = Effect.fn(function* (host: GuidedHost, input: unknown, action: Action) {
  const key = yield* S.decodeUnknownEffect(Key)(input);
  if (host.allow(key, action) !== true) {
    return yield* denied;
  }

  return key;
});

/** Preserve the inspected checkout identity only for externally owned workspaces. */
function checkoutIdentity(external?: Effect.Success<ReturnType<typeof inspectExternal>>) {
  if (external) {
    return externalCheckout(external);
  }

  return {};
}

/** Keep the exact external identity that passed the base revision check. */
function externalCheckout(external: Effect.Success<ReturnType<typeof inspectExternal>>) {
  return {
    external,
  };
}

/** Resolve the guided plan, executor and tool once. A duplicate request must match the original snapshot. */
export const startGuided = Effect.fn(function* (host: GuidedHost, input: unknown) {
  const launch = yield* S.decodeUnknownEffect(LaunchInput, strict)(input);

  yield* access(host, launch.command, "start");

  if (!permitted(launch.snapshot, host.policy(), 0)) {
    return yield* denied;
  }

  const { externalPath, ...proposal } = launch;

  const { binding, executor } = yield* Effect.fromResult(bindExecutor(host, launch.snapshot));

  const toolBindings = yield* Effect.fromResult(bindCheckTool(host, launch.snapshot));

  // Later the same failure would surface only after approval and allocation.
  yield* checkStore(executor).pipe(Effect.mapError(refuseLaunch));

  /** Report external checkout inspection failures as drift. */
  function reportExternalCheckoutDrift() {
    return drift;
  }

  const external = externalPath
    ? yield* inspectExternal(host.project, externalPath, launch.base).pipe(
        Effect.mapError(reportExternalCheckoutDrift),
      )
    : undefined;

  const definition = {
    ...proposal,
    ...checkoutIdentity(external),
    registration: registration(host, executor),
    bindings: [binding, ...toolBindings],
  };

  return yield* beginGuided(definition, host.authorize, host.authority);
});

/** Load a committed cursor without reselecting a profile or relying on a chat session. */
export const readGuided = Effect.fn(function* (host: GuidedHost, input: unknown) {
  const key = yield* access(host, input, "read");

  return yield* loadGuided(key);
});

/** Apply an authenticated operator or approver action only at its expected cursor. */
export const actGuided = Effect.fn(function* (
  host: GuidedHost,
  input: unknown,
  action: typeof Control.Type,
) {
  yield* S.decodeUnknownEffect(Control)(action);

  const ticket = yield* S.decodeUnknownEffect(Ticket, strict)(input);

  yield* access(host, ticket, action);

  const run = yield* controlGuided(ticket, action, host.authority);

  yield* retireCommitted(host, run);

  return run;
});

/** Pin the approved base and omit setup commands for both workspace owners. */
function allocationInputs(
  taskId: Launch["command"]["taskId"],
  executionId: Launch["command"]["executionId"],
  base: Launch["base"],
) {
  return {
    taskId,
    executionId,
    base,
    setup: [],
  } as const;
}

/** Require a clean managed worktree without accepting a caller-supplied path. */
function managedAllocation(common: ReturnType<typeof allocationInputs>) {
  return {
    ...common,
    ownership: "managed",
    dirty: "reject",
  } as const;
}

/** Reject a replacement checkout even when the external path still exists. */
function externalAllocation(
  common: ReturnType<typeof allocationInputs>,
  external: NonNullable<Launch["external"]>,
) {
  return {
    ...common,
    ownership: "external",
    dirty: "reject",
    path: external.path,
    expectedIdentity: external.identity,
  } as const;
}

/** Fence allocation with the consumed grant before touching the filesystem. */
function allocating(grant: Work["grant"]) {
  return {
    _tag: "allocating",
    grant,
  } as const;
}

/** Start the first attempt against the exact generation returned by allocation. */
function opened(
  grant: Work["grant"],
  path: Work["lease"]["path"],
  identity: Work["lease"]["identity"],
  generation: Work["lease"]["generation"],
) {
  return {
    _tag: "open",
    grant,
    attempt: 1,
    lease: {
      path,
      identity,
      generation,
    },
  } as const;
}

/** The persisted checking phase prevents rerunning an uncertain check. */
function checking(
  work: Extract<
    Work,
    {
      /** Revision pinned before the check. */
      _tag: "verify";
    }
  >,
) {
  return {
    ...work,
    _tag: "checking",
  } as const;
}

/** Bind verification to the revision captured from the active lease. */
function awaitingCheck(
  work: Extract<
    Work,
    {
      /** Output is ready for checkpointing. */
      _tag: "capture";
    }
  >,
  revision: string,
) {
  return {
    ...work,
    _tag: "verify",
    revision,
  } as const;
}

/** Request a clean checkout, specifying the expected path and identity for external workspaces. */
function request({ command, base, external }: Launch) {
  const { taskId, executionId } = command;

  const common = allocationInputs(taskId, executionId, base);

  if (!external) {
    return managedAllocation(common);
  }

  return externalAllocation(common, external);
}

/** Restore the saved lease with its allocation request, ownership, and an empty environment. */
function restoreLease(definition: Launch, saved: Work["lease"]): Lease {
  const allocation = request(definition);

  return {
    ...saved,
    request: allocation,
    ownership: allocation.ownership,
    environment: {},
  };
}

/** Retire matching external leases outside transactions, reporting drift on executor or identity mismatches. */
const retireCommitted = Effect.fn(function* (host: GuidedHost, run: Run) {
  const { definition, progress } = run;

  /** Return the committed lease only for phases that can request retirement. */
  function retirementLease() {
    return "retire" in progress ? progress.retire : undefined;
  }

  const retirement = retirementLease();

  if (!retirement) {
    return;
  }

  // A client command can still roll back the guided savepoint with its receipt.
  const sql = yield* SqlClient.SqlClient;
  if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) {
    return;
  }

  yield* Effect.fromResult(recallExecutor(host, definition));

  const lease = restoreLease(definition, retirement);
  if (definition.external?.identity !== lease.identity) {
    return yield* drift;
  }

  yield* retireExternal(host.project, lease).pipe(Effect.mapError(reportUncertainOutcome));
});

/** After the client receipt commits, reconcile its cancellation without advancing a pending stop. */
export const reconcileCancellation = Effect.fn(function* (host: GuidedHost, ticket: Ticket) {
  const key = yield* access(host, ticket, "cancel");

  const run = yield* loadGuided(key);

  /** The stored ticket differs from the cancellation ticket in digest or cursor. */
  function digestOrCursorDiffers() {
    return run.ticket.digest !== ticket.digest || run.ticket.cursor !== ticket.cursor;
  }

  if (digestOrCursorDiffers()) {
    return;
  }

  if (run.progress._tag === "cancelled") {
    yield* retireCommitted(host, run);
  }
});

/** Record allocation intent, allocate a workspace, then save its lease for attempt one. */
const provision = Effect.fn(function* (host: GuidedHost, run: Run, grant: Work["grant"]) {
  const pending = yield* saveGuided(run.ticket, allocating(grant));

  const { path, identity, generation } = yield* allocate(host.project, request(run.definition), {});

  return yield* saveGuided(pending.ticket, opened(grant, path, identity, generation));
});

/** Checkpoint the leased workspace for testing without approvals or artifacts. */
function archive(project: Project, lease: Lease) {
  return checkpoint(project, lease, {
    nextStage: "test",
    approved: [],
    artifacts: [],
  });
}

/** Pair the policy that one step decides with and the revision it was read under. */
type CurrentPolicy = {
  /** Supply the policy that every decision of the step uses. */
  readonly policy: Policy;

  /** Supply the authorization revision read before the policy and the authority behind it. */
  readonly revision: bigint;
};

/** Require cancellation access when stopping; otherwise recheck authority and enforce current policy. */
const currentPolicy = Effect.fn(function* (host: GuidedHost, run: Run) {
  const { ticket, progress, definition } = run;

  // Read the revision first, so a change during any later read makes it outdated.
  const revision = host.authorizationRevision();

  if (stopping(progress)) {
    yield* access(host, ticket, "cancel");

    return {
      policy: host.policy(),
      revision,
    } satisfies CurrentPolicy;
  }

  // Persist any revocation even when the current policy also blocks the step.
  yield* recheckGuided(run, host.authority);

  const policy = host.policy();

  const used = "attempt" in progress ? progress.attempt - 1 : 0;
  if (!permitted(definition.snapshot, policy, used)) {
    return yield* denied;
  }

  return {
    policy,
    revision,
  } satisfies CurrentPolicy;
});

/** Require the executor of the run and, unless the run is stopping, the tool of its check. */
const requireExecutorAndTool = Effect.fn(function* (host: GuidedHost, run: Run) {
  const { definition, progress } = run;

  yield* Effect.fromResult(recallExecutor(host, definition));

  // A stopping run starts no check, so a removed tool must not keep its session from draining.
  if (stopping(progress)) {
    return;
  }

  yield* Effect.fromResult(recallOperation(host, definition));
});

/** Reject any verdict on a workspace other than the one the check started against. */
const requireUnchangedRevisionForVerdict = Effect.fn(function* (
  host: GuidedHost,
  lease: Lease,
  revision: string,
) {
  const current = yield* archive(host.project, lease);
  if (current !== revision) {
    return yield* drift;
  }
});

/** Verify the workspace revision before and after testing, then submit the review. */
const verify = Effect.fn(function* (
  host: GuidedHost,
  run: Run,
  work: Extract<
    Work,
    {
      /** Supply work awaiting verification of a captured workspace revision. */
      _tag: "verify";
    }
  >,
  lease: Lease,
) {
  yield* requireUnchangedRevisionForVerdict(host, lease, work.revision);

  const target = yield* targetFor(run, work);

  // Recall before the checking phase, which no later step can leave by repeating the check.
  const operation = yield* Effect.fromResult(recallOperation(host, run.definition));

  const pending = yield* saveGuided(run.ticket, checking(work));

  /** Ask the host to test the selected target using the generated plan and any saved tool. */
  function testTarget() {
    return host.test(testPlan(run, work, target), operation);
  }

  const observations = yield* Effect.tryPromise({
    try: testTarget,
    catch: reportUncertainOutcome,
  });

  // A check may not publish a verdict on files it modified.
  yield* requireUnchangedRevisionForVerdict(host, lease, work.revision);

  /** Build a review report from the test observations and selected target. */
  function reviewObservations() {
    return review(run, work, target, observations);
  }

  /** Report an evidence failure when reviewing test observations throws an error. */
  function invalidEvidence() {
    return new Blocked({
      reason: "Evidence",
    });
  }

  const report = yield* Effect.try({
    try: reviewObservations,
    catch: invalidEvidence,
  });

  const decision = yield* finishGuidedReview(
    pending.ticket,
    report,
    host.authority,
    /** Recheck the launch snapshot against current policy using the prior attempt count. */
    function isReviewStillPermitted() {
      return permitted(run.definition.snapshot, host.policy(), work.attempt - 1);
    },
  );
  if (decision.accepted) {
    return decision.run;
  }

  yield* retireCommitted(host, decision.run);

  return yield* denied;
});

/** Create a guided progress reader and writer using the supplied SQL client. */
function store(sql: SqlClient.SqlClient) {
  /** Read the run identified by this ticket from the bound journal. */
  function read(ticket: Ticket) {
    return loadGuided(ticket).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.mapError(reportUncertainOutcome),
    );
  }

  /** Commit the supplied progress under the current ticket. */
  function save(ticket: Ticket, progress: Run["progress"]) {
    return saveGuided(ticket, progress).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.mapError(reportUncertainOutcome),
    );
  }

  return GuidedWriter.of({
    read,
    save,
  });
}

/** Name the actor whose access to the inputs counts: the one who started the run, not the caller. */
function inputPrincipal({ ticket, definition }: Run) {
  return {
    projectId: ticket.projectId,
    actorId: definition.command.actorId,
  };
}

/** Locate the stored object of a frozen input under its owner. */
function inputReference({ ownerId, digest }: ManifestEntry): Reference {
  return {
    ownerId,
    digest,
  };
}

/** The content still has the size, the digest and the type that the launch froze. */
function isFrozenContent(bytes: Uint8Array, { size, digest, type }: ManifestEntry) {
  return bytes.byteLength === size && sha256(bytes) === digest && detectInputType(bytes) === type;
}

/** Treat missing, corrupt and closed content alike. */
function withoutContent() {
  return Effect.succeed(undefined);
}

/** Create a reader for the inputs of one run that reads with the access of its starting actor. */
function inputReader(sql: SqlClient.SqlClient, run: Run) {
  const principal = inputPrincipal(run);

  /** Read one input again. Only a storage without an answer fails, and it names no reason. */
  function read(entry: ManifestEntry) {
    /** Keep the content only when it is what the approver was shown. */
    function keepFrozen(bytes: Uint8Array) {
      return isFrozenContent(bytes, entry) ? bytes : undefined;
    }

    return readArtifact(principal, inputReference(entry)).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.map(keepFrozen),
      Effect.catchTag("EvidenceUnavailable", withoutContent),
      Effect.mapError(reportUncertainOutcome),
    );
  }

  return InputReader.of({
    read,
  });
}

/** Read the selection that the run saved before its prompt, if the run is at that phase. */
function savedSelection({ progress }: Run) {
  return progress._tag === "send" ? progress.delivery : undefined;
}

/**
 * List the stored objects that a prompt of this run carries.
 * @returns No objects for a run without inputs, or nothing when no saved selection permits a prompt.
 */
function promptArtifacts(run: Run): readonly Reference[] | undefined {
  const { inputs } = run.definition;

  if (!inputs) {
    return [];
  }

  const delivery = savedSelection(run);

  if (!delivery) {
    return undefined;
  }

  if (delivery.missing.length > 0) {
    return undefined;
  }

  const { sent } = delivery;

  /** The prompt carries this input. */
  function isSent({ digest }: ManifestEntry) {
    /** The selection names the same content. */
    function namesContent(part: (typeof sent)[number]) {
      return part.digest === digest;
    }

    return sent.some(namesContent);
  }

  return inputs.filter(isSent).map(inputReference);
}

/** Prove inside the transaction of the claim that the actor may still read what the prompt carries. */
const canReadInputs = Effect.fn(function* (run: Run) {
  const artifacts = promptArtifacts(run);

  if (!artifacts) {
    return false;
  }

  // The reason of a failed proof stays here, because it could name the content.
  return yield* Effect.isSuccess(requireReadable(inputPrincipal(run), artifacts));
});

/** Return the saved binding only when its executor is unchanged and the host explicitly permits advancement. */
function advanceableBinding(host: GuidedHost, run: Run) {
  const recalled = Result.getOrNull(recallExecutor(host, run.definition));

  if (!recalled) {
    return undefined;
  }

  return host.allow(run.ticket, "advance") === true ? recalled.binding : undefined;
}

/** Return true only when the recorded executor is unchanged and the host explicitly permits advancement. */
function canAdvance(host: GuidedHost, run: Run) {
  return advanceableBinding(host, run) !== undefined;
}

/**
 * Distinguish denied advancement or unreadable inputs from checkout hold failure, returning no
 * refusal on success.
 */
const checkTarget = Effect.fn(function* (
  host: GuidedHost,
  run: Run,
  lease: Lease,
  attempt: number,
) {
  if (!canAdvance(host, run)) {
    return "access" as const;
  }

  // The proof locks the inputs until the claim commits, so no revocation can come in between.
  if (!(yield* canReadInputs(run))) {
    return "access" as const;
  }

  const held = yield* Effect.isSuccess(holdForSubmission(host.project, lease, attempt));

  return held ? undefined : ("checkout" as const);
});

/** Report prompt refusals caused by access restrictions, policy violations, or changed authorization. */
function promptRefusal(host: GuidedHost, run: Run, attempt: number, revision: bigint) {
  const binding = advanceableBinding(host, run);

  if (!binding) {
    return "access" as const;
  }

  const policy = host.policy();

  const submittable = canSubmit(binding, policy.capabilities);

  /** Policy disallows the plan for this attempt or no longer grants a saved requirement. */
  function policyOrCapabilitiesBlockSubmission() {
    return !permitted(run.definition.snapshot, policy, attempt - 1) || !submittable;
  }

  if (policyOrCapabilitiesBlockSubmission()) {
    return "policy" as const;
  }

  // Authority and capabilities must have been valid together from negotiation to this claim.
  return host.authorizationRevision() === revision ? undefined : ("stale" as const);
}

/**
 * Claim pending prompts subject to authority, input, checkout, policy, and authorization revision
 * checks.
 * @param host Host whose current authority and policy decide the claim.
 * @param run Run whose pending prompt is claimed.
 * @param lease Checkout that the prompt will work in.
 * @param revision Authorization revision that the prompt was negotiated under.
 * @returns An effect yielding whether the prompt may be sent.
 */
const claimPrompt = Effect.fn(function* (
  host: GuidedHost,
  run: Run,
  lease: Lease,
  revision: bigint,
) {
  if (run.progress._tag !== "send") {
    return false;
  }

  const { attempt } = run.progress;

  const inspect = canAdvance(host, run)
    ? checkTarget(host, run, lease, attempt)
    : Effect.succeed("access" as const);

  return yield* claimGuided(run.ticket, host.authority, {
    inspect,

    /** Reassess prompt refusal using the authorization revision captured before negotiation. */
    refusal: () => promptRefusal(host, run, attempt, revision),
  });
});

/** Claim the prompt using the supplied SQL client, treating failures as unknown outcomes. */
function submissionGuard(
  host: GuidedHost,
  run: Run,
  lease: Lease,
  revision: bigint,
  sql: SqlClient.SqlClient,
) {
  /** Report an unknown runtime outcome when the prompt claim fails. */
  function reportUnknownClaimOutcome() {
    return unknownOutcome;
  }

  return claimPrompt(host, run, lease, revision).pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
    Effect.mapError(reportUnknownClaimOutcome),
  );
}

/** Supply a guided work item that the runtime can advance. */
type RuntimeWork = Parameters<typeof advanceRuntime>[1];

/** Report whether the binding or an unopened attempt already rules out another original operation. */
function hasKnownOperation({ definition }: Run, work: RuntimeWork) {
  return definition.bindings !== undefined || work._tag === "open";
}

/** Require one matching OpenCode record before a run without bindings touches its started operation. */
const requireOriginalOperation = Effect.fn(function* (
  host: GuidedHost,
  run: Run,
  work: RuntimeWork,
) {
  if (hasKnownOperation(run, work)) {
    return;
  }

  const target = yield* targetFor(run, work);

  const records = yield* savedOperations(host.executors, target);

  const expected = {
    operationId: target.operationId,
    session: "session" in work ? work.session : null,
  };

  // Observing the wrong session could finish the run with someone else's result.
  if (classifyLegacy(expected, records) !== "unambiguous") {
    return yield* uncertain;
  }
});

/** Name the checkout of a lease as an executor expects it. */
function placeOf({ path, identity }: Lease): Place {
  return {
    directory: path,
    workspace: identity,
  };
}

/** Everything that leads to the native requests of one session. It grants no access to them. */
export type DecisionTarget = {
  /** Receive the executor that the run was approved with. It may offer no decisions. */
  readonly executor: Registration<Executor>;

  /** Receive the operation that opened the session. */
  readonly target: Target;

  /** Receive the checkout in which the session works. */
  readonly place: Place;

  /** Receive the native session. */
  readonly session: string;

  /** Receive the operation that the run was granted. */
  readonly grant: Work["grant"];

  /** Receive the digest of the plan that the run works under. */
  readonly planDigest: Ticket["digest"];
};

/**
 * Find the session whose native requests a client may see. Nothing is started, and the run stays as
 * it is. A run that is being stopped still has its session, so the caller must check the phase
 * before it sends a reply. A damaged run fails with the decoding error of its target.
 * @param host Host whose registered executors are searched.
 * @param run Run as it was loaded. The caller has checked the access to it.
 * @returns The target, or nothing without a session or without the unchanged executor.
 */
export const decisionTarget = Effect.fn(function* (host: GuidedHost, run: Run) {
  const { definition, progress, ticket } = run;

  // A finished run keeps no session either, so this covers every phase that has nothing to ask.
  if (!("session" in progress)) {
    return undefined;
  }

  const recalled = Result.getOrNull(recallExecutor(host, definition));

  if (!recalled) {
    return undefined;
  }

  const found: DecisionTarget = {
    executor: recalled.executor,
    target: yield* targetFor(run, progress),
    place: placeOf(restoreLease(definition, progress.lease)),
    session: progress.session,
    grant: progress.grant,
    planDigest: ticket.digest,
  };

  return found;
});

/** Advance runtime work in the active checkout with policy capabilities and guarded submissions. */
const runSession = Effect.fn(function* (
  host: GuidedHost,
  run: Run,
  work: RuntimeWork,
  lease: Lease,
  { policy, revision }: CurrentPolicy,
) {
  yield* withActiveCheckout(
    host.project,
    lease,
    /** Perform no checkout work and return no value. */
    async function leaveCheckoutUntouched() {
      return undefined;
    },
  );

  const { binding, executor } = yield* Effect.fromResult(recallExecutor(host, run.definition));

  yield* requireOriginalOperation(host, run, work);

  const sql = yield* SqlClient.SqlClient;

  const permit = submissionGuard(host, run, lease, revision, sql);

  const layer = executor.implementation.bind(placeOf(lease), permit);

  /** Authority, access and policy are still those that this step was admitted with. */
  function isCurrent() {
    return host.authorizationRevision() === revision;
  }

  const terms = {
    needs: binding,
    support: executor.support,
    granted: policy.capabilities,
    isCurrent,
  };

  return yield* advanceRuntime(run, work, terms).pipe(
    Effect.provideService(GuidedWriter, store(sql)),
    Effect.provideService(InputReader, inputReader(sql, run)),
    Effect.provide(layer),
  );
});

/** Capture revisions, verify work, or advance sessions; treat ongoing checks as uncertain. */
const advanceWork = Effect.fn(function* (
  host: GuidedHost,
  run: Run,
  work: Work,
  current: CurrentPolicy,
) {
  const lease = restoreLease(run.definition, work.lease);

  switch (work._tag) {
    case "checking":
      return yield* uncertain;
    case "capture": {
      const revision = yield* archive(host.project, lease);

      return yield* saveGuided(run.ticket, awaitingCheck(work, revision));
    }
    case "verify":
      return yield* verify(host, run, work, lease);
    default:
      return yield* runSession(host, run, work, lease, current);
  }
});

/** Allocate only when the run may later open the session that its unproven requirements need. */
const startWork = Effect.fn(function* (
  host: GuidedHost,
  run: Run,
  grant: Work["grant"],
  { policy }: CurrentPolicy,
) {
  const { binding, executor } = yield* Effect.fromResult(recallExecutor(host, run.definition));

  // Without this grant the open step would refuse anyway, after a worktree already exists.
  if (!canPrepare(binding, executor.support, policy.capabilities)) {
    return yield* denied;
  }

  return yield* provision(host, run, grant);
});

/** Continue without a source when the start named no issue. A damaged record stays a failure. */
function withoutSource(error: RunSourceRefused) {
  return error.reason === "Absent" ? Effect.succeed(undefined) : Effect.fail(error);
}

/** Load the captured issue of an execution, or nothing if its start named none. */
export function findRunSource(key: Key) {
  return loadRunSource(key).pipe(Effect.catchTag("RunSourceRefused", withoutSource));
}

/** The host hides the issue or one of its comments from a part of the readers. */
function isRestricted(error: IssueRefusal) {
  return error._tag === "IssueRefused" && error.reason === "Restricted";
}

/** The reference has the right form, but selects no single configured repository. */
function namesNoRepository(error: IssueRefusal) {
  return (
    error._tag === "ReferenceRejected" &&
    (error.reason === "Unregistered" || error.reason === "Conflict")
  );
}

/**
 * The account or its access does not permit the read of the repository, or the configuration does
 * not name the repository (any more).
 */
export function deniesRepository(error: IssueRefusal) {
  // Treat an unknown alias like a closed repository, so that no answer tells which aliases exist.
  return (
    error._tag === "AccessDenied" || error._tag === "RepositoryDenied" || namesNoRepository(error)
  );
}

/**
 * The caller may not read a stored issue any more. Its repository is closed to the caller, or the
 * host hides the issue itself.
 */
export function deniesIssue(error: IssueRefusal) {
  return deniesRepository(error) || isRestricted(error);
}

/** Describe an issue whose content was not compared and whose brief was not read. */
function uncheckedStanding(access: IssueStanding["access"]): IssueStanding {
  return {
    access,
    content: "unchecked",
    open: {
      conflicts: 0,
      questions: 0,
      unreviewedComments: 0,
    },
  };
}

/** Tell an ended access from a check without an answer. Neither says anything about the content. */
export function refusedStanding(error: IssueRefusal) {
  return uncheckedStanding(deniesIssue(error) ? "denied" : "unknown");
}

/** Report an access that the host confirmed. */
function confirmedStanding() {
  return uncheckedStanding("granted");
}

/**
 * Verify the access to a captured issue by its header alone. An approval needs more, because the
 * content is not compared.
 */
export function confirmStanding(issues: IssueSource, source: SavedIssue) {
  return issues.confirm(source).pipe(
    Effect.match({
      onFailure: refusedStanding,
      onSuccess: confirmedStanding,
    }),
  );
}

/** These steps give work to the agent. Every other one observes, keeps or stops what exists. */
function handsOffWork({ progress }: Run) {
  return progress._tag === "ready" || progress._tag === "open" || progress._tag === "send";
}

/** Ask for the actor who started the run, because the run works with the access of that actor. */
function openRunIssues({ issues }: GuidedHost, { ticket, start }: Run) {
  return issues?.({
    projectId: ticket.projectId,
    actorId: start.actorId,
  });
}

/** Record a refused handoff on its own, so that the refusal of the step does not remove the row. */
function recordRefusedHandoff({ ticket, start }: Run, grant: Work["grant"]) {
  const { projectId, runId, executionId } = ticket;

  return denyHandoff({
    projectId,
    runId,
    executionId,
    actorId: start.actorId,
    operationId: grant,
  }).pipe(Effect.mapError(reportUncertainOutcome));
}

/**
 * Require the record with this `sourceDigest`, which the host was asked about, because it can be
 * replaced, emptied or lost while the host and the authority answer. One gap stays open: a removal
 * or replacement between this look and the prompt has the effect of one right after the prompt.
 */
const requireSameSource = Effect.fn(function* (run: Run, sourceDigest: string) {
  const current = yield* findRunSource(run.ticket).pipe(Effect.mapError(reportUncertainOutcome));
  if (current?.digest !== sourceDigest) {
    return yield* uncertain;
  }
});

/**
 * Fail with `Denied`, after an audit row, once the actor who started the run may not read its issue
 * any more. Fail with `Uncertain` if the record or the access cannot be confirmed, or if that row
 * cannot be written. Otherwise return the digest of the record that the host was asked about, or
 * nothing if the step hands off no work or the run has no record.
 */
const admitHandoff = Effect.fn(function* (host: GuidedHost, run: Run, grant: Work["grant"]) {
  if (!handsOffWork(run)) {
    return undefined;
  }

  const stored = yield* findRunSource(run.ticket).pipe(Effect.mapError(reportUncertainOutcome));
  if (!stored) {
    return undefined;
  }

  const issues = openRunIssues(host, run);
  if (!issues) {
    return yield* uncertain;
  }

  const verdict = judgeIssueStep("handoff", yield* confirmStanding(issues, stored.source));
  if (verdict === "denied") {
    yield* recordRefusedHandoff(run, grant);

    return yield* denied;
  }

  // A check without an answer is no refusal, so it leaves no row in the audit.
  if (verdict !== "allow") {
    return yield* uncertain;
  }

  return stored.digest;
});

/** Name the expected errors of an admission. */
type AdmissionError = Effect.Error<ReturnType<typeof admitHandoff>>;

/** Name the end of an admission. A success can hold the digest of the admitted record. */
type AdmissionExit = Exit.Exit<Effect.Success<ReturnType<typeof admitHandoff>>, AdmissionError>;

/** Tell an end that holds an interruption or a defect, also beside an expected error. */
function isInterruptedOrBroken(cause: Cause.Cause<AdmissionError>) {
  return Cause.hasInterrupts(cause) || Cause.hasDies(cause);
}

/** Let the policy check save a withdrawal of the approval. Pass its error on and drop its policy. */
const saveWithdrawal = Effect.fn(function* (host: GuidedHost, run: Run) {
  yield* currentPolicy(host, run);
});

/**
 * End a step that failed with an expected error. It keeps this error, unless the policy check fails
 * too and replaces it.
 */
const endFailedStep = Effect.fn(function* (
  host: GuidedHost,
  run: Run,
  cause: Cause.Cause<AdmissionError>,
) {
  // Without this check, a withdrawal is forgotten once the authority returns.
  yield* saveWithdrawal(host, run);

  return yield* Effect.failCause(cause);
});

/** End an interrupted or broken step as it ended, whatever the policy check answers. */
const endStoppedStep = Effect.fn(function* (
  host: GuidedHost,
  run: Run,
  cause: Cause.Cause<AdmissionError>,
) {
  // Only what the check saves matters here. Its failure must not replace the end of the step.
  yield* Effect.exit(saveWithdrawal(host, run));

  return yield* Effect.failCause(cause);
});

/**
 * Let an admitted step go on with the current policy, unless the policy refuses it or the record
 * with this `sourceDigest` changed. Without a `sourceDigest` there is no record to compare.
 */
const continueAdmittedStep = Effect.fn(function* (
  host: GuidedHost,
  run: Run,
  sourceDigest?: string,
) {
  const current = yield* currentPolicy(host, run);

  // The policy check can take long, so the look at the record comes last.
  if (sourceDigest !== undefined) {
    yield* requireSameSource(run, sourceDigest);
  }

  return current;
});

/**
 * Ask the current policy once after every end of the admission. A success returns the policy that
 * the check read if the record is still the admitted one, and every other end ends the step.
 */
const endAdmission = Effect.fn(function* (host: GuidedHost, run: Run, exit: AdmissionExit) {
  if (exit._tag === "Success") {
    return yield* continueAdmittedStep(host, run, exit.value);
  }

  const { cause } = exit;

  if (isInterruptedOrBroken(cause)) {
    return yield* endStoppedStep(host, run, cause);
  }

  return yield* endFailedStep(host, run, cause);
});

/**
 * Admit the handoff, then ask the current policy whatever the issue host answered, and return the
 * policy that the rest of the step decides with. The check saves a withdrawal of the approval. Its
 * error replaces an error of the admission, but no interruption and no defect. After an admission
 * the step also requires the admitted record again and fails with `Uncertain` if it changed.
 *
 * An interruption that arrives after the admission waits for the policy check and for this look at
 * the record. The step can then end with the error of either, or with the earlier error of the
 * admission, beside the interruption.
 */
const admitHandoffUnderPolicy = Effect.fn(function* (
  host: GuidedHost,
  run: Run,
  grant: Work["grant"],
) {
  /** Ask the policy after the host, then pass it on or end the step. */
  function end(exit: AdmissionExit) {
    return endAdmission(host, run, exit);
  }

  // If a withdrawal is not saved, the old approval counts again once the authority returns. So the
  // check follows every end of the admission, and no interruption reaches it.
  return yield* Effect.uninterruptibleMask(
    /** Let an interruption reach the admission, but nothing after it. */
    function admitThenCheck(restore) {
      const admission = restore(admitHandoff(host, run, grant));

      // A finalizer would combine a failure of the check with the end of the admission.
      return Effect.flatMap(Effect.exit(admission), end);
    },
  );
});

/** Retire committed work or advance one authorized step at the current cursor. */
const advanceCurrentTicket = Effect.fn(function* (host: GuidedHost, run: Run, ticket: Ticket) {
  const { progress } = run;

  if (!("grant" in progress)) {
    yield* retireCommitted(host, run);

    return ticket;
  }

  if (progress._tag === "paused") {
    return ticket;
  }

  if (progress._tag === "allocating") {
    return yield* uncertain;
  }

  // The policy check runs before executor and tool are recalled, so neither can keep a withdrawal
  // from being saved. It follows the issue host, because that host can answer slowly.
  const current = yield* admitHandoffUnderPolicy(host, run, progress.grant);

  // Check before allocation: a run without its executor or tool must not gain a worktree.
  yield* requireExecutorAndTool(host, run);

  const next =
    progress._tag === "ready"
      ? yield* startWork(host, run, progress.grant, current)
      : yield* advanceWork(host, run, progress, current);

  yield* retireCommitted(host, next);

  return next.ticket;
});

/** Execute at most one committed intent. Replayed steps first discover any newer cursor. */
export const stepGuided = Effect.fn(function* (host: GuidedHost, input: unknown) {
  const sql = yield* SqlClient.SqlClient;
  if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) {
    return yield* uncertain;
  }

  const ticket = yield* S.decodeUnknownEffect(Ticket, strict)(input);

  const key = yield* access(host, ticket, "advance");

  const run = yield* loadGuided(key);

  /** The stored digest differs or the stored cursor trails the requested cursor. */
  function digestDiffersOrCursorLags() {
    return run.ticket.digest !== ticket.digest || run.ticket.cursor < ticket.cursor;
  }

  if (digestDiffersOrCursorLags()) {
    return yield* drift;
  }

  if (run.ticket.cursor !== ticket.cursor) {
    return run.ticket;
  }

  return yield* advanceCurrentTicket(host, run, ticket);
});

/** Stop at an unchanged cursor until a new decision arrives. */
function decideNextStep(current: Ticket, ticket: Ticket): NextStep<Ticket> {
  if (ticket.cursor === current.cursor) {
    return undefined;
  }

  return continueWith(ticket);
}

/** Register before DBOS.launch. One invocation drains available work to the next wait. */
export function registerGuided(
  host: GuidedHost,
  execute: (step: ReturnType<typeof stepGuided>) => Promise<Ticket>,
) {
  /** Keep private guided failures out of the durable DBOS history. */
  async function executeStep(ticket: Ticket) {
    try {
      return await execute(stepGuided(host, ticket));
    } catch {
      // DBOS persists failures; never include connection details or provider payloads.
      throw Error("Guided step blocked; reconcile the committed cursor");
    }
  }

  /** Resume this registration with the original step payload and cursor policy. */
  async function run(initial: Ticket) {
    return runWorkflow(initial, executeStep, decideNextStep);
  }

  return DBOS.registerWorkflow(run, {
    name: "tessera-guided-v1",
  });
}
