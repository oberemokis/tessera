import { Result, Schema as S } from "effect";
import type { RepositoryBinding } from "../core/repository.ts";
import { sha256 } from "../digest.ts";
import { coversTarget, type RouteTarget } from "./host-write.ts";

/** Name what a client can ask of the CI of a host. Each action needs a decision of its own. */
export const CiAction = S.Literals([
  /** Start a workflow. */
  "ci.run",
  /** Run an existing run again, completely or in part. */
  "ci.retry",
  /** Stop an existing run. */
  "ci.cancel",
]);

/** Receive what a client asks of the CI of a host. */
export type CiAction = typeof CiAction.Type;

/** Name why an action is not available. No reason contains a value of the request or the host. */
export const CiReason = S.Literals([
  /** No recorded decision names this project, repository, account and action. */
  "notAdopted",
  /** The host cannot limit the action to the approved attempt. */
  "attemptUnbound",
  /** The host accepts only a branch, but the request needs one exact commit. */
  "exactCommit",
  /** The repository is the target of a change from another repository. */
  "fork",
  /** The workflow is not the one of the decision, or the host does not offer it. */
  "workflow",
  /** The definition is not the recorded one, or it refers to code that can change. */
  "definition",
  /** The definition names the secrets of the repository. */
  "secrets",
  /** The branch is not the one of the decision, or it does not exist. */
  "ref",
  /** The inputs are not exactly those that the decision permits. */
  "inputs",
  /** The branch no longer points at the approved commit. */
  "moved",
  /** The right to the action ended. */
  "forbidden",
  /** The host gave no usable answer before the action. */
  "unreachable",
  /** The host refused the action. */
  "rejected",
  /** The approval could not be confirmed in time before the write, and nothing was sent. */
  "unconfirmed",
]);

/** Receive why an action is not available. */
export type CiReason = typeof CiReason.Type;

/** Limit the value of one input. No rule accepts free text, which a workflow could execute. */
export type InputRule =
  /** The input accepts one of some fixed values. */
  | {
      /** Select a list of values. */
      readonly kind: "choice";

      /** List every accepted value. */
      readonly values: readonly string[];
    }
  /**
   * The input accepts one identifier of 1 to 128 letters, digits, "_" and "-" that does not start
   * with "-".
   */
  | {
      /** Select an identifier. */
      readonly kind: "identifier";
    };

/** Name one recorded decision of the owner. */
export type CiDecision = RouteTarget & {
  /** Name the only action that the decision enables. */
  readonly action: CiAction;

  /** Name the only workflow that the decision enables. */
  readonly workflow: {
    /** Supply the identifier that the host assigned to the workflow. */
    readonly id: string;

    /** Supply the path of the definition within the repository. */
    readonly path: string;

    /** Supply the SHA-256 digest of the exact bytes of the definition. */
    readonly digest: string;
  };

  /** Supply the short name of the only permitted branch. */
  readonly ref: string;

  /** Supply the rule of each input. A start must name exactly these inputs. */
  readonly inputs: Readonly<Record<string, InputRule>>;
};

/** Say what a start would run. */
export type CiTarget =
  /** Run the present commit of a branch. */
  | {
      /** Select a branch. */
      readonly kind: "branch";

      /** Supply the short name of the branch. */
      readonly ref: string;

      /** Supply the commit that the approver saw at the branch. */
      readonly revision: string;
    }
  /** Run one commit, wherever the branches are. */
  | {
      /** Select a commit. */
      readonly kind: "commit";

      /** Supply the only commit that may run. */
      readonly revision: string;
    };

/** Say which jobs of a run a retry repeats. */
export type RetryScope =
  /** Repeat the whole run. */
  | {
      /** Select every job. */
      readonly kind: "all";
    }
  /** Repeat the failed jobs and the jobs that depend on them. */
  | {
      /** Select the failed jobs. */
      readonly kind: "failed";
    }
  /** Repeat one job and the jobs that depend on it. */
  | {
      /** Select one job. */
      readonly kind: "job";

      /** Supply the identifier that the host assigned to the job. */
      readonly jobId: string;
    };

/** Name one attempt of a run at the host. */
export type HostRun = {
  /** Supply the identifier that the host assigned to the run. */
  readonly id: string;

  /** Supply the number of the attempt. The first one is 1. */
  readonly attempt: number;
};

/**
 * Identify who asks, for which run of Tessera and at which repository. The plan of an action checks
 * the form of every ID here.
 */
type Requested = {
  /** Identify the project whose policy governs the action. */
  readonly projectId: string;

  /** Identify the actor who asks for the action. */
  readonly actorId: string;

  /** Identify the command. One actor reuses it only to repeat the same action. */
  readonly requestId: string;

  /** Identify the run of Tessera that the action belongs to. */
  readonly runId: string;

  /** Supply the verified repository and account that the action is limited to. */
  readonly destination: RepositoryBinding;
};

/** Ask for the start of a workflow. */
export type CiStart = Requested & {
  /** Select a start. */
  readonly action: "ci.run";

  /** Supply the identifier that the host assigned to the workflow. */
  readonly workflowId: string;

  /** Say what the workflow would run. */
  readonly target: CiTarget;

  /** Supply the value of each input. */
  readonly inputs: Readonly<Record<string, string>>;
};

/** Ask for the repetition of a run. */
export type CiRetry = Requested & {
  /** Select a retry. */
  readonly action: "ci.retry";

  /** Name the attempt to repeat. */
  readonly hostRun: HostRun;

  /** Say which jobs to repeat. */
  readonly scope: RetryScope;
};

/** Ask for the end of a run. */
export type CiCancel = Requested & {
  /** Select a cancellation. */
  readonly action: "ci.cancel";

  /** Name the attempt to stop. */
  readonly hostRun: HostRun;
};

/** Receive one request for a CI action. */
export type CiRequest =
  /** Start a workflow. */
  | CiStart
  /** Repeat a run. */
  | CiRetry
  /** Stop a run. */
  | CiCancel;

/** Say what a provider cannot enforce, whatever a decision says. A missing action has no limit. */
export type CiLimits = ReadonlyMap<CiAction, CiReason>;

/**
 * Match a whole identifier. It has no space, quote or line break that could end an argument, and no
 * "-" at its start, because a script of a workflow could read it as an option.
 */
const identifierPattern = /^(?!-)[A-Za-z0-9_-]{1,128}$/u;

/** Match the context of the secrets in upper and lower case, because a host can accept both. */
const secretsPattern = /\bsecrets\b/iu;

/** Match the line breaks of YAML 1.2. */
const lineBreakPattern = /\r\n|\r|\n/u;

/** Match the key of a reference anywhere in a line, also within a comment or a script. */
const usesKeyPattern = /\buses["']?[ \t]*:/u;

/**
 * Match a line with nothing but one reference to a full commit, and a comment behind it. The
 * comment needs a space before it, because YAML otherwise reads it as a part of the value. A local
 * path and a container do not match, because 40 digits behind them name no commit.
 */
const pinnedUsePattern =
  /^[ \t]*(?:-[ \t]+)?["']?uses["']?[ \t]*:[ \t]+(?<quote>["']?)(?!\.{1,2}\/|docker:\/\/)[^\s"'#]+@[0-9a-f]{40}\k<quote>(?:[ \t]+#.*|[ \t]*)$/u;

/** List the decisions that name exactly this action, project, repository and account. */
function adoptedDecisions(
  action: CiAction,
  projectId: string,
  destination: RepositoryBinding,
  decisions: readonly CiDecision[],
) {
  /** Match a decision in every part, because no part has a wildcard. */
  function isAdopted(decision: CiDecision) {
    return decision.action === action && coversTarget(decision, projectId, destination);
  }

  return decisions.filter(isAdopted);
}

/** Take the first decision of a workflow, because the order of the record decides. */
function firstOfWorkflow(decisions: readonly CiDecision[], workflowId: string) {
  /** Match a decision of the wanted workflow. */
  function isWanted({ workflow }: CiDecision) {
    return workflow.id === workflowId;
  }

  return decisions.find(isWanted);
}

/**
 * Find the decision, or say why the action is not available.
 * @param action Wanted action.
 * @param projectId Project whose policy governs the action.
 * @param destination Verified repository and account.
 * @param decisions Recorded decisions of the owner. Without one no action is available.
 * @param limits What the provider cannot enforce.
 * @param workflowId Wanted workflow. Without it the first decision of the target counts.
 * @returns The first matching decision, or the reason against the action.
 */
export function decisionFor(
  action: CiAction,
  projectId: string,
  destination: RepositoryBinding,
  decisions: readonly CiDecision[],
  limits: CiLimits,
  workflowId?: string,
): Result.Result<CiDecision, CiReason> {
  const limit = limits.get(action);

  // A decision cannot add what the host is unable to enforce, so the measured limit comes first.
  if (limit !== undefined) {
    return Result.fail(limit);
  }

  const adopted = adoptedDecisions(action, projectId, destination, decisions);

  const [first] = adopted;

  if (first === undefined) {
    return Result.fail("notAdopted");
  }

  if (workflowId === undefined) {
    return Result.succeed(first);
  }

  const wanted = firstOfWorkflow(adopted, workflowId);

  return wanted === undefined ? Result.fail("workflow") : Result.succeed(wanted);
}

/** Detect a repository that is the target of a change from another repository. */
function isForked({ destination }: CiStart) {
  const { object, repositoryId } = destination;

  return object !== undefined && object.sourceRepositoryId !== repositoryId;
}

/** Detect the wish for one exact commit, which a start through a branch cannot promise. */
function requiresExactCommit({ target }: CiStart) {
  return target.kind === "commit";
}

/** Detect a target other than the branch of the decision. A commit alone names no branch. */
function hasOtherBranch({ ref }: CiDecision, { target }: CiStart) {
  return target.kind !== "branch" || target.ref !== ref;
}

/** Read an input that the request itself names, or nothing for a missing one. */
function ownInput(inputs: CiStart["inputs"], name: string) {
  // A plain lookup would also find an inherited property, such as the constructor.
  return Object.hasOwn(inputs, name) ? inputs[name] : undefined;
}

/** Decide whether a rule accepts the value of an input. */
function acceptsValue(
  rule: InputRule,
  value:
    /** The request names the input with this value. */
    | string
    /** The request does not name the input. */
    | undefined,
) {
  if (value === undefined) {
    return false;
  }

  return rule.kind === "choice" ? rule.values.includes(value) : identifierPattern.test(value);
}

/** Detect an input that the decision does not name. */
function hasAdditionalInput(decision: CiDecision, { inputs }: CiStart) {
  /** Match a name without a rule. An inherited property is not a rule. */
  function isAdditional(name: string) {
    return !Object.hasOwn(decision.inputs, name);
  }

  return Object.keys(inputs).some(isAdditional);
}

/** Detect an input of the decision that is missing or has a value outside its rule. */
function hasUnfitInput(decision: CiDecision, { inputs }: CiStart) {
  /** Match a rule that the request does not satisfy. */
  function isUnfit([name, rule]: [string, InputRule]) {
    return !acceptsValue(rule, ownInput(inputs, name));
  }

  return Object.entries(decision.inputs).some(isUnfit);
}

/** Detect inputs that are not exactly those that the decision permits. */
function hasOtherInputs(decision: CiDecision, start: CiStart) {
  return hasAdditionalInput(decision, start) || hasUnfitInput(decision, start);
}

/** Return the first reason against a start whose target has a decision. The order is fixed here. */
function startRefusal(
  start: CiStart,
  decisions: readonly CiDecision[],
  limits: CiLimits,
):
  /** The start is refused for this reason. */
  | CiReason
  /** The start matches the decision of its workflow. */
  | undefined {
  if (isForked(start)) {
    return "fork";
  }

  if (requiresExactCommit(start)) {
    return "exactCommit";
  }

  const { action, projectId, destination, workflowId } = start;

  // Another workflow of the same target can permit another branch and other inputs.
  const own = decisionFor(action, projectId, destination, decisions, limits, workflowId);

  if (Result.isFailure(own)) {
    return own.failure;
  }

  if (hasOtherBranch(own.success, start)) {
    return "ref";
  }

  return hasOtherInputs(own.success, start) ? "inputs" : undefined;
}

/**
 * Refuse every action that no code can send. This is the last rule, behind the limits and the
 * decisions. Without it, a provider that names no limit would seem to offer the action.
 */
function unsendableReason(action: CiAction):
  /** Nothing can send the action. */
  | CiReason
  /** The action is a start, which can be sent. */
  | undefined {
  return action === "ci.run" ? undefined : "attemptUnbound";
}

/**
 * Judge a request without the host.
 * @param request Requested action.
 * @param decisions Recorded decisions of the owner.
 * @param limits What the provider cannot enforce.
 * @returns The first reason against the request, or nothing if the host may be asked.
 */
export function requestRefusal(
  request: CiRequest,
  decisions: readonly CiDecision[],
  limits: CiLimits,
):
  /** The request is refused for this reason. */
  | CiReason
  /** The request is a start that matches its decision. */
  | undefined {
  const { action, projectId, destination } = request;

  const adopted = decisionFor(action, projectId, destination, decisions, limits);

  if (Result.isFailure(adopted)) {
    return adopted.failure;
  }

  if (request.action === "ci.run") {
    return startRefusal(request, decisions, limits);
  }

  return unsendableReason(request.action);
}

/** Decode the text of a definition, or fail for bytes that are not UTF-8. */
function decodeText(definition: Uint8Array) {
  /** Refuse a wrong byte, because its replacement would hide what the host reads. */
  function decode() {
    return new TextDecoder("utf-8", {
      fatal: true,
    }).decode(definition);
  }

  return Result.try(decode);
}

/** Detect a line that names the key of a reference in any form but the pinned one. */
function isUnpinnedUse(line: string) {
  return usesKeyPattern.test(line) && !pinnedUsePattern.test(line);
}

/** Detect a reference to an action, a workflow or a container that can change later. */
function hasUnpinnedUse(text: string) {
  return text.split(lineBreakPattern).some(isUnpinnedUse);
}

/**
 * Judge the bytes of the definition at the approved commit.
 * The digest is the control of the owner. The two checks of the text only catch a decision that was
 * recorded without care. YAML has more spellings than a pattern knows, for example an escaped or an
 * explicit key, so a text that passes them is no proof.
 * @param decision Decision of the wanted workflow.
 * @param definition Exact bytes of the definition.
 * @returns The first reason against the definition, or nothing if it may run.
 */
export function definitionRefusal(
  { workflow }: CiDecision,
  definition: Uint8Array,
):
  /** The definition is refused for this reason. */
  | CiReason
  /** The definition is the recorded one, and its text raises no doubt. */
  | undefined {
  if (sha256(definition) !== workflow.digest) {
    return "definition";
  }

  const text = decodeText(definition);

  if (Result.isFailure(text)) {
    return "definition";
  }

  if (secretsPattern.test(text.success)) {
    return "secrets";
  }

  // A local action, a container and a tag can change without a change of the digest.
  return hasUnpinnedUse(text.success) ? "definition" : undefined;
}

/** Say whether an action is available and what it would affect. */
export type CiSupport = {
  /** Name the action. */
  readonly action: CiAction;

  /** Say why the action is not available. */
  readonly reason:
    /** The action is refused for this reason. */
    | CiReason
    /** The action is available. */
    | null;

  /** Say which jobs the action would affect. */
  readonly affects:
    /** The action affects the whole run. */
    | "run"
    /** The action affects the failed jobs and the jobs that depend on them. */
    | "failedAndDependents"
    /** The action affects one job and the jobs that depend on it. */
    | "jobAndDependents";

  /** Name the scope of a retry. */
  readonly scope:
    /** The entry describes a retry of this scope. */
    | RetryScope["kind"]
    /** The entry describes another action, which has no scope. */
    | null;
};

/** Hold what an action would affect, whether or not it is available. */
type CiEffect = Omit<CiSupport, "reason">;

/** List every action in the order in which it is shown, with one entry for each scope of a retry. */
const effects: readonly CiEffect[] = [
  {
    action: "ci.run",
    affects: "run",
    scope: null,
  },
  {
    action: "ci.retry",
    affects: "run",
    scope: "all",
  },
  {
    action: "ci.retry",
    affects: "failedAndDependents",
    scope: "failed",
  },
  {
    action: "ci.retry",
    affects: "jobAndDependents",
    scope: "job",
  },
  {
    action: "ci.cancel",
    affects: "run",
    scope: null,
  },
];

/**
 * Show each action, with one entry for each scope of a retry.
 * @param projectId Project whose policy governs the actions.
 * @param destination Verified repository and account.
 * @param decisions Recorded decisions of the owner.
 * @param limits What the provider cannot enforce.
 * @returns Every action in a fixed order, also the ones that are not available.
 */
export function supportOf(
  projectId: string,
  destination: RepositoryBinding,
  decisions: readonly CiDecision[],
  limits: CiLimits,
): readonly CiSupport[] {
  /** Find the reason against an action before anything is known about a request. */
  function reasonAgainst(action: CiAction) {
    const decision = decisionFor(action, projectId, destination, decisions, limits);

    return Result.isFailure(decision) ? decision.failure : unsendableReason(action);
  }

  /** Add the reason to what an action would affect. */
  function describeSupport(effect: CiEffect): CiSupport {
    return {
      ...effect,
      reason: reasonAgainst(effect.action) ?? null,
    };
  }

  return effects.map(describeSupport);
}

/** Show an action that no decision enables. */
function describeUnadopted(effect: CiEffect): CiSupport {
  return {
    ...effect,
    reason: "notAdopted",
  };
}

/**
 * Show every action without a decision.
 * @returns The list of {@link supportOf} with `"notAdopted"` everywhere. It depends on no input, so
 * it tells nothing about a repository.
 */
export function unadoptedSupport(): readonly CiSupport[] {
  return effects.map(describeUnadopted);
}

/**
 * Say whether the owner recorded any decision for a repository, whatever its action.
 * @param projectId Project whose policy governs the actions.
 * @param destination Verified repository and account.
 * @param decisions Recorded decisions of the owner.
 * @returns Whether at least one decision names the project, the repository and the account.
 */
export function isAdoptedTarget(
  projectId: string,
  destination: RepositoryBinding,
  decisions: readonly CiDecision[],
): boolean {
  /** Match a decision for this target. */
  function coversDestination(decision: CiDecision) {
    return coversTarget(decision, projectId, destination);
  }

  return decisions.some(coversDestination);
}

/** Say how far a run is. */
export type CiPhase =
  /** The run waits for its start. */
  | "queued"
  /** The run executes jobs. */
  | "running"
  /** The host accepted a cancellation, but the run did not end yet. */
  | "stopping"
  /** The run ended by itself. */
  | "completed"
  /** The run ended through a cancellation. */
  | "canceled"
  /** The host reports a phase that the provider does not know. */
  | "unknown";

/** Say how a run ended. */
export type CiConclusion =
  /** The host reports a success. */
  | "success"
  /** The host reports a failure. */
  | "failure"
  /** The host reports another end, for example a skipped run. */
  | "other";

/** Receive one attempt of a run as the host shows it. */
export type CiRun = HostRun & {
  /** Receive the commit that the run really uses. */
  readonly revision: string;

  /** Receive the short name of the branch that the run started from. */
  readonly ref: string;

  /** Receive the identifier of the workflow. */
  readonly workflowId: string;

  /** Receive the identifier of the repository that contains the run. */
  readonly repositoryId: string;

  /** Receive the identifier of the repository that contains the commit. */
  readonly sourceRepositoryId: string;

  /** Receive how far the run is. */
  readonly phase: CiPhase;

  /** Receive how the run ended. */
  readonly conclusion:
    /** The host reports this result. */
    | CiConclusion
    /** The host reports no result. */
    | null;
};

/** Name the one attempt that an approval led to. */
export type ApprovedRun = HostRun & {
  /** Supply the approved commit. */
  readonly revision: string;

  /** Supply the identifier of the approved workflow. */
  readonly workflowId: string;

  /** Supply the identifier of the approved repository. */
  readonly repositoryId: string;
};

/** Say what a run proves about the approved commit. */
export type CiGate =
  /** The approved commit passed. */
  | "eligible"
  /** The approved commit did not pass. */
  | "failed"
  /** The run is not the approved one, so its result does not count. */
  | "mismatch"
  /** The evidence is missing or not complete. */
  | "inconclusive";

/** Compare the attempt, the repository and the workflow of a run with the approved ones. */
function isApprovedAttempt(approved: ApprovedRun, run: CiRun) {
  return (
    run.id === approved.id &&
    run.attempt === approved.attempt &&
    run.repositoryId === approved.repositoryId &&
    run.workflowId === approved.workflowId
  );
}

/** Judge the result of a completed run. */
function gateOfConclusion(conclusion: CiRun["conclusion"]): CiGate {
  if (conclusion === null) {
    return "inconclusive";
  }

  return conclusion === "success" ? "eligible" : "failed";
}

/**
 * Compare a run with what was approved. Only a finished success of exactly this commit is eligible.
 * @param approved Attempt that the approval led to, with the approved commit.
 * @param run Run as the host shows it, or null if it could not be read.
 * @returns What the run proves about the approved commit.
 */
export function gateOf(
  approved: ApprovedRun,
  run:
    /** The host shows this run. */
    | CiRun
    /** No run could be read. */
    | null,
): CiGate {
  if (run === null) {
    return "inconclusive";
  }

  if (!isApprovedAttempt(approved, run)) {
    return "mismatch";
  }

  // No later result can speak for the approved commit, so this counts even while the run continues.
  if (run.revision !== approved.revision) {
    return "mismatch";
  }

  if (run.phase === "canceled") {
    return "failed";
  }

  // A result counts only at the end, because a host could show an early one.
  return run.phase === "completed" ? gateOfConclusion(run.conclusion) : "inconclusive";
}
