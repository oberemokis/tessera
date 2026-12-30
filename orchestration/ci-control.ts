import { Effect, Result, Schema as S } from "effect";
import type { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import { Blocked } from "../core/guided.ts";
import {
  decodeHostIntent,
  type HostEvidence,
  type HostIntent,
  type HostReceipt,
  type HostState,
  type Ticket,
} from "../core/host-operation.ts";
import { identityOf, type RepositoryBinding } from "../core/repository.ts";
import { sha256 } from "../digest.ts";
import { AccessDenied } from "../policies/access.ts";
import {
  CiAction,
  decisionFor,
  definitionRefusal,
  gateOf,
  requestRefusal,
  supportOf,
  unadoptedSupport,
  type ApprovedRun,
  type CiDecision,
  type CiGate,
  type CiReason,
  type CiRequest,
  type CiRun,
  type CiStart,
  type CiSupport,
  type CiTarget,
  type HostRun,
} from "../policies/ci-control.ts";
import { type ExpectedCaller, hostInputDigest } from "../policies/host-write.ts";
import {
  ciPayload,
  type CiProvider,
  type CiTerms,
  type CiWorkflow,
  type WantedWorkflow,
} from "../runtime/ci-control.ts";
import {
  readWithSaved,
  writeWithSaved,
  type ReadRefusal,
  type RepositoryApi,
  type RepositoryReading,
  type RepositoryRefusal,
  type VerifiedRead,
  type VerifiedWrite,
} from "../runtime/repository-host.ts";
import {
  deliverWrite,
  inspectBetweenReads,
  sendPrepared,
  settledFacts,
  storedFact,
  type DeliveryServices,
  type HostWrite,
  type StoredFact,
  type WriteProgress,
} from "./host-delivery.ts";
import {
  checkReads,
  type HostAttempt,
  type HostCommand,
  type HostFailure,
  type KeepAccepted,
} from "./host-operation.ts";

/** Receive one stored operation before its intent is validated. */
export type StoredOperation = {
  /** Supply the current version with the state and the receipt. */
  readonly ticket: Ticket;

  /** Supply the stored intent as the database holds it. */
  readonly intent: unknown;

  /** Supply the effect of an accepted answer, which can be known while the outcome is open. */
  readonly accepted:
    /** The host accepted the start and named this attempt. */
    | string
    /** No accepted answer is proven. */
    | null;
};

/**
 * Supply everything that a CI action trusts. No field comes from a request. The shared services
 * supply the store, both checks, the hosts and the reader of each repository.
 */
export type CiServices = DeliveryServices & {
  /** Map each installation to its wire format. It enables nothing. */
  readonly providers: ReadonlyMap<string, CiProvider>;

  /** List the recorded decisions of the owner. Without one no action is available. */
  readonly decisions: readonly CiDecision[];

  /** List the stored CI operations of one run in the order of their creation. */
  readonly operations: (
    projectId: string,
    runId: string,
  ) => Effect.Effect<
    readonly StoredOperation[],
    /** The database fails. */
    | SqlError
    /** The step runs inside a transaction, or a stored operation is damaged. */
    | Blocked,
    SqlClient.SqlClient
  >;
};

/** Select what decides about an action before any request to a host. */
type PlanServices = Pick<
  CiServices,
  /** List the recorded decisions of the owner. */
  | "decisions"
  /** Map each installation to its wire format. */
  | "providers"
>;

/** Receive what an approval of a CI action covers. */
export type CiPlan = {
  /** Describe the action as a host operation. */
  readonly intent: HostIntent;

  /** Supply the exact bytes that the intent names by their digest. */
  readonly payload: Uint8Array;
};

/** Receive what is known about an action after one call. */
export type CiReceipt = StoredFact & {
  /** Name the action. */
  readonly action: CiAction;

  /** Say what is known about the action. */
  readonly result:
    /** The host started a run for this operation. */
    | "published"
    /** The action of this operation had no effect. */
    | "refused"
    /** The host may have started a run. Nothing is sent again. */
    | "uncertain";

  /** Name the reason for a refusal that this call saw. */
  readonly reason:
    /** The action was refused for this reason. */
    | CiReason
    /** The action is not refused, or this call saw no reason. */
    | null;

  /** Identify the operation behind a started run. */
  readonly operationId:
    /** This operation started the run. */
    | Ticket["operationId"]
    /** No run is attributed to the operation. */
    | null;

  /** Name the attempt that the operation started. */
  readonly hostRun:
    /** The host named this attempt in its answer. */
    | (HostRun & {
        /** Supply the commit that the host showed right after the start. */
        readonly revision:
          /** The host showed this commit. */
          | string
          /** The run was not read after its start. */
          | null;
      })
    /** No run is attributed to the operation. */
    | null;
};

/** Receive what an action would meet now. */
export type CiPreview = {
  /** Receive the first reason against the action. */
  readonly reason:
    /** The action would be refused for this reason. */
    | CiReason
    /** Every check passes. */
    | null;

  /** List every action with the reason against it. The list is empty for a malformed request. */
  readonly support: readonly CiSupport[];

  /** Receive the terms that an approval of the request must name. */
  readonly terms:
    /** The request gives a valid intent with these terms. */
    | {
        /** Name the action. */
        readonly action: string;

        /** Name the alias of the repository. */
        readonly target: string;

        /** Name the candidate, which is the approved commit of a start. */
        readonly candidate: string;

        /** Supply the digest of every input of the operation. */
        readonly inputDigest: string;
      }
    /** The request gives no valid intent. */
    | null;
};

/** Receive one stored operation together with what the host shows now. */
export type CiObservation = {
  /** Identify the operation. */
  readonly operationId: Ticket["operationId"];

  /** Name the action. */
  readonly action: CiAction;

  /** Say what is known about the effect of the operation. */
  readonly state: HostState;

  /** Receive what the approval was about. */
  readonly approved: {
    /**
     * Receive the branch that the present decision permits for the workflow. The store holds only a
     * digest of the approved branch, so a later change of the decision changes this value.
     */
    readonly ref:
      /** The present decision names this branch. */
      | string
      /** No present decision names the workflow. */
      | null;

    /** Receive the approved commit, which the store holds. */
    readonly revision:
      /** The approval of a start names this commit. */
      | string
      /** The action names no commit. */
      | null;
  };

  /** Receive the attempt that the operation started. */
  readonly run:
    /** The host shows this attempt. */
    | CiRun
    /** No attempt is known, or it could not be read. */
    | null;

  /** Say what the attempt proves about the approved commit. */
  readonly gate: CiGate;
};

/** Identify who reads now, who can differ from the one who started, and which run of Tessera. */
export type CiReader = ExpectedCaller &
  Pick<
    HostIntent,
    /** Identify the run of Tessera. */
    "runId"
  >;

/** Receive every CI operation of one run of Tessera. */
export type CiObservations = {
  /** List the operations in the order of their creation. */
  readonly operations: readonly CiObservation[];
};

/** Name what selects the decision of a start. */
type WantedStart = Pick<
  CiStart,
  /** Identify the project whose policy governs the start. */
  | "projectId"
  /** Supply the repository and the account. */
  | "destination"
  /** Supply the identifier of the workflow. */
  | "workflowId"
>;

/** Name a branch together with the commit that the approver saw at it. */
type BranchTarget = Extract<
  CiTarget,
  {
    /** Select a branch. */
    readonly kind: "branch";
  }
>;

/** Hold one planned action together with the services that carry it out. */
type PlannedCi = {
  /** Supply the request behind the plan. */
  readonly request: CiRequest;

  /** Supply what the approval covers. */
  readonly plan: CiPlan;

  /** Keep the workflow that the plan names, because its decision can change during the call. */
  readonly workflow:
    /** The plan starts this workflow. */
    | WantedWorkflow
    /** The action starts no workflow. */
    | null;

  /** Supply the trusted configuration, credentials, decisions and checks. */
  readonly services: CiServices;
};

/** Hold a start that matches its recorded decision. */
type RoutedStart = Pick<
  PlannedCi,
  /** Supply what the approval covers. */
  | "plan"
  /** Supply the trusted configuration, credentials, decisions and checks. */
  | "services"
> & {
  /** Supply the requested start. */
  readonly request: CiStart;

  /** Supply the branch and its approved commit. */
  readonly target: BranchTarget;

  /** Supply the decision of the workflow. */
  readonly decision: CiDecision;

  /** Supply the wire format of the installation. */
  readonly provider: CiProvider;
};

/** Read from the verified destination, whether or not the work may also write to it. */
type Contact = {
  /** Read below the API root. */
  readonly api: RepositoryApi;

  /** List the configured path segments of the destination. */
  readonly path: readonly string[];
};

/** Hold one stored operation after every part of it was validated. */
type CiOperation = {
  /** Supply the current version. */
  readonly ticket: Ticket;

  /** Supply the stored intent. */
  readonly intent: HostIntent;

  /** Name the action. */
  readonly action: CiAction;

  /** Name the attempt that the operation started. */
  readonly started:
    /** The stored receipt names this attempt, or the accepted answer while no receipt is stored. */
    | ApprovedRun
    /** Neither a receipt nor an accepted answer is stored. */
    | null;
};

/** Number the attempt that a start creates. Only a retry gives a run a higher number. */
const firstAttempt = 1;

/**
 * Match a stored effect ID, which names a run and one attempt. The length of the number keeps it
 * within the integers that a number represents exactly.
 */
const effectPattern = /^([A-Za-z0-9_-]{1,128})\/([1-9][0-9]{0,14})$/u;

/** Match the locator of a start, which ends with the identifier of the workflow. */
const workflowPattern = /^ci\/workflow\/([^/]+)$/u;

/** Validate the action of a stored intent, whose schema accepts the name of any write. */
const decodeAction = S.decodeUnknownResult(CiAction);

/** Name one attempt of a run in the form of a stored effect ID. */
function effectIdOf({ id, attempt }: HostRun) {
  return `${id}/${attempt}`;
}

/** Read the attempt that an effect ID names, or nothing for any other form. */
function attemptIn(effectId: string): HostRun | undefined {
  const [, id, attempt] = effectPattern.exec(effectId) ?? [];

  if (id === undefined) {
    return undefined;
  }

  return {
    id,
    // Both groups match together, so an ID never comes without its number.
    attempt: Number(attempt),
  };
}

/** Name one workflow. */
function workflowLocator(workflowId: string) {
  return `ci/workflow/${workflowId}`;
}

/** Read the workflow that a locator names, or nothing for the locator of another action. */
function workflowIn(locator: string) {
  const [, workflowId] = workflowPattern.exec(locator) ?? [];

  return workflowId;
}

/** Find the present decision of a workflow. Without a provider no decision counts. */
function recordedDecision(
  { projectId, destination, workflowId }: WantedStart,
  { decisions, providers }: PlanServices,
):
  /** This decision names the workflow. */
  | CiDecision
  /** No decision names the workflow, or the installation has no provider. */
  | undefined {
  const provider = providers.get(destination.binding.adapter);

  if (provider === undefined) {
    return undefined;
  }

  const found = decisionFor(
    "ci.run",
    projectId,
    destination,
    decisions,
    provider.limits,
    workflowId,
  );

  return Result.isSuccess(found) ? found.success : undefined;
}

/** Name the wanted workflow with the path and the digest of its decision. */
function wantedWorkflow(request: CiStart, services: PlanServices): WantedWorkflow {
  const recorded = recordedDecision(request, services)?.workflow;

  return {
    id: request.workflowId,
    path: recorded?.path ?? null,
    digest: recorded?.digest ?? null,
  };
}

/** Collect everything that the bytes of an action name. */
function termsOf(request: CiRequest, services: PlanServices): CiTerms {
  const repository = identityOf(request.destination);

  if (request.action === "ci.run") {
    return {
      action: request.action,
      repository,
      workflow: wantedWorkflow(request, services),
      target: request.target,
      inputs: request.inputs,
    };
  }

  if (request.action === "ci.retry") {
    return {
      action: request.action,
      repository,
      hostRun: request.hostRun,
      scope: request.scope,
    };
  }

  return {
    action: request.action,
    repository,
    hostRun: request.hostRun,
  };
}

/** Describe the part of the intent that depends on the action. */
function actionFacts(request: CiRequest) {
  if (request.action === "ci.run") {
    const { revision } = request.target;

    return {
      sourceRevision: revision,
      locator: workflowLocator(request.workflowId),
      candidate: revision,
    };
  }

  const { id, attempt } = request.hostRun;

  return {
    sourceRevision: null,
    locator: `ci/run/${id}/attempt/${attempt}`,
    candidate: `${id}-${attempt}`,
  };
}

/** Plan an action whose bytes name the given terms. */
function planTerms(request: CiRequest, terms: CiTerms): Result.Result<CiPlan, CiReason> {
  const { projectId, actorId, requestId, runId, action, destination } = request;

  const payload = ciPayload(terms);

  const intent = decodeHostIntent({
    projectId,
    actorId,
    requestId,
    runId,
    action,
    source: destination,
    destination,
    // No host accepts a condition with these actions.
    expected: null,
    ...actionFacts(request),
    payloadDigest: sha256(payload),
  });

  if (Result.isFailure(intent)) {
    return Result.fail("inputs");
  }

  const plan: CiPlan = {
    intent: intent.success,
    payload,
  };

  return Result.succeed(plan);
}

/**
 * Plan one CI action without a host. A plan is no permission: it also describes an action that no
 * decision enables, because a refusal is audited under its intent.
 * @param request Requested action.
 * @param services Recorded decisions and wire formats.
 * @returns What the approval covers, or `"inputs"` for a request that gives no valid intent.
 */
export function ciPlan(
  request: CiRequest,
  services: PlanServices,
): Result.Result<CiPlan, CiReason> {
  return planTerms(request, termsOf(request, services));
}

/** Plan a copy of a request together with the services that carry it out. */
function planCi(requested: CiRequest, services: CiServices): Result.Result<PlannedCi, CiReason> {
  // The caller can change its object while a host answers, but the approved start must stay.
  const request = structuredClone(requested);

  // Read the decision once, so that the bytes and the kept workflow cannot name different ones.
  const terms = termsOf(request, services);

  /** Add the request, its workflow and the services to its plan. */
  function withServices(plan: CiPlan): PlannedCi {
    return {
      request,
      plan,
      workflow: terms.action === "ci.run" ? terms.workflow : null,
      services,
    };
  }

  return Result.map(planTerms(request, terms), withServices);
}

/** Detect a decision that still names the definition of the plan. */
function isPlannedDefinition(
  planned: PlannedCi["workflow"],
  { workflow: { path, digest } }: CiDecision,
) {
  return planned !== null && planned.path === path && planned.digest === digest;
}

/** Collect what an accepted start needs. Every other request ends here at the latest. */
function routedStart(
  { request, plan, workflow, services }: PlannedCi,
  provider: CiProvider,
): Result.Result<RoutedStart, CiReason> {
  // The policy refuses each of these cases already, but its type does not say so.
  if (request.action !== "ci.run") {
    return Result.fail("attemptUnbound");
  }

  const { target } = request;

  if (target.kind !== "branch") {
    return Result.fail("exactCommit");
  }

  const decision = recordedDecision(request, services);

  if (decision === undefined) {
    return Result.fail("workflow");
  }

  // The owner can replace the decision while a host answers, but the approval names the first one.
  if (!isPlannedDefinition(workflow, decision)) {
    return Result.fail("definition");
  }

  const routed: RoutedStart = {
    request,
    plan,
    services,
    target,
    decision,
    provider,
  };

  return Result.succeed(routed);
}

/** Find the way to carry out an action, or the first reason against it. It asks no host. */
function routeOf(planned: PlannedCi): Result.Result<RoutedStart, CiReason> {
  const { request, services } = planned;

  const provider = services.providers.get(request.destination.binding.adapter);

  // Without a wire format nothing can be sent, so no decision can be in force either.
  if (provider === undefined) {
    return Result.fail("notAdopted");
  }

  const refusal = requestRefusal(request, services.decisions, provider.limits);

  return refusal === undefined ? routedStart(planned, provider) : Result.fail(refusal);
}

/** Detect a workflow that the host offers at the recorded path. */
function isOffered({ workflow }: CiDecision, { active, path }: CiWorkflow) {
  return active && path === workflow.path;
}

/** Judge the definition at the approved commit. */
function presentDefinitionRefusal(
  decision: CiDecision,
  definition:
    /** The commit contains the file with these bytes. */
    | Uint8Array
    /** The commit does not contain the file, or the account may not read it. */
    | null,
) {
  return definition === null ? "definition" : definitionRefusal(decision, definition);
}

/** Compare the present commit of the branch with the approved one. */
function branchRefusal(
  { revision }: BranchTarget,
  tip:
    /** The branch has this commit. */
    | string
    /** The repository has no such branch, or the account may not read it. */
    | null,
):
  /** The branch refuses the start for this reason. */
  | CiReason
  /** The branch is at the approved commit. */
  | undefined {
  if (tip === null) {
    return "ref";
  }

  return tip === revision ? undefined : "moved";
}

/** Find the first reason that the present host gives against a start. It writes nothing. */
function hostRefusal(
  { provider, decision, target }: RoutedStart,
  { api, path }: Contact,
): Effect.Effect<
  /** The host gives this reason against the start. */
  | CiReason
  /** The host shows exactly what was approved. */
  | undefined,
  ReadRefusal
> {
  return Effect.gen(
    /** Check the workflow, its definition and then the branch. */
    function* inspectHost() {
      const workflow = yield* provider.workflow(api, path, decision.workflow.id);

      if (!isOffered(decision, workflow)) {
        return "workflow";
      }

      const definition = yield* provider.definition(
        api,
        path,
        decision.workflow.path,
        target.revision,
      );

      const refusal = presentDefinitionRefusal(decision, definition);

      if (refusal !== undefined) {
        return refusal;
      }

      // The branch comes last, because it is what moves. The rest is fixed by the commit.
      return branchRefusal(target, yield* provider.tip(api, path, target.ref));
    },
  );
}

/** Describe a started run as the effect of the operation, before its commit is known. */
function evidenceOf(
  { plan }: RoutedStart,
  { binding }: VerifiedWrite,
  operationId: string,
  id: string,
): HostEvidence {
  const { locator, payloadDigest } = plan.intent;

  return {
    operationId,
    effectId: effectIdOf({
      id,
      attempt: firstAttempt,
    }),
    principalId: binding.principalId,
    repositoryId: binding.repositoryId,
    locator,
    revision: null,
    payloadDigest,
  };
}

/** Read the evidence of an accepted start, or nothing for any other answer. */
function evidenceIn({ answer }: WriteProgress): HostEvidence | undefined {
  if (answer === null) {
    return undefined;
  }

  return typeof answer === "string" ? undefined : answer;
}

/** Compare a run with the workflow and the repository of the start. The gate judges its commit. */
function isOfStart({ decision }: RoutedStart, { workflowId, repositoryId }: CiRun) {
  return workflowId === decision.workflow.id && repositoryId === decision.repositoryId;
}

/** Add the commit of a run to its evidence. A run of something else is no proof of this start. */
function identifiedAnswer(
  routed: RoutedStart,
  evidence: HostEvidence,
  run: CiRun,
): WriteProgress["answer"] {
  if (!isOfStart(routed, run)) {
    return "unknown";
  }

  return {
    ...evidence,
    revision: run.revision,
  };
}

/** Read the started attempt once. No failure of this read can remove the ID of the run. */
function identifyRun(
  routed: RoutedStart,
  { api, path }: Contact,
  progress: WriteProgress,
): Effect.Effect<void> {
  return Effect.gen(
    /** Look at the attempt that the answer names, and keep what the host shows. */
    function* identify() {
      const evidence = evidenceIn(progress);

      if (evidence === undefined) {
        return;
      }

      const started = attemptIn(evidence.effectId);

      if (started === undefined) {
        return;
      }

      const shown = yield* Effect.result(
        routed.provider.run(api, path, started.id, started.attempt),
      );

      // A failed read, also after a lost right, says nothing about the run that was started.
      if (Result.isSuccess(shown)) {
        progress.answer = identifiedAnswer(routed, evidence, shown.success);
      }
    },
  );
}

/** Store the ID of the started run if the progress holds one. Any other answer stores nothing. */
function keepStarted(progress: WriteProgress, keepAccepted: KeepAccepted): Effect.Effect<void> {
  return Effect.suspend(
    /** Read the progress only after the start has ended. */
    function keep() {
      const evidence = evidenceIn(progress);

      return evidence === undefined ? Effect.void : keepAccepted(evidence.effectId);
    },
  );
}

/**
 * Run all checks and start once if they pass. The progress receives the answer. The call tries to
 * store the ID of an accepted start before it reads the run.
 */
function startChecked(
  routed: RoutedStart,
  verified: VerifiedWrite,
  operationId: string,
  mayStillSend: Effect.Effect<boolean>,
  progress: WriteProgress,
  keepAccepted: KeepAccepted,
): Effect.Effect<
  /** The host gave this reason against the start, and nothing was sent. */
  | CiReason
  /** The start was sent, and the progress holds its answer. */
  | undefined,
  ReadRefusal
> {
  const { provider, request, target } = routed;

  const { api, path } = verified;

  /** Read the run that the answer names. */
  function learn(body: unknown) {
    const id = provider.launched(body);

    return id === undefined ? undefined : evidenceOf(routed, verified, operationId, id);
  }

  return Effect.gen(
    /** Check the host, send the start and then look at the run. */
    function* checkAndStart() {
      const refusal = yield* hostRefusal(routed, verified);

      if (refusal !== undefined) {
        return refusal;
      }

      const launch = provider.launch(path, {
        workflowId: request.workflowId,
        ref: target.ref,
        inputs: request.inputs,
      });

      // An interrupted caller should not lose the ID either, so the save runs however the start
      // ends. Such a caller does not wait for it, because the credential's consumer has its own
      // runtime.
      yield* sendPrepared(api, launch, mayStillSend, progress, learn).pipe(
        Effect.ensuring(keepStarted(progress, keepAccepted)),
      );

      // The save of the ID was attempted above and can have failed. This step adds the commit of
      // the run to the answer, but a run of something else leaves the outcome open.
      yield* identifyRun(routed, verified, progress);

      return undefined;
    },
  );
}

/** Name the reason behind a failure from before the start. */
function failureReason(failure: RepositoryRefusal): CiReason {
  return failure instanceof AccessDenied ? "forbidden" : "unreachable";
}

/** Stop at the reason that a check found. */
function stopAt(
  reason:
    /** The check found this reason. */
    | CiReason
    /** Every check passed. */
    | undefined,
): Effect.Effect<void, CiReason> {
  return reason === undefined ? Effect.void : Effect.fail(reason);
}

/** Verify the destination, then check and start with the same credential. */
function contactDestination(
  routed: RoutedStart,
  { operationId }: HostAttempt,
  mayStillSend: Effect.Effect<boolean>,
  progress: WriteProgress,
  keepAccepted: KeepAccepted,
): Effect.Effect<void, CiReason> {
  const { host, caller } = routed.services;

  const { destination } = routed.request;

  /** Check and start through the verified connection. */
  function run(verified: VerifiedWrite) {
    return startChecked(routed, verified, operationId, mayStillSend, progress, keepAccepted);
  }

  return writeWithSaved(host, destination, caller(destination), {
    provider: routed.provider.provider,
    run,
  }).pipe(Effect.mapError(failureReason), Effect.flatMap(stopAt));
}

/**
 * Find no effect of an earlier start, whatever the host shows. GitHub returns neither the inputs of
 * a run nor an ID of the request, and a run of somebody else can have the same title. So a lost
 * answer stays uncertain for good, and nothing is sent again.
 */
function observeNothing(): Effect.Effect<readonly HostEvidence[]> {
  return Effect.succeed([]);
}

/** Describe a planned action for the shared delivery. */
function hostWriteOf(planned: PlannedCi): HostWrite<CiReason> {
  const { plan, services } = planned;

  /** Name why the action cannot be carried out now. */
  function withheld() {
    const routed = routeOf(planned);

    return Result.isFailure(routed) ? routed.failure : undefined;
  }

  /** Check the start at its destination, then send it at most once. */
  function send(
    attempt: HostAttempt,
    mayStillSend: Effect.Effect<boolean>,
    progress: WriteProgress,
    keepAccepted: KeepAccepted,
  ): Effect.Effect<void, CiReason> {
    const routed = routeOf(planned);

    // Only a start has a route, so a retry and a cancellation can never pass this line.
    return Result.isFailure(routed)
      ? Effect.fail(routed.failure)
      : contactDestination(routed.success, attempt, mayStillSend, progress, keepAccepted);
  }

  return {
    intent: plan.intent,
    payload: plan.payload,
    services,
    withheld,
    observe: observeNothing,
    send,
  };
}

/** Refuse a stored operation that nothing here could have written. */
function refuseDamaged(): Effect.Effect<never, Blocked> {
  return Effect.fail(
    new Blocked({
      reason: "Invalid",
    }),
  );
}

/** Describe the stored effect of a start. An effect ID of another form is damaged. */
function storedHostRun(
  effect:
    /** The store holds this receipt. */
    | HostReceipt
    /** No effect is attributed to the operation. */
    | null,
): Effect.Effect<CiReceipt["hostRun"], Blocked> {
  if (effect === null) {
    return Effect.succeed(null);
  }

  const started = attemptIn(effect.effectId);

  if (started === undefined) {
    return refuseDamaged();
  }

  return Effect.succeed({
    ...started,
    revision: effect.revision,
  });
}

/** Describe an action that was refused without the host. */
function refusedReceipt({ action }: CiRequest, reason: CiReason): CiReceipt {
  return {
    action,
    result: "refused",
    reason,
    operationId: null,
    hostRun: null,
  };
}

/**
 * Start one approved workflow, or return what is known about an earlier attempt.
 * It sends at most one start for an operation and never repeats a start without an answer.
 *
 * A retry, a cancellation and a start that no decision permits send nothing. They leave no
 * operation in the store, only an audit entry, and the approval stays unused. If the decision is
 * withdrawn or changed only after the operation was stored, the receipt says so in `stored`. A
 * request that gives no valid intent leaves nothing at all.
 * @param request Requested action.
 * @param authority Terms and grant of the approval.
 * @param services Trusted stores, configuration, credentials, decisions and checks.
 * @returns A receipt with the ID of the started run, or with the reason for a refusal.
 */
export function startCi(
  request: CiRequest,
  authority: Pick<
    HostCommand,
    /** Supply the terms of the approval. */
    | "scope"
    /** Supply the operation ID that the consumed approval created. */
    | "grant"
  >,
  services: CiServices,
): Effect.Effect<CiReceipt, HostFailure, SqlClient.SqlClient> {
  return Effect.gen(
    /** Plan the action, deliver it and describe its outcome. */
    function* start() {
      const planned = planCi(request, services);

      if (Result.isFailure(planned)) {
        return refusedReceipt(request, planned.failure);
      }

      const end = yield* deliverWrite(hostWriteOf(planned.success), authority);

      if (end.kind === "withheld") {
        return {
          ...refusedReceipt(planned.success.request, end.reason),
          ...storedFact(end.stored),
        };
      }

      const { effect, ...facts } = settledFacts(end);

      const receipt: CiReceipt = {
        action: planned.success.request.action,
        ...facts,
        hostRun: yield* storedHostRun(effect),
      };

      return receipt;
    },
  );
}

/** Read from one saved repository with the grant of that repository. */
function readSaved<A>(
  provider: CiProvider,
  saved: RepositoryBinding,
  { host, caller }: CiServices,
  read: (verified: VerifiedRead) => Effect.Effect<A, ReadRefusal>,
): Effect.Effect<A, RepositoryRefusal> {
  /** Drop the identities, which equal the saved ones after the verification. */
  function valueOf({ value }: RepositoryReading<A>) {
    return value;
  }

  return readWithSaved(host, saved, caller(saved), {
    provider: provider.provider,
    downloadHosts: [],
    read,
  }).pipe(Effect.map(valueOf));
}

/** Check a permitted start against the present host without sending it. */
function inspectRouted(routed: RoutedStart) {
  const { provider, request, services } = routed;

  /** Read with the verified credential. */
  function read(contact: VerifiedRead) {
    return hostRefusal(routed, contact);
  }

  return readSaved(provider, request.destination, services, read);
}

/** Judge the request before any request to the host, then check the start there. */
function inspectAction(planned: PlannedCi): Effect.Effect<
  /** The action would be refused for this reason. */
  | CiReason
  /** Every check passes. */
  | undefined,
  RepositoryRefusal
> {
  const routed = routeOf(planned);

  return Result.isFailure(routed) ? Effect.succeed(routed.failure) : inspectRouted(routed.success);
}

/** Show every action of the destination with the reason against it. */
function supportFor(
  { projectId, destination }: CiRequest,
  { decisions, providers }: CiServices,
): readonly CiSupport[] {
  const provider = providers.get(destination.binding.adapter);

  // Without a wire format no decision is in force, so every action is shown as not adopted.
  if (provider === undefined) {
    return unadoptedSupport();
  }

  return supportOf(projectId, destination, decisions, provider.limits);
}

/** Name the terms that an approval of an intent must have. */
function approvalTerms(intent: HostIntent): CiPreview["terms"] {
  return {
    action: intent.action,
    target: intent.destination.alias,
    candidate: intent.candidate,
    inputDigest: hostInputDigest(intent),
  };
}

/** Describe a malformed request. Without an intent no access was checked, so it shows no more. */
function malformedPreview(reason: CiReason): CiPreview {
  return {
    reason,
    support: [],
    terms: null,
  };
}

/**
 * Check everything that a start would check except the approval, without a record and a write.
 * Every answer about the repository, also a failure, needs read access to it, before the checks and
 * again after them. A refusal of the policy sends no request.
 * @param request Requested action.
 * @param services Trusted configuration, credentials, decisions and checks.
 * @returns The first reason against the action, the support list and the terms of an approval.
 */
export function previewCi(
  request: CiRequest,
  services: CiServices,
): Effect.Effect<CiPreview, RepositoryRefusal> {
  return Effect.gen(
    /** Plan the action, then check it at the host between two checks of the access. */
    function* preview() {
      const planned = planCi(request, services);

      if (Result.isFailure(planned)) {
        return malformedPreview(planned.failure);
      }

      const { intent } = planned.success.plan;

      const reason = yield* inspectBetweenReads(intent, services, inspectAction(planned.success));

      const shown: CiPreview = {
        reason: reason ?? null,
        support: supportFor(planned.success.request, services),
        terms: approvalTerms(intent),
      };

      return shown;
    },
  );
}

/** Name the attempt behind a stored effect, or nothing if a part of the record is damaged. */
function approvedRunFrom(
  effectId: string,
  { locator, sourceRevision, destination }: HostIntent,
): ApprovedRun | undefined {
  const started = attemptIn(effectId);

  if (started === undefined) {
    return undefined;
  }

  const workflowId = workflowIn(locator);

  // Only a start can have an effect, because nothing can send another action.
  if (workflowId === undefined) {
    return undefined;
  }

  if (sourceRevision === null) {
    return undefined;
  }

  return {
    ...started,
    revision: sourceRevision,
    workflowId,
    repositoryId: destination.repositoryId,
  };
}

/**
 * Find the attempt that a stored operation started. While its outcome is open, the effect of the
 * accepted answer names it. A damaged record is refused.
 */
function startedRun(
  { ticket, accepted }: StoredOperation,
  intent: HostIntent,
): Effect.Effect<CiOperation["started"], Blocked> {
  const effectId = ticket.receipt?.effectId ?? accepted;

  if (effectId === null) {
    return Effect.succeed(null);
  }

  const started = approvedRunFrom(effectId, intent);

  return started === undefined ? refuseDamaged() : Effect.succeed(started);
}

/** Validate every part of a stored operation before anything of it is used. */
function openOperation(stored: StoredOperation): Effect.Effect<CiOperation, Blocked> {
  const { ticket } = stored;

  return Effect.gen(
    /** Decode the intent and its action, then the attempt. */
    function* open() {
      const intent = decodeHostIntent(stored.intent);

      if (Result.isFailure(intent)) {
        return yield* refuseDamaged();
      }

      const action = decodeAction(intent.success.action);

      if (Result.isFailure(action)) {
        return yield* refuseDamaged();
      }

      const operation: CiOperation = {
        ticket,
        intent: intent.success,
        action: action.success,
        started: yield* startedRun(stored, intent.success),
      };

      return operation;
    },
  );
}

/** Require that the reader may read the destination of every operation now. */
function requireReads(
  reader: CiReader,
  operations: readonly CiOperation[],
  services: CiServices,
): Effect.Effect<void, AccessDenied> {
  /** Check one destination for the reader, who can differ from the actor of the start. */
  function checkDestination({ intent }: CiOperation) {
    return checkReads(reader, [intent.destination], services);
  }

  return Effect.forEach(operations, checkDestination).pipe(Effect.asVoid);
}

/** Read one attempt with the provider of its installation. Any failure leaves it unread. */
function readAttempt(
  provider: CiProvider,
  { id, attempt }: HostRun,
  saved: RepositoryBinding,
  services: CiServices,
): Effect.Effect<CiObservation["run"]> {
  /** Read with the verified credential. */
  function read({ api, path }: VerifiedRead): Effect.Effect<CiObservation["run"], ReadRefusal> {
    return provider.run(api, path, id, attempt);
  }

  /** Report that nothing is known about the present state of this run. */
  function leaveUnread() {
    return Effect.succeed(null);
  }

  return readSaved(provider, saved, services, read).pipe(Effect.catch(leaveUnread));
}

/** Read the attempt that an operation started. Without one the host is not asked. */
function presentRun(
  { started, intent }: CiOperation,
  services: CiServices,
): Effect.Effect<CiObservation["run"]> {
  const { destination } = intent;

  const provider = services.providers.get(destination.binding.adapter);

  if (started === null) {
    return Effect.succeed(null);
  }

  if (provider === undefined) {
    return Effect.succeed(null);
  }

  return readAttempt(provider, started, destination, services);
}

/** Name the branch that the present decision permits for the workflow of an operation. */
function permittedBranch(
  { projectId, destination, locator }: HostIntent,
  services: CiServices,
): CiObservation["approved"]["ref"] {
  const workflowId = workflowIn(locator);

  if (workflowId === undefined) {
    return null;
  }

  const wanted: WantedStart = {
    projectId,
    destination,
    workflowId,
  };

  return recordedDecision(wanted, services)?.ref ?? null;
}

/** Judge a run by the stored approval. Without a known attempt nothing is proven. */
function gateFor({ started }: CiOperation, run: CiObservation["run"]): CiGate {
  return started === null ? "inconclusive" : gateOf(started, run);
}

/** Describe one operation together with what the host shows now. */
function observeOperation(
  operation: CiOperation,
  services: CiServices,
): Effect.Effect<CiObservation> {
  const { ticket, intent, action } = operation;

  /** Add the run and its gate to what the store holds. */
  function describe(run: CiObservation["run"]): CiObservation {
    return {
      operationId: ticket.operationId,
      action,
      state: ticket.state,
      approved: {
        ref: permittedBranch(intent, services),
        revision: intent.sourceRevision,
      },
      run,
      gate: gateFor(operation, run),
    };
  }

  return presentRun(operation, services).pipe(Effect.map(describe));
}

/**
 * Read every CI operation of one run of Tessera with the present state of its run at the host.
 * It never writes, so ending it early cannot stop a run. An operation without a known run asks no
 * host, and a run that cannot be read is `"inconclusive"` without an effect on the others.
 *
 * The reader needs read access to each destination before the first request and after the last one.
 * The caller of this function checks that the run of Tessera belongs to the reader.
 * @param key Reader and run of Tessera.
 * @param services Trusted store, configuration, credentials, decisions and checks.
 * @returns The operations in the order of their creation. A damaged record fails as `Blocked`.
 */
export function readCi(
  key: CiReader,
  services: CiServices,
): Effect.Effect<
  CiObservations,
  /** The reader may not read a destination now. */
  | AccessDenied
  /** The database fails. */
  | SqlError
  /** The store cannot be used here, or a stored operation is damaged. */
  | Blocked,
  SqlClient.SqlClient
> {
  /** Observe one operation with the services of this call. */
  function observe(operation: CiOperation) {
    return observeOperation(operation, services);
  }

  return Effect.gen(
    /** Open the stored operations, then ask the hosts between two checks of the access. */
    function* read() {
      const stored = yield* services.operations(key.projectId, key.runId);

      const operations = yield* Effect.forEach(stored, openOperation);

      yield* requireReads(key, operations, services);

      const observed = yield* Effect.forEach(operations, observe);

      // The reader can lose access while a host answers.
      yield* requireReads(key, operations, services);

      const observations: CiObservations = {
        operations: observed,
      };

      return observations;
    },
  );
}
