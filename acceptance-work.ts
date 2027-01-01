import { randomUUID } from "node:crypto";
import { Effect, Schema as S } from "effect";
import {
  type Accounts,
  type Check,
  type Installation,
  type Steps,
  stoppedAt,
} from "./acceptance-contract.ts";
import { operatorEvidence, storeText } from "./acceptance-evidence.ts";
import { keepItem, observeAgain, onlyObserves, pollRun } from "./acceptance-execution.ts";
import {
  Blocked,
  type Launch,
  type Progress,
  type Run,
  type Ticket,
  type Work,
} from "./core/guided.ts";
import { OperationId } from "./core/vocabulary.ts";
import { type GuidedHost, readGuided, stepGuided } from "./guided.ts";
import { permitted } from "./orchestration/guided.ts";
import type { Reference } from "./state/postgres-artifacts.ts";
import { EngineeringPlan } from "./workflows/artifacts.ts";
import type { Lease, Project } from "./workspace/allocation.ts";
import { git } from "./workspace/git-root.ts";

/** Keep the frozen engineering plan with the evidence that holds its text. */
export type StoredPlan = {
  /** Supply the decoded plan. It names the project, the run and the base. */
  readonly plan: EngineeringPlan;

  /** Name the only trial that the plan accepts. The testing stage runs the check under this ID. */
  readonly trial: typeof OperationId.Type;

  /** Name the stored JSON text. */
  readonly reference: Reference;
};

/** Keep what the run recorded before its check, because its successful end names no lease. */
type CheckedWork = {
  /** Supply the lease that the route still holds. */
  readonly lease: Lease;

  /** Name the checkpoint of the content that the check judged. */
  readonly checkpointId: string;
};

/** Describe a run that ended with checked work. */
export type FinishedRun = CheckedWork & {
  /** Name the last cursor of the run. */
  readonly ticket: Ticket;
};

/** Name the run and the execution that the access policy of the guided host judges. */
export type GuidedKey = Parameters<GuidedHost["allow"]>[0];

/** Describe the settings that the run froze at its start. */
export type FrozenSettings = Run["definition"]["snapshot"];

/**
 * Ask both policies of the guided host whether the run may still advance. Ask directly before every
 * command that the route runs for the run outside the guided host, because access can end and the
 * settings of the installation can become narrower at any time.
 * @param guided Trusted host of the run.
 * @param key Run and execution. A ticket is also a key.
 * @param settings Settings that the run froze at its start.
 * @returns Whether `allow` grants the step and `policy` still permits the settings.
 */
export function mayAdvance(
  guided: GuidedHost,
  { projectId, runId, executionId }: GuidedKey,
  settings: FrozenSettings,
): boolean {
  const key = {
    projectId,
    runId,
    executionId,
  };

  if (guided.allow(key, "advance") !== true) {
    return false;
  }

  // `currentPolicy` in `guided.ts` counts 0 attempts too for a run that has no attempt at work.
  return permitted(settings, guided.policy(), 0);
}

const decodePlan = S.decodeUnknownEffect(EngineeringPlan);

const decodeOperation = S.decodeUnknownEffect(OperationId);

// This repeats the rule `branch` of `workspace/delivery-plan.ts`, which does not export it. The
// delivery plan would refuse another name only after the whole run and its review.
const branchName = /^[a-z0-9][a-z0-9_-]{0,127}$/u;

/** Recognize an operator who would review the own change or approve the own delivery. */
function judgesOwnWork({ operatorId, reviewerId, approverId }: Accounts) {
  return operatorId === reviewerId || operatorId === approverId;
}

/** Recognize branches between which the delivery plan allows no delivery. */
function hasUndeliverableBranches({ source, target }: Installation) {
  return source === target || !branchName.test(source) || !branchName.test(target);
}

/** Make the check of the guided run mandatory for the engineering stages, with one planned trial. */
function mandatoryCheck({ criterion, tool, command }: Check, trial: string) {
  return {
    id: criterion,
    description: `The check ${criterion} passes.`,
    command,
    tool,
    trials: [trial],
    metric: null,
  };
}

/** Read the commit that the main checkout stands at. */
const readBase = Effect.fn(function* ({ root }: Project) {
  /** Resolve the full object ID. */
  function readHead() {
    return git(root, "rev-parse", "HEAD");
  }

  const head = yield* Effect.tryPromise(readHead);

  return head.trim();
});

/**
 * Tell whether Git refuses a new branch beside an existing one. Git keeps a name like a path, so
 * `a` and `a/b` exclude each other.
 * @param source Name of the new branch.
 * @param existing Name of a branch that exists.
 * @returns Whether both names are equal or one lies below the other.
 */
export function excludesBranch(source: string, existing: string): boolean {
  return `${source}/`.startsWith(`${existing}/`) || existing.startsWith(`${source}/`);
}

/** Tell whether Git would refuse the source branch beside the branches that exist. */
const isSourceTaken = Effect.fn(function* ({ project, source }: Installation) {
  /** List the names of all branches, one on each line. */
  function listBranches() {
    return git(project.root, "for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads/");
  }

  /** Compare the source with one existing branch. */
  function excludesSource(existing: string) {
    return excludesBranch(source, existing);
  }

  const branches = yield* Effect.tryPromise(listBranches);

  // The last line ends with a line break, so an empty name follows it.
  return branches.split("\n").slice(0, -1).some(excludesSource);
});

/**
 * Freeze the engineering plan of a new run and store its exact text. The route stops with
 * `Misconfigured` before it stores anything if the operator is also the reviewer or the approver, if
 * the guided host has operations, if the delivery plan would refuse the name of a branch or equal
 * names, or if the source branch is taken.
 * @param installation Trusted project, accounts, guided host, check and both branches.
 * @returns The plan, which names the new run, and the reference of its text.
 */
export const freezePlan = Effect.fn(function* (installation: Installation) {
  const { project, accounts, guided, check } = installation;

  if (judgesOwnWork(accounts)) {
    return yield* stoppedAt("plan", "Misconfigured");
  }

  // The repeated check calls `test` without an operation, which a host with operations refuses.
  if (guided.operations !== undefined) {
    return yield* stoppedAt("plan", "Misconfigured");
  }

  if (hasUndeliverableBranches(installation)) {
    return yield* stoppedAt("plan", "Misconfigured");
  }

  const isTaken = yield* isSourceTaken(installation);

  if (isTaken) {
    return yield* stoppedAt("plan", "Misconfigured");
  }

  const trial = yield* decodeOperation(`OP-${randomUUID()}`);

  const plan = yield* decodePlan({
    schemaVersion: 1,
    projectId: accounts.projectId,
    runId: `RUN-${randomUUID()}`,
    base: yield* readBase(project),
    preparation: ["requirements"],
    documentation: false,
    securityReview: false,
    maxRework: 0,
    checks: [mandatoryCheck(check, trial)],
  });

  const reference = yield* storeText(operatorEvidence(accounts), JSON.stringify(plan));

  return {
    plan,
    trial,
    reference,
  } satisfies StoredPlan;
});

/** State the task for the approver and the agent, and bind it to the stored engineering plan. */
function describeTask({ issue, check }: Installation, { digest }: Reference) {
  return `Change the project as the issue ${issue} asks, so that the check ${check.criterion} passes. The stored engineering plan has the SHA-256 digest ${digest}.`;
}

/**
 * Let a client start the run. `Installation.keep` receives its key before. A run that started with
 * another plan text or on another base stops the route with `NotAccepted` before anybody is asked
 * to approve it. That run stays open.
 * @param installation Trusted host and issue.
 * @param steps What the clients do.
 * @param stored Plan that names the run.
 * @returns The first cursor, as the journal has it.
 */
export const startRun = Effect.fn(function* (
  installation: Installation,
  steps: Steps,
  { plan, reference }: StoredPlan,
) {
  const { projectId, runId, base } = plan;

  const executionId = `EXEC-${randomUUID()}`;

  const key = {
    projectId,
    runId,
    executionId,
  };

  const task = describeTask(installation, reference);

  /** Ask the first client for the start. */
  function requestStart() {
    return steps.client({
      _tag: "Start",
      runId,
      executionId,
      issue: installation.issue,
      plan: task,
    });
  }

  // The server can accept a start although its answer is lost, so the host must know the key before.
  yield* keepItem(installation, {
    _tag: "Run",
    key,
  });

  yield* Effect.tryPromise(requestStart);

  // The client only reports that the server accepted the start. The journal holds the run.
  const { ticket, definition } = yield* readGuided(installation.guided, key);

  // The project can gain a commit after the plan was frozen. The run then works on another base,
  // and the route would notice it only after the work.
  const followsPlan = definition.plan === task && definition.base === base;

  if (!followsPlan) {
    return yield* stoppedAt("start", "NotAccepted");
  }

  return ticket;
});

/**
 * Let the other client approve the plan of the started run.
 * @param steps What the clients do.
 * @param ticket Any cursor of the run.
 */
export const approvePlan = Effect.fn(function* (steps: Steps, { runId, executionId }: Ticket) {
  /** Ask the second client for the approval. */
  function requestApproval() {
    return steps.client({
      _tag: "Approve",
      runId,
      executionId,
    });
  }

  yield* Effect.tryPromise(requestApproval);
});

/**
 * Rebuild the lease that the run holds, because the journal keeps only a part of it. The request
 * repeats what `request` in `guided.ts` builds for a checkout that Tessera manages. An external
 * checkout has another request.
 */
function restoreLease({ command, base }: Launch, saved: Work["lease"]): Lease {
  const { taskId, executionId } = command;

  return {
    ...saved,

    // The allocator compares the request as JSON text, so another order of keys loses the lease.
    request: {
      taskId,
      executionId,
      base,
      setup: [],
      ownership: "managed",
      dirty: "reject",
    },
    ownership: "managed",
    environment: {},
  };
}

/** Take the lease from a run whose present phase names it. A run that has ended names none. */
function namedLease({ definition, progress }: Run): Lease | undefined {
  return "lease" in progress ? restoreLease(definition, progress.lease) : undefined;
}

/** Take the lease and the checkpoint from a run that waits for its check. */
function awaitingCheck({ definition, progress }: Run): CheckedWork | undefined {
  if (progress._tag !== "verify") {
    return undefined;
  }

  return {
    lease: restoreLease(definition, progress.lease),
    checkpointId: progress.revision,
  };
}

/** Name what the next step of a run does. */
type GuidedPhase = Progress["_tag"];

/**
 * Tell whether the program may repeat a failed step of the guided run. A step that dispatches is
 * never repeated, because its first call can have taken effect.
 * @param phase Phase in which the step was taken.
 * @param error Failure of the step.
 * @returns Whether the step only observed the native session and could not tell its state.
 */
export function mayRepeatGuided(phase: GuidedPhase, error: unknown): boolean {
  return onlyObserves(phase) && error instanceof Blocked && error.reason === "Uncertain";
}

/** Take one step, then read the journal, because a step returns only a cursor. */
const advanceRun = Effect.fn(function* (guided: GuidedHost, run: Run) {
  /** Judge the failure by the phase in which this step was taken. */
  function isUnknown(error: unknown) {
    return mayRepeatGuided(run.progress._tag, error);
  }

  const ticket = yield* observeAgain(stepGuided(guided, run.ticket), isUnknown);

  return yield* readGuided(guided, ticket);
});

/** Keep a run with its lease and the checkpoint that its latest check judges. */
type TrackedRun = {
  /** Supply the cursor of `run`, which tells whether a step saved anything. */
  readonly ticket: Ticket;

  /** Supply the run as the journal has it. */
  readonly run: Run;

  /** Supply the lease, which the run keeps from its first attempt to its end. */
  readonly lease:
    /** The run has named its lease. */
    | Lease
    /** No checkout is known yet. */
    | undefined;

  /** Supply the work of the latest check. */
  readonly checked:
    /** A check has begun. */
    | CheckedWork
    /** No check has begun. */
    | undefined;
};

/** Keep the work of the latest check. A second attempt replaces the checkpoint of the first one. */
function trackRun(run: Run, earlier?: TrackedRun): TrackedRun {
  return {
    ticket: run.ticket,
    run,
    lease: earlier?.lease ?? namedLease(run),
    checked: awaitingCheck(run) ?? earlier?.checked,
  };
}

/** Take the lease only from the first read that names it. */
function newLease({ lease }: TrackedRun, earlier?: TrackedRun) {
  return earlier?.lease ? undefined : lease;
}

/** Track a run that was read now, and hand its lease to the host as soon as it is known. */
const trackKept = Effect.fn(function* (installation: Installation, run: Run, earlier?: TrackedRun) {
  const tracked = trackRun(run, earlier);

  const lease = newLease(tracked, earlier);

  // The checkout stays leased after every end, so a run that fails later needs the item too.
  if (lease) {
    yield* keepItem(installation, {
      _tag: "Checkout",
      lease,
    });
  }

  return tracked;
});

/** Recognize a run that a step or a person can still move. */
function isOpen({ run: { progress } }: TrackedRun) {
  return (
    progress._tag !== "succeeded" && progress._tag !== "failed" && progress._tag !== "cancelled"
  );
}

/** Recognize a run that keeps its cursor because its session works or stops. */
function awaitsAgent({ run }: TrackedRun) {
  return onlyObserves(run.progress._tag);
}

/** Take the checked work of a run that succeeded. */
function succeededWork({ run, checked }: TrackedRun) {
  return run.progress._tag === "succeeded" ? checked : undefined;
}

/**
 * Advance the approved run to its end. `Installation.keep` receives the lease once, after the first
 * read that names it.
 * @param installation Trusted host of the run.
 * @param started Any earlier cursor of the run.
 * @returns The last cursor with the lease and the checkpoint of the checked content. A run that waits
 * for a person, or whose session works on one step for too long, stops the route with `StillActive`.
 * A run that failed, was cancelled or ended without a check that this program saw stops it with
 * `RunEnded`.
 */
export const finishRun = Effect.fn(function* (installation: Installation, started: Ticket) {
  const { guided } = installation;

  /** Take one step on this host. */
  const advance = Effect.fn(function* (tracked: TrackedRun) {
    const next = yield* advanceRun(guided, tracked.run);

    return yield* trackKept(installation, next, tracked);
  });

  const stored = yield* readGuided(guided, started);

  const first = yield* trackKept(installation, stored);

  const last = yield* pollRun(first, {
    advance,
    isOpen,
    awaitsAgent,
  });

  if (isOpen(last)) {
    return yield* stoppedAt("run", "StillActive");
  }

  const checked = succeededWork(last);

  if (!checked) {
    return yield* stoppedAt("run", "RunEnded");
  }

  return {
    ...checked,
    ticket: last.ticket,
  } satisfies FinishedRun;
});

/** Name every failure of the steps in this file. Errors of the product keep their own types. */
export type WorkFailure = Effect.Error<
  ReturnType<
    /** Freeze and store the plan. */
    | typeof freezePlan
    /** Start the run. */
    | typeof startRun
    /** Approve its plan. */
    | typeof approvePlan
    /** Advance it to its end. */
    | typeof finishRun
  >
>;
