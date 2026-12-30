import { Effect } from "effect";
import type { HostIntent } from "./core/host-operation.ts";
import type { RepositoryBinding } from "./core/repository.ts";
import { AccessDenied } from "./policies/access.ts";
import { decodeApproval, type Approval } from "./policies/approval.ts";
import { CiAction } from "./policies/ci-control.ts";
import { hostInputDigest } from "./policies/host-write.ts";
import {
  lookupRepository,
  type RepositoryCaller,
  type RepositoryHost,
} from "./runtime/repository-host.ts";
import { decideApproval } from "./state/postgres-approvals.ts";
import type { DatabaseFixture } from "./state/postgres-fixture.ts";
import { hostOperationStore } from "./state/postgres-host-operations.ts";
import type { HostCommand, HostServices } from "./orchestration/host-operation.ts";

/** Identify the project of every write. */
export const projectId = "PROJECT-journal";

/** Identify the actor who owns every write. */
export const owner = "ACTOR-owner";

/** Identify the stage that writes to the host. */
const stage = "STAGE-publish";

/** Hold the trusted facts that a test changes between and during calls. */
export type OwnerFacts = {
  /** Name the owner's role for writes. */
  role:
    /** The role may write. */
    | "implementer"
    /** The role may only read. */
    | "reviewer";

  /** List the aliases that the owner may read. */
  readonly readable: Set<string>;

  /** Name another project than the shared one. Without it the owner writes for the shared project. */
  readonly project?: string;
};

/** Identify a consumed approval. */
export type OwnerAuthority = Pick<
  HostCommand,
  /** Supply the terms. */
  | "scope"
  /** Supply the operation ID that the approval created. */
  | "grant"
>;

/** Name the project that the owner works for. */
function projectOf({ project }: OwnerFacts) {
  return project ?? projectId;
}

/** Resolve the owner's read grant for one alias, or deny it once the test removes it. */
function readFacts(owned: OwnerFacts, alias: string): Effect.Effect<unknown, AccessDenied> {
  const { readable } = owned;

  if (!readable.has(alias)) {
    return Effect.fail(
      new AccessDenied({
        reason: "grant",
      }),
    );
  }

  const project = projectOf(owned);

  const context = {
    actorId: owner,
    projectId: project,
    stageId: stage,
    environment: "preview",
  };

  return Effect.succeed({
    ...context,
    action: "repository.read",
    resource: {
      projectId: project,
      target: alias,
    },
    lineage: [
      {
        ...context,
        target: alias,
        role: "reviewer",
      },
    ],
    tools: ["repository.read"],
  });
}

/** Identify the owner as the reader of one alias. The facts are read again at each check. */
function callerOf(facts: OwnerFacts, alias: string): RepositoryCaller {
  /** Read the facts of this moment. */
  function resolve() {
    return readFacts(facts, alias);
  }

  return {
    actorId: owner,
    projectId: projectOf(facts),
    facts: Effect.suspend(resolve),
  };
}

/**
 * Resolve approval facts that match the terms.
 * @param scope Terms of the approval.
 * @param callerRole Role of the caller, who asks as the operator or answers as the approver.
 * @param role Role of the owner for the write.
 * @returns The facts in the form that the approval policy decodes.
 */
export function approvalFacts(
  scope: Approval["scope"],
  callerRole:
    /** The actor of the approval asks. */
    | "operator"
    /** The assigned approver answers. */
    | "approver",
  role: OwnerFacts["role"] = "implementer",
) {
  const context = {
    actorId: scope.actorId,
    projectId: scope.projectId,
    stageId: scope.stageId,
    environment: scope.environment,
  };

  return {
    caller: {
      actorId: callerRole === "operator" ? scope.actorId : scope.approverId,
      projectId: scope.projectId,
      role: callerRole,
    },
    live: scope,
    access: {
      ...context,
      action: scope.action,
      resource: {
        projectId: scope.projectId,
        target: scope.target,
      },
      lineage: [
        {
          ...context,
          target: scope.target,
          role,
        },
      ],
      tools: [scope.action],
    },
  };
}

/** List the actions that need an approval of the identical action. */
const ciActions: readonly string[] = CiAction.literals;

/** Name the action that the approval must allow. Every write outside CI is a repository write. */
function approvedAction({ action }: HostIntent) {
  return ciActions.includes(action) ? action : "repository.write";
}

/** Decode the terms that cover one planned write. */
function scopeFor(intent: HostIntent): Approval["scope"] {
  const { scope } = Effect.runSync(
    decodeApproval({
      event: "request",
      scope: {
        projectId: intent.projectId,
        requestId: intent.requestId,
        approvalId: intent.requestId.replace("REQUEST", "APPROVAL"),
        actorId: intent.actorId,
        approverId: "ACTOR-lead",
        action: approvedAction(intent),
        stageId: stage,
        environment: "preview",
        target: intent.destination.alias,
        candidate: intent.candidate,
        policy: "policy-1",
        inputDigest: hostInputDigest(intent),
        expiresAt: Date.UTC(2099, 0, 1),
      },
    }),
  );

  return scope;
}

/**
 * Verify one alias at its host and receive the record that a caller saves.
 * @param host Configured hosts.
 * @param facts Facts of the owner, who must be able to read the alias.
 * @param reference Alias of the repository, optionally with one review.
 * @returns The saved binding.
 */
export function savedBinding(
  host: RepositoryHost,
  facts: OwnerFacts,
  reference: {
    /** Name the configured repository. */
    readonly alias: string;

    /** Supply the number of one review in the repository. */
    readonly change?: number;
  },
) {
  return Effect.runPromise(
    lookupRepository(host, {
      ...callerOf(facts, reference.alias),
      stage,
      reference: {
        kind: "alias",
        ...reference,
      },
      required: [],
      optional: [],
    }),
  );
}

/**
 * Ask for an approval of a planned write as the owner and let the approver consume it.
 * @param database Database of the test.
 * @param intent Planned write.
 * @returns The terms and the operation ID that the approval created.
 */
export async function approveWrite(
  database: DatabaseFixture["database"],
  intent: HostIntent,
): Promise<OwnerAuthority> {
  const scope = scopeFor(intent);

  /** Decide one event of the approval in its own transaction. */
  function decide(
    event:
      /** Ask for the approval. */
      | "request"
      /** Accept the request. */
      | "approve",
  ) {
    const callerRole = event === "approve" ? "approver" : "operator";

    return database().runPromise(
      decideApproval(
        {
          event,
          scope,
        },
        Effect.succeed(approvalFacts(scope, callerRole)),
      ),
    );
  }

  await decide("request");

  const { operationId } = await decide("approve");

  if (operationId === undefined) {
    throw Error("The approval was not consumed");
  }

  return {
    scope,
    grant: operationId,
  };
}

/**
 * Supply the real store and the present facts of the owner to one call.
 * @param facts Facts of the owner. A later change applies to the next check.
 * @param authority Consumed approval of the write.
 * @returns The services that every write to a host shares.
 */
export function ownerServices(facts: OwnerFacts, { scope }: OwnerAuthority) {
  /** Read the owner's present role. */
  function resolveWrite() {
    return approvalFacts(scope, "operator", facts.role);
  }

  /** Identify the owner as the reader of a saved repository. */
  function caller({ alias }: RepositoryBinding) {
    return callerOf(facts, alias);
  }

  /** Report the repository behind the alias, or deny the read. */
  function read({ alias, apiRoot, repositoryId }: RepositoryBinding) {
    return Effect.as(callerOf(facts, alias).facts, {
      actorId: owner,
      projectId: projectOf(facts),
      repository: {
        apiRoot,
        repositoryId,
      },
    });
  }

  const services: Pick<
    HostServices,
    /** Supply the durable store. */
    | "store"
    /** Resolve the approval of the owner. */
    | "write"
    /** Check the read access of the owner. */
    | "read"
  > = {
    store: hostOperationStore,
    write: Effect.sync(resolveWrite),
    read,
  };

  return {
    ...services,
    caller,
  };
}

/**
 * Put other decisions in place of the recorded ones, in the list that the running call reads.
 * @param decisions Recorded decisions of the call.
 * @param later Decisions that are recorded from now on.
 */
export function replaceDecisions<Decision>(decisions: Decision[], later: readonly Decision[]) {
  decisions.splice(0, decisions.length, ...later);
}

/**
 * Withdraw every recorded decision.
 * @param decisions Recorded decisions of the call.
 * @returns The step.
 */
export function withdrawDecision(decisions: unknown[]): Effect.Effect<void> {
  /** Leave no decision. */
  function removeDecisions() {
    replaceDecisions(decisions, []);
  }

  return Effect.sync(removeDecisions);
}

/**
 * Withdraw every recorded decision and end the read access to one alias at the same moment.
 * @param alias Alias that the owner may no longer read.
 * @returns The step for the decisions of a call and the world with the facts of the owner.
 */
export function withdrawDecisionAndReadAccess(alias: string) {
  /** Build the step for one call. */
  function withdrawBoth(
    decisions: unknown[],
    world: {
      /** Supply the facts that lose the read right. */
      readonly facts: OwnerFacts;
    },
  ): Effect.Effect<void> {
    /** Remove both. */
    function removeBoth() {
      replaceDecisions(decisions, []);

      world.facts.readable.delete(alias);
    }

    return Effect.sync(removeBoth);
  }

  return withdrawBoth;
}

/** Identify the reader of one saved repository. */
export type ReaderOf = (saved: RepositoryBinding) => RepositoryCaller;

/**
 * Run a step each time before the access facts of a repository resolve.
 * @param readerOf Reader whose facts are asked for.
 * @param step Step for the repository of the read. It runs at the time of the read.
 * @returns The same reader with facts that wait for the step.
 */
export function callerSteppingBeforeFacts(
  readerOf: ReaderOf,
  step: (saved: RepositoryBinding) => Effect.Effect<void>,
): ReaderOf {
  /** Identify the reader, whose facts begin with the step. */
  function caller(saved: RepositoryBinding) {
    const reader = readerOf(saved);

    /** Choose the step at the time of the read. */
    function begin() {
      return step(saved);
    }

    return {
      ...reader,
      facts: Effect.andThen(Effect.suspend(begin), reader.facts),
    };
  }

  return caller;
}

/**
 * Run a step once, before the first awaited read of the access facts resolves.
 * @param readerOf Reader whose facts are asked for.
 * @param matchRead Describes the state at an awaited read, or gives null for every other read.
 * @param step Step that runs at the awaited read.
 * @returns The reader for the call, and a function that gives the state at the step or null.
 */
export function callerOnceAt<State>(
  readerOf: ReaderOf,
  matchRead: (saved: RepositoryBinding) => State | null,
  step: () => Effect.Effect<void>,
) {
  let reached: State | null = null;

  /** Run the step at the first read that matches, and nothing at any other one. */
  function runOnce(saved: RepositoryBinding): Effect.Effect<void> {
    if (reached !== null) {
      return Effect.void;
    }

    reached = matchRead(saved);

    return reached === null ? Effect.void : step();
  }

  /** Give the state at the step, or null while the step has not run. */
  function stateAtStep() {
    return reached;
  }

  return {
    caller: callerSteppingBeforeFacts(readerOf, runOnce),
    stateAtStep,
  };
}
