import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { Result } from "effect";
import type { HostBudget, HostBudgetProblem } from "../core/repository.ts";
import type { resolveRun } from "./settings.ts";
import { binding, validateOrder } from "./route.ts";

/** Receive the resolved profile, settings, paths, sources, and rejections for a run. */
type Snapshot = Result.Result.Success<ReturnType<typeof resolveRun>>;

/** Describe a component's required capabilities and optional implementation, mutation status, and checks. */
type Manifest = {
  /** Optionally identify the trusted implementation for comparison with harness overrides. */
  use?: string;

  /** Optionally flag components that modify state even without write capability. */
  mutates?: boolean;

  /** List every capability the component needs to run. */
  capabilities: readonly string[];

  /** Optionally list the checks this component can satisfy. */
  checks?: readonly string[];
};

/** Supply a read-only count of consumed attempts per stage identifier. */
type Attempts = Readonly<Record<string, number>>;

/** Trusted current grants and inert component metadata scoped to this actor and run. */
export type Policy = {
  /** Map binding names to trusted component descriptions for this actor and run. */
  bindings: ReadonlyMap<string, Manifest>;

  /** List the capabilities this actor currently holds for this run. */
  capabilities: readonly string[];

  /** List the checks policy requires alongside any run-specific evaluation checks. */
  requiredChecks: readonly string[];

  /** Set the maximum number of attempts policy allows for the orchestrator. */
  maxAttempts: number;

  /** Supply the exact sequence of setup commands this policy authorizes. */
  commands: readonly string[];

  /** Map root names to their trusted absolute filesystem paths. */
  roots: ReadonlyMap<string, string>;

  /** Map each logical path name to its approved physical destination. */
  paths: ReadonlyMap<string, string>;

  /** Optionally name the tools that this host cannot run now. Without it every tool counts as available. */
  unavailable?: ReadonlySet<string>;
};

/** Accept only approved targets within canonical absolute roots, rejecting paths that fail resolution. */
function allowedPath(name: string, policy: Policy) {
  const colon = name.indexOf(":");

  const root = policy.roots.get(name.slice(0, colon));

  const expected = policy.paths.get(name);

  if (!root) {
    return false;
  }

  if (!expected) {
    return false;
  }

  if (!isAbsolute(root)) {
    return false;
  }

  try {
    if (realpathSync(root) !== root) {
      return false;
    }

    const actual = realpathSync(resolve(root, name.slice(colon + 1)));

    const path = relative(root, actual);

    return actual === expected && !isAbsolute(path) && path !== ".." && !path.startsWith("../");
  } catch {
    return false;
  }
}

/** Attribute missing setup authority to the setup phase. */
function unauthorizedSetup() {
  return {
    reason: "UnauthorizedSetup",
    stage: "setup",
  };
}

/** Hide a forbidden setup path from the failure payload. */
function deniedSetupPath() {
  return {
    reason: "DeniedPath",
    stage: "setup",
  };
}

/** Reject unauthorized commands before checking paths, returning null when both pass. */
function validateSetup(run: Snapshot, policy: Policy) {
  const commands = list(run, "workspace.setup");

  /** Setup requests commands but lacks permission or deviates from the approved sequence. */
  function hasUnauthorizedSetupCommands() {
    return (
      commands.length &&
      (!allowed(run, policy, "setup") ||
        JSON.stringify(commands) !== JSON.stringify(policy.commands))
    );
  }

  if (hasUnauthorizedSetupCommands()) {
    return unauthorizedSetup();
  }

  for (const paths of Object.values(run.paths)) {
    for (const name of paths) {
      if (!allowedPath(name, policy)) {
        return deniedSetupPath();
      }
    }
  }

  return null;
}

/** Return the setting's array or an empty list for any other value. */
function list(run: Snapshot, key: string): readonly string[] {
  const value = run.values[key];

  return Array.isArray(value) ? value : [];
}

/** Require a policy grant, no denial, and inclusion in any explicit permission list. */
function allowed(run: Snapshot, policy: Policy, capability: string) {
  /** The policy omits the capability or the run explicitly denies it. */
  function isCapabilityUngrantedOrDenied() {
    return !policy.capabilities.includes(capability) || list(run, "denials").includes(capability);
  }

  if (isCapabilityUngrantedOrDenied()) {
    return false;
  }

  return (
    !Object.hasOwn(run.values, "policies.permissions") ||
    list(run, "policies.permissions").includes(capability)
  );
}

/** Identify the stage without a matching runtime binding. */
function unknownBinding(stage: string) {
  return {
    reason: "UnknownBinding",
    stage,
  };
}

/** Reject the stage that exceeds its capability grant. */
function deniedCapability(stage: string) {
  return {
    reason: "DeniedCapability",
    stage,
  };
}

/** Reject unknown bindings, substituted harness implementations, explicit denials, or prohibited capabilities. */
function checkBinding(run: Snapshot, policy: Policy, key: string, stage: string) {
  const manifest = policy.bindings.get(key);

  const use = key.startsWith("harness:") ? run.values[`harnesses.${key.slice(8)}.use`] : undefined;

  if (!manifest) {
    return unknownBinding(stage);
  }

  /** Reject a binding that differs from the requested use. */
  function matchesBinding(resolved: NonNullable<typeof manifest>) {
    return use === undefined || use === resolved.use;
  }

  if (!matchesBinding(manifest)) {
    return unknownBinding(stage);
  }

  const denied = list(run, "denials");

  /** The run denies the full binding key or the tool's bare name. */
  function deniesBindingOrToolName() {
    return denied.includes(key) || (key.startsWith("tool:") && denied.includes(key.slice(5)));
  }

  if (deniesBindingOrToolName()) {
    return deniedCapability(stage);
  }

  /** Identify a required capability that the policy or run disallows. */
  function isDisallowedCapability(capability: string) {
    return !allowed(run, policy, capability);
  }

  /** Reject any capability outside the allowed set. */
  function requestsForbiddenCapability(current: NonNullable<typeof manifest>) {
    return current.capabilities.some(isDisallowedCapability);
  }

  if (requestsForbiddenCapability(manifest)) {
    return deniedCapability(stage);
  }

  return null;
}

/** Name the required approval gate that the route omits. */
function missingApproval(stage: string) {
  return {
    reason: "MissingApproval",
    stage,
  };
}

/** Report the first required approval without an enabled matching decision stage. */
function validateApprovals(run: Snapshot) {
  const required = new Set([
    ...list(run, "policies.approvals"),
    ...(run.profile.orchestrator.approvals ?? []),
  ]);

  for (const approval of required) {
    /** Match an enabled decision stage whose decision names this approval. */
    function matchesActiveApproval(step: NonNullable<typeof run.profile.stages>[number]) {
      return "decision" in step && step.decision === approval && step.enabled !== false;
    }

    /** Find the first enabled decision stage matching the required approval. */
    function findApprovalStage() {
      return run.profile.stages.find(matchesActiveApproval);
    }

    const stage = findApprovalStage();
    if (!stage) {
      return missingApproval(approval);
    }
  }

  return null;
}

/** Identify the required check not guaranteed by the route. */
function mandatoryCheck(stage: string) {
  return {
    reason: "MandatoryCheck",
    stage,
  };
}

/** Only a check after the last mutating stage can certify the final content. */
function lastWriter(stages: Snapshot["profile"]["stages"], policy: Policy) {
  /** Match enabled stages whose components declare mutations or require write access. */
  function isActiveWriter(stage: NonNullable<typeof stages>[number]) {
    const manifest = policy.bindings.get(binding(stage));

    return (
      stage.enabled !== false && (manifest?.mutates || manifest?.capabilities.includes("write"))
    );
  }

  return stages.findLastIndex(isActiveWriter);
}

/** Require enabled checks after the final write and a decision for human review. */
function validateChecks(run: Snapshot, policy: Policy) {
  const required = new Set([...policy.requiredChecks, ...list(run, "evaluation.checks")]);

  const human = run.values["evaluation.humanReview"] === true;

  if (human) {
    required.add("review");
  }

  const stages = run.profile.stages;

  const lastWrite = lastWriter(stages, policy);

  /** Return the last matching stage when none can discharge this requirement. */
  function unsatisfiedCheck(check: string) {
    let candidate = check;

    for (const [index, stage] of stages.entries()) {
      const manifest = policy.bindings.get(binding(stage));
      if (!manifest?.checks?.includes(check)) {
        continue;
      }

      candidate = stage.id;

      /** The check stage is disabled or falls at or before the final write. */
      function isDisabledOrStaleCheck() {
        return stage.enabled === false || index <= lastWrite;
      }

      if (isDisabledOrStaleCheck()) {
        continue;
      }

      /** The stage offers review without a decision when the run requires human review. */
      function lacksRequiredReviewDecision() {
        return human && check === "review" && !("decision" in stage);
      }

      if (lacksRequiredReviewDecision()) {
        continue;
      }

      return null;
    }

    return mandatoryCheck(candidate);
  }

  for (const check of required) {
    const problem = unsatisfiedCheck(check);
    if (problem) {
      return problem;
    }
  }

  return null;
}

/** Reject denied runtime capabilities and missing or unauthorized required tools. */
function validateRequirements(run: Snapshot, policy: Policy) {
  for (const capability of list(run, "runtime.requiredCapabilities")) {
    if (!allowed(run, policy, capability)) {
      return deniedCapability("runtime");
    }
  }

  for (const tool of list(run, "tools.required")) {
    const issue = checkBinding(run, policy, `tool:${tool}`, "tools");
    if (issue) {
      return issue;
    }
  }

  return null;
}

/** Select the tools of a list that this host cannot run now, in list order. */
function selectUnavailable(tools: readonly string[], { unavailable }: Policy) {
  /** The host reports this tool as unavailable. */
  function isUnavailable(tool: string) {
    return unavailable?.has(tool) === true;
  }

  return tools.filter(isUnavailable);
}

/** Name the place that depends on a tool this host cannot run now. */
function unavailableTool(stage: string) {
  return {
    reason: "UnavailableTool",
    stage,
  };
}

/** List the tool that a stage runs, or nothing when the stage is disabled or runs something else. */
function stageTools(stage: Snapshot["profile"]["stages"][number]) {
  const key = binding(stage);

  /** Only an enabled stage bound to a tool depends on that tool. */
  function runsTool() {
    return stage.enabled !== false && key.startsWith("tool:");
  }

  return runsTool() ? [key.slice(5)] : [];
}

/**
 * Reject a run that depends on a tool this host cannot run now, without trying another tool.
 * The required list is judged first, because it names the tool whichever stage uses it.
 */
function validateAvailability(run: Snapshot, policy: Policy) {
  if (selectUnavailable(list(run, "tools.required"), policy).length > 0) {
    return unavailableTool("tools");
  }

  for (const stage of run.profile.stages) {
    if (selectUnavailable(stageTools(stage), policy).length > 0) {
      return unavailableTool(stage.id);
    }
  }

  return null;
}

/** Reject an empty plan before scheduling any stage. */
function emptyRoute() {
  return {
    reason: "EmptyRoute",
    stage: "orchestrator",
  };
}

/** Report the stage or orchestrator with an invalid retry allocation. */
function retryLimit(stage: string) {
  return {
    reason: "RetryLimit",
    stage,
  };
}

/** A missing counter starts at zero; an invalid or exhausted counter blocks the stage. */
function invalidAttempts(
  stage: Snapshot["profile"]["stages"][number],
  attempts: Attempts,
  limit: number,
) {
  const max = stage.maxAttempts ?? limit;

  const used = Object.hasOwn(attempts, stage.id) ? attempts[stage.id] : 0;

  return (
    max > limit || used === undefined || !Number.isSafeInteger(used) || used < 0 || used >= max
  );
}

/** A run may lower the policy ceiling but cannot increase it. */
function exceedsRetryCeiling(run: Snapshot, policy: Policy, limit: number) {
  const configured = run.values["recovery.attempts"];

  const ceiling = Math.min(
    policy.maxAttempts,
    typeof configured === "number" ? configured : Infinity,
  );

  return !Number.isSafeInteger(policy.maxAttempts) || limit > ceiling;
}

/** Reject empty routes, excessive limits, invalid or exhausted attempt counts, and unauthorized bindings. */
function validateStages(run: Snapshot, policy: Policy, attempts: Attempts) {
  const { orchestrator, stages } = run.profile;

  /** Treat a stage as active unless its configuration explicitly disables it. */
  function isEnabledStage(stage: NonNullable<typeof stages>[number]) {
    return stage.enabled !== false;
  }

  /** Detect stages eligible to run under the current configuration. */
  function hasEnabledStage() {
    return stages.some(isEnabledStage);
  }

  if (!hasEnabledStage()) {
    return emptyRoute();
  }

  const limit = orchestrator.maxAttempts ?? 1;

  if (exceedsRetryCeiling(run, policy, limit)) {
    return retryLimit("orchestrator");
  }

  for (const stage of stages) {
    if (stage.enabled === false) {
      continue;
    }

    if (invalidAttempts(stage, attempts, limit)) {
      return retryLimit(stage.id);
    }

    const problem = checkBinding(run, policy, binding(stage), stage.id);
    if (problem) {
      return problem;
    }
  }

  return null;
}

/** Return the first failure from route ordering through setup, or null. */
function validate(run: Snapshot, policy: Policy, attempts: Attempts) {
  const { orchestrator, stages } = run.profile;

  return (
    validateOrder(stages) ??
    checkBinding(run, policy, `orchestrator:${orchestrator.use}`, "orchestrator") ??
    validateStages(run, policy, attempts) ??
    validateRequirements(run, policy) ??
    // A denied or unknown tool is refused above, so this refusal never reveals its availability.
    validateAvailability(run, policy) ??
    validateApprovals(run) ??
    validateChecks(run, policy) ??
    validateSetup(run, policy)
  );
}

/** Return sorted names of changed settings and selected run metadata fields. */
function diff(before: Snapshot, after: Snapshot) {
  const keys = new Set([...Object.keys(before.values), ...Object.keys(after.values)]);

  /** Match a setting whose JSON representation differs between snapshots. */
  function hasChangedSettingValue(key: string) {
    return JSON.stringify(before.values[key]) !== JSON.stringify(after.values[key]);
  }

  /** Select added, removed, or modified setting keys across both snapshots. */
  function collectChangedSettingKeys() {
    return [...keys].filter(hasChangedSettingValue);
  }

  const changed = collectChangedSettingKeys();

  for (const field of ["name", "profile", "selection", "paths", "origins", "rejected"] as const) {
    if (JSON.stringify(before[field]) !== JSON.stringify(after[field])) {
      changed.push(field);
    }
  }

  return changed.sort();
}

/**
 * Name the resource settings that never block a repository host. A lookup sends its requests one
 * after another, so every concurrency limit holds, and exhaustion is a policy rather than a limit.
 */
const unblockingSettings = new Set(["concurrency", "exhaustion"]);

/** Report a stage limit that the repository host cannot measure, before any secret is read. */
export function inspectHostBudget(
  budget: HostBudget,
  stage: string,
  measured: readonly string[],
):
  /** Receive the stage whose limit cannot be measured. */
  | HostBudgetProblem
  /** Every limit that is set can be measured. */
  | null {
  /** Judge the settings that are present, so that a limit added later blocks until it is measured. */
  function isUnmeasuredLimit([setting, value]: [string, unknown]) {
    return value !== undefined && !unblockingSettings.has(setting) && !measured.includes(setting);
  }

  /** Detect a limit that the host would exceed without anyone noticing. */
  function hasUnmeasuredLimit() {
    return Object.entries(budget).some(isUnmeasuredLimit);
  }

  if (!hasUnmeasuredLimit()) {
    return null;
  }

  return {
    reason: "UnmeasurableBudget",
    stage,
  };
}

/**
 * Inspect a frozen snapshot against fresh grants. No extension loading or execution authority.
 * `gaps` names the optional tools that this host cannot run now, in the order of the setting.
 * A gap blocks nothing by itself and never satisfies a required check.
 */
export function inspectRun(
  snapshot: Snapshot,
  policy: Policy,
  attempts: Attempts,
  previous?: Snapshot,
) {
  const validation = validate(snapshot, policy, attempts);

  const changed = previous ? diff(previous, snapshot) : [];

  const gaps = selectUnavailable(list(snapshot, "tools.optional"), policy);

  return {
    snapshot,
    validation,
    changed,
    gaps,
  };
}
