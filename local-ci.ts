import { Effect, Result } from "effect";
import type { SqlClient } from "effect/sql";
import type {
  CiPreview,
  CiReceipt,
  CiSelection,
  CiStart,
  CiState,
  Failure,
} from "./api/operations.ts";
import type { HostDenied, HostIntent } from "./core/host-operation.ts";
import type { RepositoryBinding } from "./core/repository.ts";
import { deniesRepository } from "./guided.ts";
import type { CiAccess, ClientSession } from "./local-access.ts";
import {
  ciPlan,
  type CiReader,
  type CiServices,
  previewCi,
  readCi,
  startCi,
} from "./orchestration/ci-control.ts";
import { checkReads, type HostFailure } from "./orchestration/host-operation.ts";
import { AccessDenied } from "./policies/access.ts";
import {
  type CiReason,
  type CiStart as StartRequest,
  type CiSupport,
  isAdoptedTarget,
  supportOf,
  unadoptedSupport,
} from "./policies/ci-control.ts";

export type { CiAccess } from "./local-access.ts";

/** Hold the saved repository behind a configured alias together with the access to its CI. */
type ConfiguredTarget = {
  /** Supply the trusted CI access of the session. */
  readonly ci: CiAccess;

  /** Supply the saved repository and account. */
  readonly destination: RepositoryBinding;
};

/** Receive a target, or nothing. The caller never learns why there is none. */
type FoundTarget =
  /** The alias leads to this repository. */
  | ConfiguredTarget
  /** The alias leads to no repository that counts here. */
  | undefined;

/** Answer that the caller lacks an access, without saying which one. */
const denied: Failure = {
  _tag: "Denied",
};

/** Answer that nothing is known now, without the cause. */
const unavailable: Failure = {
  _tag: "Unavailable",
};

/** Refuse every write, because a preview and the state have no approval. */
const withoutApproval: CiServices["write"] = Effect.fail(
  new AccessDenied({
    reason: "grant",
  }),
);

/** Hide the details of a failure. Only a refused access differs from an outage. */
function publicFailure(error: HostFailure): Failure {
  switch (error._tag) {
    case "HostDenied":
      return denied;
    case "SqlError":
    case "GuidedBlocked":
      return unavailable;
    default:
      return deniesRepository(error) ? denied : unavailable;
  }
}

/** Find the repository behind an alias, whether or not a decision names it. */
function configuredTarget({ ci }: ClientSession, alias: string): FoundTarget {
  if (ci === undefined) {
    return undefined;
  }

  const destination = ci.binding(alias);

  if (destination === undefined) {
    return undefined;
  }

  return {
    ci,
    destination,
  };
}

/** Detect a target that at least one recorded decision names, whatever its action. */
function isAdopted({ projectId }: ClientSession, { ci, destination }: ConfiguredTarget) {
  return isAdoptedTarget(projectId, destination, ci.services.decisions);
}

/** Find an adopted repository. An unknown alias and one without a decision look the same. */
function adoptedTarget(session: ClientSession, alias: string): FoundTarget {
  const target = configuredTarget(session, alias);

  if (target === undefined) {
    return undefined;
  }

  return isAdopted(session, target) ? target : undefined;
}

/** Complete the services of an operation that never writes. */
function readServices({ services }: CiAccess): CiServices {
  return {
    ...services,
    write: withoutApproval,
  };
}

/** Describe the wanted start. The project and the actor come from the session alone. */
function requestFor(
  { projectId, actorId }: ClientSession,
  destination: RepositoryBinding,
  { requestId, runId, workflowId, target, inputs }: typeof CiStart.Type,
): StartRequest {
  return {
    projectId,
    actorId,
    requestId,
    runId,
    destination,
    action: "ci.run",
    workflowId,
    target,
    inputs,
  };
}

/** Describe a preview without an adopted repository. It repeats nothing of the request. */
function unadoptedPreview(): typeof CiPreview.Type {
  return {
    reason: "notAdopted",
    support: unadoptedSupport(),
    terms: null,
  };
}

/** Describe a start that was refused without an operation. */
function refusedReceipt(reason: CiReason): typeof CiReceipt.Type {
  return {
    action: "ci.run",
    result: "refused",
    reason,
    operationId: null,
    hostRun: null,
  };
}

/** Describe a start whose operation another call of the same request changed first. */
function contestedReceipt(): typeof CiReceipt.Type {
  return {
    action: "ci.run",
    result: "uncertain",
    reason: null,
    operationId: null,
    hostRun: null,
  };
}

/**
 * Answer a call that lost a race against the same request. The other call may have started the run,
 * so nothing is known here. A repeated request returns the stored receipt.
 */
function settleRace(denial: HostDenied): Effect.Effect<typeof CiReceipt.Type, HostDenied> {
  return denial.reason === "stale" ? Effect.succeed(contestedReceipt()) : Effect.fail(denial);
}

/** Describe the state of a session without CI access, which can have no operation. */
function emptyState(): typeof CiState.Type {
  return {
    operations: [],
    support: unadoptedSupport(),
  };
}

/** Show every action of the target with the reason against it. */
function supportFor({ projectId }: ClientSession, target: FoundTarget): readonly CiSupport[] {
  if (target === undefined) {
    return unadoptedSupport();
  }

  const { ci, destination } = target;

  const provider = ci.services.providers.get(destination.binding.adapter);

  // Without a wire format nothing can be sent, so no decision is in force.
  if (provider === undefined) {
    return unadoptedSupport();
  }

  return supportOf(projectId, destination, ci.services.decisions, provider.limits);
}

/**
 * Require that the session may read the target now. The state of a run without an operation names no
 * repository, so the orchestration has nothing to check there. Without a target nothing is shown.
 */
function requireRead(
  session: ClientSession,
  target: FoundTarget,
): Effect.Effect<void, AccessDenied> {
  if (target === undefined) {
    return Effect.void;
  }

  const { ci, destination } = target;

  return checkReads(session, [destination], ci.services).pipe(Effect.asVoid);
}

/** Audit and refuse a start that the owner did not approve. */
const refuseUnapproved = Effect.fn(function* (
  { ci }: ConfiguredTarget,
  intent: HostIntent,
  refusal: AccessDenied,
) {
  // The store audits a refusal only after it has seen an approval, and here there is none.
  yield* ci.services.store.auditHostDenial(intent, "approval", "write");

  return yield* refusal;
});

/**
 * Check a start without an effect. An alias without an adopted repository asks no host.
 * The caller of this function checks the grant of the session and the read of the execution.
 * @param session Authenticated session with its CI access.
 * @param input Validated request.
 * @returns The first reason against the start, every action and the terms of an approval.
 */
export function previewWorkflow(
  session: ClientSession,
  input: typeof CiStart.Type,
): Effect.Effect<typeof CiPreview.Type, Failure> {
  return Effect.gen(
    /** Find the adopted repository, then check the start at its host. */
    function* preview() {
      const target = adoptedTarget(session, input.repository);

      if (target === undefined) {
        return unadoptedPreview();
      }

      const request = requestFor(session, target.destination, input);

      return yield* previewCi(request, readServices(target.ci));
    },
  ).pipe(Effect.mapError(publicFailure));
}

/**
 * Start one workflow with the approval of the owner, or return what is known about an earlier start
 * of the same request. A closed connection does not stop a start that has begun.
 * The caller of this function checks the grant of the session and the read of the execution.
 * @param session Authenticated session with its CI access.
 * @param input Validated request.
 * @returns A receipt with the started run, or with the reason for a refusal.
 */
export function startWorkflow(
  session: ClientSession,
  input: typeof CiStart.Type,
): Effect.Effect<typeof CiReceipt.Type, Failure, SqlClient.SqlClient> {
  return Effect.gen(
    /** Plan the start, ask for its approval and send it at most once. */
    function* start() {
      // The approved bytes name the decision. After its end only the state shows an earlier start.
      const target = adoptedTarget(session, input.repository);

      if (target === undefined) {
        return refusedReceipt("notAdopted");
      }

      const { ci, destination } = target;

      const request = requestFor(session, destination, input);

      const planned = ciPlan(request, ci.services);

      if (Result.isFailure(planned)) {
        return refusedReceipt(planned.failure);
      }

      const { intent } = planned.success;

      const approval = yield* Effect.result(ci.authority(intent));

      if (Result.isFailure(approval)) {
        return yield* refuseUnapproved(target, intent, approval.failure);
      }

      const { scope, grant, write } = approval.success;

      const authority = {
        scope,
        grant,
      };

      const services: CiServices = {
        ...ci.services,
        write,
      };

      // The server interrupts a request without a client. The outcome must still reach the store.
      return yield* Effect.uninterruptible(
        startCi(request, authority, services).pipe(Effect.catchTag("HostDenied", settleRace)),
      );
    },
  ).pipe(Effect.mapError(publicFailure));
}

/**
 * Read the CI operations of a run and the actions of one repository. The operations belong to the
 * run, so they do not depend on the alias. Only the list of the actions does.
 * The caller of this function checks the grant of the session and the read of the execution.
 * @param session Authenticated session with its CI access.
 * @param input Validated selection.
 * @returns The operations in the order of their creation and every action.
 */
export function readWorkflows(
  session: ClientSession,
  { runId, repository }: typeof CiSelection.Type,
): Effect.Effect<typeof CiState.Type, Failure, SqlClient.SqlClient> {
  return Effect.gen(
    /** Read the operations between two checks of the access to the repository. */
    function* readState() {
      const { ci, projectId, actorId } = session;

      if (ci === undefined) {
        return emptyState();
      }

      const target = adoptedTarget(session, repository);

      yield* requireRead(session, target);

      const reader: CiReader = {
        projectId,
        actorId,
        runId,
      };

      const { operations } = yield* readCi(reader, readServices(ci));

      // The caller can lose access while a host answers.
      yield* requireRead(session, target);

      const state: typeof CiState.Type = {
        operations,
        support: supportFor(session, target),
      };

      return state;
    },
  ).pipe(Effect.mapError(publicFailure));
}
